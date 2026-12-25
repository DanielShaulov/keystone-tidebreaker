"""Dual-mount local static HTTP server mimicking GitHub Pages (zero COOP/COEP headers)."""

from __future__ import annotations

import os
import posixpath
import threading
import urllib.parse
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .config import SUBPATH_PREFIX

# Explicit deterministic MIME mapping across Linux/macOS environments.
MIME_MAP: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".wasm": "application/wasm",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
}

FORBIDDEN_ISOLATION_HEADERS: tuple[str, ...] = (
    "cross-origin-opener-policy",
    "cross-origin-embedder-policy",
)


@dataclass(frozen=True, slots=True)
class RequestRecord:
    """Single HTTP request telemetry entry captured by DualMountServer."""

    method: str
    raw_path: str
    mount: str  # "root", "subpath", "redirect", "security"
    status: int
    content_type: str
    byte_length: int
    response_headers: dict[str, str] = field(default_factory=dict)


class _ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class DualMountServer:
    """Serves a built Vite dist/ directory simultaneously on / and /keystone-tidebreaker/.

    Strictly omits COOP/COEP headers to mirror GitHub Pages constraints and records
    thread-safe telemetry including root-escape detection for subpath deployments.
    """

    def __init__(
        self,
        dist_dir: str | Path,
        host: str = "127.0.0.1",
        port: int = 0,
        subpath: str = SUBPATH_PREFIX,
    ) -> None:
        self.dist_dir = Path(dist_dir).resolve()
        if not self.dist_dir.is_dir():
            raise FileNotFoundError(f"Distribution directory does not exist: {self.dist_dir}")
        self._dist_real = os.path.realpath(str(self.dist_dir))
        self.host = host
        self._requested_port = port
        cleaned = "/" + subpath.strip("/")
        self.subpath = cleaned if cleaned != "/" else "/keystone-tidebreaker"

        self._lock = threading.Lock()
        self._requests: list[RequestRecord] = []
        self._httpd: _ReusableThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        if self._httpd is None:
            raise RuntimeError("DualMountServer is not running.")
        return int(self._httpd.server_address[1])

    @property
    def root_url(self) -> str:
        return f"http://{self.host}:{self.port}/"

    @property
    def subpath_url(self) -> str:
        return f"http://{self.host}:{self.port}{self.subpath}/"

    @property
    def subpath_no_slash_url(self) -> str:
        return f"http://{self.host}:{self.port}{self.subpath}"

    def start(self) -> DualMountServer:
        if self._httpd is not None:
            return self

        server_ref = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                # Silence noisy stderr access logs; telemetry is recorded structurally.
                return

            def do_GET(self) -> None:  # noqa: N802
                self._serve(send_body=True)

            def do_HEAD(self) -> None:  # noqa: N802
                self._serve(send_body=False)

            def _record_and_send(
                self,
                *,
                method: str,
                raw_path: str,
                mount: str,
                status: int,
                body: bytes = b"",
                content_type: str = "text/plain; charset=utf-8",
                extra_headers: dict[str, str] | None = None,
                send_body: bool = True,
            ) -> None:
                headers: dict[str, str] = {
                    "Cache-Control": "no-store",
                }
                if status != 204:
                    headers["Content-Length"] = str(len(body))
                    if content_type:
                        headers["Content-Type"] = content_type
                if extra_headers:
                    headers.update(extra_headers)

                # Guardrail: guarantee COOP/COEP are never accidentally emitted.
                lower_keys = {k.lower() for k in headers}
                for forbidden in FORBIDDEN_ISOLATION_HEADERS:
                    assert forbidden not in lower_keys, f"Forbidden header emitted: {forbidden}"

                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("Connection", "close")
                self.end_headers()
                if send_body and body and status != 204:
                    self.wfile.write(body)

                rec = RequestRecord(
                    method=method,
                    raw_path=raw_path,
                    mount=mount,
                    status=status,
                    content_type=content_type if status != 204 else "",
                    byte_length=len(body),
                    response_headers={k.lower(): v for k, v in headers.items()},
                )
                server_ref._record(rec)

            def _serve(self, *, send_body: bool) -> None:
                method = self.command
                parsed = urllib.parse.urlsplit(self.path)
                raw_path = parsed.path or "/"
                decoded_path = urllib.parse.unquote(raw_path)

                # Explicit trailing-slash redirect matching GitHub Pages.
                if decoded_path == server_ref.subpath:
                    location = f"{server_ref.subpath}/"
                    if parsed.query:
                        location = f"{location}?{parsed.query}"
                    self._record_and_send(
                        method=method,
                        raw_path=raw_path,
                        mount="redirect",
                        status=301,
                        body=b"",
                        content_type="",
                        extra_headers={"Location": location},
                        send_body=False,
                    )
                    return

                sub_prefix_slash = f"{server_ref.subpath}/"
                if decoded_path.startswith(sub_prefix_slash):
                    mount = "subpath"
                    rel_raw = decoded_path[len(sub_prefix_slash) :]
                else:
                    mount = "root"
                    rel_raw = decoded_path.lstrip("/")

                # Reject explicit path traversal segments BEFORE normpath collapses them.
                if "\\" in rel_raw or "\x00" in rel_raw:
                    self._record_and_send(
                        method=method,
                        raw_path=raw_path,
                        mount="security",
                        status=403,
                        body=b"Forbidden",
                        send_body=send_body,
                    )
                    return

                raw_segments = [seg for seg in rel_raw.split("/") if seg]
                if any(seg == ".." for seg in raw_segments):
                    self._record_and_send(
                        method=method,
                        raw_path=raw_path,
                        mount="security",
                        status=403,
                        body=b"Forbidden",
                        send_body=send_body,
                    )
                    return

                if not rel_raw or rel_raw.endswith("/"):
                    rel_clean = posixpath.normpath(posixpath.join(rel_raw, "index.html"))
                else:
                    rel_clean = posixpath.normpath(rel_raw)

                if rel_clean in (".", ""):
                    rel_clean = "index.html"
                rel_clean = rel_clean.lstrip("/")

                candidate = os.path.join(server_ref._dist_real, rel_clean)
                target_real = os.path.realpath(candidate)

                try:
                    common = os.path.commonpath([server_ref._dist_real, target_real])
                except ValueError:
                    common = ""

                if common != server_ref._dist_real:
                    self._record_and_send(
                        method=method,
                        raw_path=raw_path,
                        mount="security",
                        status=403,
                        body=b"Forbidden",
                        send_body=send_body,
                    )
                    return

                if os.path.isdir(target_real):
                    target_real = os.path.realpath(os.path.join(target_real, "index.html"))
                    if os.path.commonpath([server_ref._dist_real, target_real]) != server_ref._dist_real:
                        self._record_and_send(
                            method=method,
                            raw_path=raw_path,
                            mount="security",
                            status=403,
                            body=b"Forbidden",
                            send_body=send_body,
                        )
                        return

                if not os.path.isfile(target_real):
                    # Silence unsolicited browser /favicon.ico requests with 204 when absent;
                    # real missing assets ALWAYS return 404.
                    if raw_path == "/favicon.ico" or decoded_path == f"{server_ref.subpath}/favicon.ico":
                        self._record_and_send(
                            method=method,
                            raw_path=raw_path,
                            mount=mount,
                            status=204,
                            body=b"",
                            content_type="",
                            send_body=False,
                        )
                        return
                    self._record_and_send(
                        method=method,
                        raw_path=raw_path,
                        mount=mount,
                        status=404,
                        body=b"Not Found",
                        send_body=send_body,
                    )
                    return

                ext = os.path.splitext(target_real)[1].lower()
                content_type = MIME_MAP.get(ext, "application/octet-stream")
                with open(target_real, "rb") as fh:
                    data = fh.read()

                self._record_and_send(
                    method=method,
                    raw_path=raw_path,
                    mount=mount,
                    status=200,
                    body=data,
                    content_type=content_type,
                    send_body=send_body,
                )

        self._httpd = _ReusableThreadingHTTPServer((self.host, self._requested_port), _Handler)
        self._thread = threading.Thread(
            target=self._httpd.serve_forever,
            kwargs={"poll_interval": 0.1},
            name=f"DualMountServer-{self.port}",
            daemon=True,
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        httpd = self._httpd
        thread = self._thread
        self._httpd = None
        self._thread = None
        if httpd is not None:
            try:
                httpd.shutdown()
            finally:
                httpd.server_close()
        if thread is not None and thread.is_alive():
            thread.join(timeout=3.0)

    def __enter__(self) -> DualMountServer:
        return self.start()

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.stop()

    def _record(self, rec: RequestRecord) -> None:
        with self._lock:
            self._requests.append(rec)

    def reset_telemetry(self) -> None:
        with self._lock:
            self._requests.clear()

    def get_requests(self) -> list[RequestRecord]:
        with self._lock:
            return list(self._requests)

    def get_failed_requests(self) -> list[RequestRecord]:
        with self._lock:
            return [r for r in self._requests if r.status >= 400]

    def get_root_escapes(self) -> list[RequestRecord]:
        """Return requests that hit root mount (excluding /favicon.ico).

        During a subpath test (/keystone-tidebreaker/), any root-mount fetch indicates
        a broken root-absolute asset URL (e.g. Vite base: '/' instead of './').
        """
        with self._lock:
            return [
                r
                for r in self._requests
                if r.mount == "root" and r.raw_path != "/favicon.ico"
            ]

    def assert_no_coop_coep(self) -> None:
        """Assert no served response contained COOP or COEP headers."""
        with self._lock:
            for rec in self._requests:
                for forbidden in FORBIDDEN_ISOLATION_HEADERS:
                    if forbidden in rec.response_headers:
                        raise AssertionError(
                            f"Response for {rec.raw_path} unexpectedly included {forbidden}: "
                            f"{rec.response_headers[forbidden]!r}"
                        )


# Alias for clarity/interoperability with spec terminology.
LocalGameServer = DualMountServer
