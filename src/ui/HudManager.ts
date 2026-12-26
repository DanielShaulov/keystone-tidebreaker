import type { GamePhase, OrdnanceKind } from '../core/types';

export interface HudStageSummary {
  index: number;
  id: number;
  name: string;
  subtitle: string;
  bestStars: number;
  bestScore: number;
  unlocked: boolean;
}

export interface HudState {
  phase: GamePhase;
  stageIndex: number;
  stageName: string;
  stageSubtitle: string;
  totalStages: number;
  isEndless: boolean;
  endlessSeed: number;
  shotsRemaining: number;
  shotsUsed: number;
  parShots: number;
  selectedOrdnance: OrdnanceKind;
  allowedOrdnance: readonly OrdnanceKind[];
  collapseRatio: number;
  collapseThreshold: number;
  stars: number;
  score: number;
  bonuses: readonly string[];
  muted: boolean;
  hasArmedBreach: boolean;
  collapseCamActive: boolean;
  stages: readonly HudStageSummary[];
  endlessBestScore: number;
}

export interface HudCallbacks {
  onUserGesture?: () => void;
  onPlay: () => void;
  onReset: () => void;
  onToggleMute: () => void;
  onSelectOrdnance: (kind: OrdnanceKind) => void;
  onDetonate: () => void;
  onSelectStage: (stageIndex: number) => void;
  onSelectEndless: () => void;
  onNextStage: () => void;
  onReplay: () => void;
  onRetry: () => void;
  onModalToggle?: (open: boolean) => void;
}

interface ListenerRecord {
  target: EventTarget;
  type: string;
  listener: EventListener;
}

const ORDNANCE_META: ReadonlyArray<{
  kind: OrdnanceKind;
  testId: string;
  ariaLabel: string;
  shortLabel: string;
  hotkey: string;
  svgPath: string;
}> = [
  {
    kind: 'slug',
    testId: 'ordnance-slug',
    ariaLabel: 'Tungsten Slug',
    shortLabel: 'Slug',
    hotkey: '1',
    svgPath: '<circle cx="12" cy="12" r="7" fill="currentColor"/><circle cx="9.5" cy="9.5" r="2" fill="#0c1c28" opacity="0.45"/>',
  },
  {
    kind: 'breach',
    testId: 'ordnance-breach',
    ariaLabel: 'Breach Charge',
    shortLabel: 'Breach',
    hotkey: '2',
    svgPath: '<polygon points="12,3 20,12 12,21 4,12" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
  },
  {
    kind: 'resonance',
    testId: 'ordnance-resonance',
    ariaLabel: 'Resonance Impactor',
    shortLabel: 'Reson.',
    hotkey: '3',
    svgPath: '<circle cx="12" cy="12" r="3" fill="currentColor"/><circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-dasharray="3 2"/>',
  },
  {
    kind: 'vortex',
    testId: 'ordnance-vortex',
    ariaLabel: 'Vortex Imploder',
    shortLabel: 'Vortex',
    hotkey: '4',
    svgPath: '<path d="M12 4a8 8 0 1 1-6.9 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M12 7.5a4.5 4.5 0 1 1-3.8 2.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/>',
  },
];

const ICON_STAGES =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="7" height="7" rx="1.5" fill="currentColor"/><rect x="14" y="4" width="7" height="7" rx="1.5" fill="currentColor"/><rect x="3" y="13" width="7" height="7" rx="1.5" fill="currentColor"/><rect x="14" y="13" width="7" height="7" rx="1.5" fill="currentColor"/></svg>';
const ICON_AUDIO_ON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const ICON_AUDIO_OFF =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16 9l5 6M21 9l-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
const ICON_RESET =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.6L4 8.7" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/><polyline points="4 4 4 9 9 9" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_DETONATE =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="12,2 14.8,8.2 21.5,9 16.4,13.6 17.8,20.5 12,17 6.2,20.5 7.6,13.6 2.5,9 9.2,8.2" fill="currentColor"/></svg>';

interface StageItemRefs {
  button: HTMLButtonElement;
  idSpan: HTMLElement;
  starsSpan: HTMLElement;
  nameSpan: HTMLElement;
}

function formatStars(count: number): string {
  const safe = Number.isFinite(count) ? count : 0;
  const c = Math.max(0, Math.min(3, Math.round(safe)));
  return '★'.repeat(c) + '☆'.repeat(3 - c);
}

export class HudManager {
  private readonly root: HTMLElement;
  private readonly callbacks: HudCallbacks;
  private readonly doc: Document;
  private readonly listeners: ListenerRecord[] = [];
  private readonly createdNodes: HTMLElement[] = [];

  // Static cached DOM refs
  private readonly topBar: HTMLElement;
  private readonly stagePill: HTMLElement;
  private readonly stageText: HTMLElement;
  private readonly collapsePill: HTMLElement;
  private readonly collapseFill: HTMLElement;
  private readonly collapseThresholdTick: HTMLElement;
  private readonly collapsePct: HTMLElement;
  private readonly shotsPill: HTMLElement;
  private readonly scorePill: HTMLElement;
  private readonly stagesBtn: HTMLButtonElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly muteIconSpan: HTMLElement;
  private readonly muteLabelSpan: HTMLElement;
  private readonly resetBtn: HTMLButtonElement;

  private readonly bottomWrap: HTMLElement;
  private readonly dockEl: HTMLElement;
  private readonly ordnanceBtns = new Map<OrdnanceKind, HTMLButtonElement>();
  private readonly detonateBtn: HTMLButtonElement;

  private readonly toastLayer: HTMLElement;
  private readonly toastEl: HTMLElement;

  private readonly titleOverlay: HTMLElement;
  private readonly victoryOverlay: HTMLElement;
  private readonly victoryStarsEl: HTMLElement;
  private readonly victoryScoreEl: HTMLElement;
  private readonly victoryCollapseEl: HTMLElement;
  private readonly victoryBonusesEl: HTMLElement;
  private readonly victoryNextBtn: HTMLButtonElement;

  private readonly defeatOverlay: HTMLElement;
  private readonly defeatCollapseEl: HTMLElement;

  private readonly stagesModal: HTMLElement;
  private readonly stagesGrid: HTMLElement;
  private readonly endlessBtn: HTMLButtonElement;
  private readonly endlessBestSpan: HTMLElement;
  private readonly stageItemButtons: StageItemRefs[] = [];

  private stageSelectOpen = false;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private allowedSet = new Set<OrdnanceKind>(['slug']);
  private disposed = false;

  // Dirty-checking cache (zero redundant DOM writes & zero hot-loop GC at 60/120Hz)
  private lastPhase: GamePhase | null = null;
  private lastStageEndless: boolean | null = null;
  private lastStageIdx = -999;
  private lastStageName = '';
  private lastCollapsePct = -1;
  private lastCollapseCleared: boolean | null = null;
  private lastThresholdPct = -1;
  private lastShotsRemaining = -1;
  private lastScoreVal = -1;
  private lastStarsVal = -1;
  private lastMuted: boolean | null = null;
  private lastSelectedOrdnance: OrdnanceKind | null = null;
  private lastAllowedRef: readonly OrdnanceKind[] | null = null;
  private lastAllowedLen = -1;
  private lastAllowedKey = '';
  private lastHasArmedBreach: boolean | null = null;
  private lastResultPhase: GamePhase | null = null;
  private lastResultStars = -1;
  private lastResultScore = -1;
  private lastResultPct = -1;
  private lastResultThresholdPct = -1;
  private lastBonusesRef: readonly string[] | null = null;
  private lastBonusesLen = -1;
  private lastResultKey = '';
  private lastStagesRef: readonly HudStageSummary[] | null = null;
  private lastStagesLen = -1;
  private lastStagesActiveKey = -999;
  private lastStagesGridKey = '';
  private lastEndlessBest = -1;
  private lastNextLabel = '';

  constructor(root: HTMLElement, callbacks: HudCallbacks) {
    this.root = root;
    this.callbacks = callbacks;
    this.doc = root.ownerDocument ?? document;

    // 1. Top HUD Bar
    this.topBar = this.el('div', 'hud-top');
    const row1 = this.el('div', 'hud-top-row1');
    const row2 = this.el('div', 'hud-top-row2');

    this.stagePill = this.el('div', 'glass-pill hud-stage-pill');
    this.stagePill.setAttribute('data-testid', 'hud-stage');
    this.stageText = this.el('span', 'hud-stage-text');
    this.stagePill.appendChild(this.stageText);

    const actions = this.el('div', 'hud-top-actions');
    this.stagesBtn = this.makeButton('hud-btn hud-icon-btn', 'btn-stages', 'Stages');
    this.stagesBtn.innerHTML = `${ICON_STAGES}<span class="hud-btn-label">Stages</span>`;
    this.bindButton(this.stagesBtn, () => this.openStageSelect());

    this.muteBtn = this.makeButton('hud-btn hud-icon-btn', 'btn-mute', 'Mute audio');
    this.muteIconSpan = this.el('span');
    this.muteIconSpan.innerHTML = ICON_AUDIO_ON;
    this.muteLabelSpan = this.el('span', 'hud-btn-label');
    this.muteLabelSpan.textContent = 'Mute';
    this.muteBtn.appendChild(this.muteIconSpan);
    this.muteBtn.appendChild(this.muteLabelSpan);
    this.bindButton(this.muteBtn, () => this.callbacks.onToggleMute());

    this.resetBtn = this.makeButton('hud-btn hud-icon-btn', 'btn-reset', 'Reset stage');
    this.resetBtn.innerHTML = `${ICON_RESET}<span class="hud-btn-label">Reset</span>`;
    this.bindButton(this.resetBtn, () => this.callbacks.onReset());

    actions.appendChild(this.stagesBtn);
    actions.appendChild(this.muteBtn);
    actions.appendChild(this.resetBtn);

    row1.appendChild(this.stagePill);
    row1.appendChild(actions);

    this.collapsePill = this.el('div', 'glass-pill hud-collapse-pill');
    this.collapsePill.setAttribute('data-testid', 'hud-collapse');
    const bar = this.el('div', 'hud-collapse-bar');
    this.collapseFill = this.el('div', 'hud-collapse-fill');
    this.collapseThresholdTick = this.el('div', 'hud-collapse-threshold');
    bar.appendChild(this.collapseFill);
    bar.appendChild(this.collapseThresholdTick);
    this.collapsePct = this.el('span', 'hud-collapse-pct');
    this.collapsePct.textContent = '0%';
    this.collapsePill.appendChild(bar);
    this.collapsePill.appendChild(this.collapsePct);

    this.shotsPill = this.el('div', 'glass-pill hud-metric-pill hud-shots-pill');
    this.shotsPill.setAttribute('data-testid', 'hud-shots');
    this.shotsPill.textContent = 'Shots 4';

    this.scorePill = this.el('div', 'glass-pill hud-metric-pill hud-score-pill');
    this.scorePill.setAttribute('data-testid', 'hud-score');
    this.scorePill.textContent = '0 · ★0';

    row2.appendChild(this.collapsePill);
    row2.appendChild(this.shotsPill);
    row2.appendChild(this.scorePill);

    this.topBar.appendChild(row1);
    this.topBar.appendChild(row2);
    this.topBar.hidden = true;

    // 2. Bottom Ordnance Dock
    this.bottomWrap = this.el('div', 'hud-bottom');
    this.dockEl = this.el('div', 'hud-dock');
    this.dockEl.setAttribute('role', 'toolbar');
    this.dockEl.setAttribute('aria-label', 'Ordnance selection');

    for (const meta of ORDNANCE_META) {
      const btn = this.makeButton('hud-btn hud-dock-btn', meta.testId, meta.ariaLabel);
      btn.setAttribute('data-ordnance', meta.kind);
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('data-allowed', 'true');
      btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${meta.svgPath}</svg><span class="hud-dock-label">${meta.shortLabel}</span><span class="hud-hotkey">${meta.hotkey}</span>`;
      this.bindButton(btn, () => {
        if (!this.allowedSet.has(meta.kind)) {
          return;
        }
        this.callbacks.onSelectOrdnance(meta.kind);
      });
      this.ordnanceBtns.set(meta.kind, btn);
      this.dockEl.appendChild(btn);
    }

    this.detonateBtn = this.makeButton(
      'hud-btn hud-dock-btn hud-detonate-btn',
      'btn-detonate',
      'Detonate breach charge',
    );
    this.detonateBtn.setAttribute('data-armed', 'false');
    this.detonateBtn.innerHTML = `${ICON_DETONATE}<span class="hud-dock-label">Detonate</span><span class="hud-hotkey">Space</span>`;
    this.bindButton(this.detonateBtn, () => this.callbacks.onDetonate());
    this.dockEl.appendChild(this.detonateBtn);

    this.bottomWrap.appendChild(this.dockEl);
    this.bottomWrap.hidden = true;

    // 3. Toast Layer (dedicated aria-live="polite", strictly pointer-events: none)
    this.toastLayer = this.el('div', 'hud-toast-layer');
    this.toastLayer.setAttribute('aria-live', 'polite');
    this.toastEl = this.el('div', 'hud-toast');
    this.toastEl.setAttribute('data-testid', 'hud-toast');
    this.toastEl.hidden = true;
    this.toastLayer.appendChild(this.toastEl);

    // 4. Title Overlay
    this.titleOverlay = this.el('div', 'hud-overlay');
    this.titleOverlay.setAttribute('data-testid', 'overlay-title');
    const titleCard = this.el('div', 'glass-card hud-card hud-title-card');
    const eyebrow = this.el('div', 'hud-eyebrow');
    eyebrow.textContent = 'Coastal Architectural Demolition';
    const heading = this.el('h1', 'hud-title-heading');
    heading.textContent = 'KEYSTONE: TIDEBREAKER';
    const sub = this.el('p', 'hud-subtitle');
    sub.textContent = 'Drag upper sea to orbit · Pull lower zone to launch ordnance';
    const titleActions = this.el('div', 'hud-card-actions');

    const playBtn = this.makeButton(
      'hud-btn hud-btn-primary hud-cta-btn hud-play-btn',
      'btn-play',
      'Play',
    );
    playBtn.textContent = 'Play';
    this.bindButton(playBtn, () => this.callbacks.onPlay());

    const titleStagesBtn = this.makeButton(
      'hud-btn hud-btn-secondary hud-cta-btn',
      'btn-title-stages',
      'Select Stage',
    );
    titleStagesBtn.textContent = 'Stages';
    this.bindButton(titleStagesBtn, () => this.openStageSelect());

    titleActions.appendChild(playBtn);
    titleActions.appendChild(titleStagesBtn);
    titleCard.appendChild(eyebrow);
    titleCard.appendChild(heading);
    titleCard.appendChild(sub);
    titleCard.appendChild(titleActions);
    this.titleOverlay.appendChild(titleCard);

    // 5. Victory Overlay
    this.victoryOverlay = this.el('div', 'hud-overlay hud-overlay-result');
    this.victoryOverlay.setAttribute('data-testid', 'overlay-victory');
    this.victoryOverlay.setAttribute('role', 'dialog');
    this.victoryOverlay.setAttribute('aria-label', 'Stage Cleared');
    this.victoryOverlay.hidden = true;

    const vCard = this.el('div', 'glass-card hud-card');
    const vEyebrow = this.el('div', 'hud-eyebrow');
    vEyebrow.textContent = 'Monument Toppled';
    const vTitle = this.el('h2', 'hud-title-heading');
    vTitle.textContent = 'STAGE CLEARED';
    this.victoryStarsEl = this.el('div', 'hud-stars-display');
    this.victoryStarsEl.setAttribute('data-testid', 'victory-stars');
    const vMetrics = this.el('div', 'hud-result-metrics');
    this.victoryScoreEl = this.el('span');
    this.victoryScoreEl.setAttribute('data-testid', 'victory-score');
    this.victoryCollapseEl = this.el('span');
    this.victoryCollapseEl.setAttribute('data-testid', 'victory-collapse');
    vMetrics.appendChild(this.victoryScoreEl);
    vMetrics.appendChild(this.victoryCollapseEl);
    this.victoryBonusesEl = this.el('div', 'hud-bonuses');
    this.victoryBonusesEl.setAttribute('data-testid', 'victory-bonuses');

    const vActions = this.el('div', 'hud-card-actions');
    this.victoryNextBtn = this.makeButton(
      'hud-btn hud-btn-primary hud-cta-btn',
      'btn-next',
      'Next Stage',
    );
    this.victoryNextBtn.textContent = 'Next Stage';
    this.bindButton(this.victoryNextBtn, () => this.callbacks.onNextStage());

    const replayBtn = this.makeButton(
      'hud-btn hud-btn-secondary hud-cta-btn',
      'btn-replay',
      'Replay Stage',
    );
    replayBtn.textContent = 'Replay';
    this.bindButton(replayBtn, () => this.callbacks.onReplay());

    const vStagesBtn = this.makeButton(
      'hud-btn hud-btn-secondary hud-cta-btn',
      'btn-victory-stages',
      'Stages',
    );
    vStagesBtn.textContent = 'Stages';
    this.bindButton(vStagesBtn, () => this.openStageSelect());

    vActions.appendChild(this.victoryNextBtn);
    vActions.appendChild(replayBtn);
    vActions.appendChild(vStagesBtn);
    vCard.appendChild(vEyebrow);
    vCard.appendChild(vTitle);
    vCard.appendChild(this.victoryStarsEl);
    vCard.appendChild(vMetrics);
    vCard.appendChild(this.victoryBonusesEl);
    vCard.appendChild(vActions);
    this.victoryOverlay.appendChild(vCard);

    // 6. Defeat Overlay
    this.defeatOverlay = this.el('div', 'hud-overlay hud-overlay-result');
    this.defeatOverlay.setAttribute('data-testid', 'overlay-defeat');
    this.defeatOverlay.setAttribute('role', 'dialog');
    this.defeatOverlay.setAttribute('aria-label', 'Stage Failed');
    this.defeatOverlay.hidden = true;

    const dCard = this.el('div', 'glass-card hud-card');
    const dEyebrow = this.el('div', 'hud-eyebrow');
    dEyebrow.textContent = 'Monument Stands';
    const dTitle = this.el('h2', 'hud-title-heading');
    dTitle.textContent = 'OUT OF ORDNANCE';
    this.defeatCollapseEl = this.el('p', 'hud-subtitle');
    this.defeatCollapseEl.setAttribute('data-testid', 'defeat-collapse');
    const dActions = this.el('div', 'hud-card-actions');

    const retryBtn = this.makeButton(
      'hud-btn hud-btn-danger hud-cta-btn',
      'btn-retry',
      'Retry Stage',
    );
    retryBtn.textContent = 'Retry';
    this.bindButton(retryBtn, () => this.callbacks.onRetry());

    const dStagesBtn = this.makeButton(
      'hud-btn hud-btn-secondary hud-cta-btn',
      'btn-defeat-stages',
      'Stages',
    );
    dStagesBtn.textContent = 'Stages';
    this.bindButton(dStagesBtn, () => this.openStageSelect());

    dActions.appendChild(retryBtn);
    dActions.appendChild(dStagesBtn);
    dCard.appendChild(dEyebrow);
    dCard.appendChild(dTitle);
    dCard.appendChild(this.defeatCollapseEl);
    dCard.appendChild(dActions);
    this.defeatOverlay.appendChild(dCard);

    // 7. Stage Select Modal (z-index: 40)
    this.stagesModal = this.el('div', 'hud-overlay hud-modal-stages');
    this.stagesModal.setAttribute('data-testid', 'modal-stages');
    this.stagesModal.setAttribute('role', 'dialog');
    this.stagesModal.setAttribute('aria-modal', 'true');
    this.stagesModal.setAttribute('aria-label', 'Select Stage');
    this.stagesModal.hidden = true;

    this.addListener(this.stagesModal, 'click', (ev) => {
      if (ev.target === this.stagesModal) {
        this.closeStageSelect();
      }
    });

    const modalCard = this.el('div', 'glass-card hud-stage-modal-card');
    const modalHeader = this.el('div', 'hud-modal-header');
    const modalTitle = this.el('h2', 'hud-modal-title');
    modalTitle.textContent = 'Select Monument';
    const closeBtn = this.makeButton(
      'hud-btn hud-btn-secondary hud-close-btn',
      'btn-close-stages',
      'Close stage select',
    );
    closeBtn.textContent = 'Close';
    this.bindButton(closeBtn, () => this.closeStageSelect());
    modalHeader.appendChild(modalTitle);
    modalHeader.appendChild(closeBtn);

    this.stagesGrid = this.el('div', 'stage-grid-scroll');

    // Pre-create all 12 campaign stage buttons so DOM nodes stay stable
    for (let i = 0; i < 12; i++) {
      const idx = i;
      const btn = this.makeButton(
        'hud-btn hud-stage-item',
        `stage-btn-${idx + 1}`,
        `Stage ${idx + 1}`,
      );
      btn.setAttribute('data-stage-index', String(idx));
      const topSpan = this.el('span', 'hud-stage-item-top');
      const idSpan = this.el('span');
      const starsSpan = this.el('span', 'hud-stage-item-stars');
      topSpan.appendChild(idSpan);
      topSpan.appendChild(starsSpan);
      const nameSpan = this.el('span', 'hud-stage-item-name');
      btn.appendChild(topSpan);
      btn.appendChild(nameSpan);
      this.bindButton(btn, () => {
        this.closeStageSelect();
        this.callbacks.onSelectStage(idx);
      });
      this.stageItemButtons.push({ button: btn, idSpan, starsSpan, nameSpan });
      this.stagesGrid.appendChild(btn);
    }

    this.endlessBtn = this.makeButton(
      'hud-btn hud-endless-btn',
      'btn-endless',
      'Endless Spire',
    );
    const endlessLabel = this.el('span');
    endlessLabel.textContent = '∞ Endless Spire';
    this.endlessBestSpan = this.el('span');
    this.endlessBestSpan.textContent = 'Best 0';
    this.endlessBtn.appendChild(endlessLabel);
    this.endlessBtn.appendChild(this.endlessBestSpan);
    this.bindButton(this.endlessBtn, () => {
      this.closeStageSelect();
      this.callbacks.onSelectEndless();
    });

    modalCard.appendChild(modalHeader);
    modalCard.appendChild(this.stagesGrid);
    modalCard.appendChild(this.endlessBtn);
    this.stagesModal.appendChild(modalCard);

    // Mount all layers into #hud-root
    this.mount(this.topBar);
    this.mount(this.bottomWrap);
    this.mount(this.toastLayer);
    this.mount(this.titleOverlay);
    this.mount(this.victoryOverlay);
    this.mount(this.defeatOverlay);
    this.mount(this.stagesModal);
  }

  public update(state: HudState): void {
    if (this.disposed) {
      return;
    }

    // 1. Phase visibility exclusivity
    if (this.lastPhase !== state.phase) {
      this.lastPhase = state.phase;
      const isTitle = state.phase === 'title';
      const isGameplay = state.phase === 'aiming' || state.phase === 'simulating';
      const isVictory = state.phase === 'victory';
      const isDefeat = state.phase === 'defeat';

      this.titleOverlay.hidden = !isTitle;
      this.topBar.hidden = isTitle;
      this.bottomWrap.hidden = !isGameplay;
      this.victoryOverlay.hidden = !isVictory;
      this.defeatOverlay.hidden = !isDefeat;
    }

    const safeStageIndex = Number.isFinite(state.stageIndex)
      ? Math.max(0, Math.floor(state.stageIndex))
      : 0;
    const safeTotalStages = Number.isFinite(state.totalStages)
      ? Math.max(1, Math.floor(state.totalStages))
      : 12;
    const safeShots = Number.isFinite(state.shotsRemaining)
      ? Math.max(0, Math.floor(state.shotsRemaining))
      : 0;
    const safeScore = Number.isFinite(state.score) ? Math.max(0, Math.round(state.score)) : 0;
    const safeStars = Number.isFinite(state.stars)
      ? Math.max(0, Math.min(3, Math.round(state.stars)))
      : 0;
    const safeEndlessBest = Number.isFinite(state.endlessBestScore)
      ? Math.max(0, Math.round(state.endlessBestScore))
      : 0;

    // 2. Stage title pill (primitive dirty-check avoids per-call template string allocation)
    if (
      state.isEndless !== this.lastStageEndless ||
      safeStageIndex !== this.lastStageIdx ||
      state.stageName !== this.lastStageName
    ) {
      this.lastStageEndless = state.isEndless;
      this.lastStageIdx = safeStageIndex;
      this.lastStageName = state.stageName;
      this.stageText.textContent = state.isEndless
        ? `∞ · ${state.stageName}`
        : `${safeStageIndex + 1} · ${state.stageName}`;
    }

    // 3. Collapse progress bar & percentage
    const safeRatio = Number.isFinite(state.collapseRatio) ? state.collapseRatio : 0;
    const safeThreshold = Number.isFinite(state.collapseThreshold) ? state.collapseThreshold : 0.8;
    const pct = Math.max(0, Math.min(100, Math.round(safeRatio * 100)));
    const cleared = safeRatio >= safeThreshold;
    const thresholdPct = Math.max(10, Math.min(100, Math.round(safeThreshold * 100)));

    if (pct !== this.lastCollapsePct) {
      this.lastCollapsePct = pct;
      this.collapsePct.textContent = `${pct}%`;
      this.collapseFill.style.width = `${pct}%`;
    }
    if (cleared !== this.lastCollapseCleared) {
      this.lastCollapseCleared = cleared;
      this.collapsePill.setAttribute('data-cleared', cleared ? 'true' : 'false');
    }
    if (thresholdPct !== this.lastThresholdPct) {
      this.lastThresholdPct = thresholdPct;
      this.collapseThresholdTick.style.left = `${thresholdPct}%`;
    }

    // 4. Shots & Score pills (numeric dirty-check avoids string allocations)
    if (safeShots !== this.lastShotsRemaining) {
      this.lastShotsRemaining = safeShots;
      this.shotsPill.textContent = `Shots ${safeShots}`;
      this.shotsPill.setAttribute('data-low', safeShots <= 1 ? 'true' : 'false');
    }

    if (safeScore !== this.lastScoreVal || safeStars !== this.lastStarsVal) {
      this.lastScoreVal = safeScore;
      this.lastStarsVal = safeStars;
      this.scorePill.textContent = `${safeScore} · ★${safeStars}`;
    }

    // 5. Mute state
    if (state.muted !== this.lastMuted) {
      this.lastMuted = state.muted;
      this.muteBtn.setAttribute('aria-pressed', state.muted ? 'true' : 'false');
      this.muteBtn.setAttribute('data-muted', state.muted ? 'true' : 'false');
      this.muteBtn.setAttribute('aria-label', state.muted ? 'Unmute audio' : 'Mute audio');
      this.muteIconSpan.innerHTML = state.muted ? ICON_AUDIO_OFF : ICON_AUDIO_ON;
      this.muteLabelSpan.textContent = state.muted ? 'Muted' : 'Mute';
    }

    // 6. Ordnance selection & allowed restrictions (never HTML disabled or aria-disabled!)
    if (
      state.allowedOrdnance !== this.lastAllowedRef ||
      state.allowedOrdnance.length !== this.lastAllowedLen ||
      state.selectedOrdnance !== this.lastSelectedOrdnance
    ) {
      const allowedKey = state.allowedOrdnance.join(',');
      if (allowedKey !== this.lastAllowedKey || state.selectedOrdnance !== this.lastSelectedOrdnance) {
        this.lastAllowedKey = allowedKey;
        this.lastSelectedOrdnance = state.selectedOrdnance;
        this.allowedSet = new Set(state.allowedOrdnance);

        for (const [kind, btn] of this.ordnanceBtns.entries()) {
          const allowed = this.allowedSet.has(kind);
          const selected = kind === state.selectedOrdnance;
          btn.setAttribute('data-allowed', allowed ? 'true' : 'false');
          btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
        }
      }
      this.lastAllowedRef = state.allowedOrdnance;
      this.lastAllowedLen = state.allowedOrdnance.length;
    }

    // 7. Detonate armed state (never HTML disabled or aria-disabled!)
    if (state.hasArmedBreach !== this.lastHasArmedBreach) {
      this.lastHasArmedBreach = state.hasArmedBreach;
      this.detonateBtn.setAttribute('data-armed', state.hasArmedBreach ? 'true' : 'false');
    }

    // 8. Victory / Defeat result summaries
    const nextLabel =
      !state.isEndless && safeStageIndex >= safeTotalStages - 1
        ? 'Endless Spire'
        : state.isEndless
          ? 'Next Spire'
          : 'Next Stage';
    if (nextLabel !== this.lastNextLabel) {
      this.lastNextLabel = nextLabel;
      this.victoryNextBtn.textContent = nextLabel;
      this.victoryNextBtn.setAttribute('aria-label', nextLabel);
    }

    if (
      state.phase !== this.lastResultPhase ||
      safeStars !== this.lastResultStars ||
      safeScore !== this.lastResultScore ||
      pct !== this.lastResultPct ||
      thresholdPct !== this.lastResultThresholdPct ||
      state.bonuses !== this.lastBonusesRef ||
      state.bonuses.length !== this.lastBonusesLen
    ) {
      this.lastResultPhase = state.phase;
      this.lastResultStars = safeStars;
      this.lastResultScore = safeScore;
      this.lastResultPct = pct;
      this.lastResultThresholdPct = thresholdPct;
      this.lastBonusesRef = state.bonuses;
      this.lastBonusesLen = state.bonuses.length;

      const resultKey = `${state.phase}:${safeStars}:${safeScore}:${pct}:${thresholdPct}:${state.bonuses.join('|')}`;
      if (resultKey !== this.lastResultKey) {
        this.lastResultKey = resultKey;
        this.victoryStarsEl.textContent = formatStars(safeStars);
        this.victoryScoreEl.textContent = `Score ${safeScore}`;
        this.victoryCollapseEl.textContent = `Collapse ${pct}%`;

        this.victoryBonusesEl.innerHTML = '';
        for (const bonus of state.bonuses) {
          const chip = this.el('span', 'hud-bonus-chip');
          chip.textContent = bonus;
          this.victoryBonusesEl.appendChild(chip);
        }

        this.defeatCollapseEl.textContent = `Collapsed ${pct}% of ${thresholdPct}% target`;
      }
    }

    // 9. Stage Select grid items (reference fast-path skips .map().join() when unchanged)
    const activeStageKey = state.isEndless ? -1 : safeStageIndex;
    if (
      state.stages !== this.lastStagesRef ||
      state.stages.length !== this.lastStagesLen ||
      activeStageKey !== this.lastStagesActiveKey
    ) {
      this.lastStagesRef = state.stages;
      this.lastStagesLen = state.stages.length;
      this.lastStagesActiveKey = activeStageKey;

      const stagesGridKey = `${activeStageKey}:${state.stages
        .map((s, idx) => {
          const sid = Number.isFinite(s.id) ? Math.max(1, Math.floor(s.id)) : idx + 1;
          const sStars = Number.isFinite(s.bestStars)
            ? Math.max(0, Math.min(3, Math.round(s.bestStars)))
            : 0;
          return `${sid}:${s.name}:${sStars}:${s.unlocked ? 1 : 0}`;
        })
        .join(',')}`;
      if (stagesGridKey !== this.lastStagesGridKey) {
        this.lastStagesGridKey = stagesGridKey;
        for (let i = 0; i < this.stageItemButtons.length; i++) {
          const item = this.stageItemButtons[i]!;
          const btn = item.button;
          const summary = state.stages[i];
          if (!summary) {
            btn.hidden = true;
            continue;
          }
          const safeSummaryId = Number.isFinite(summary.id)
            ? Math.max(1, Math.floor(summary.id))
            : i + 1;
          const safeSummaryStars = Number.isFinite(summary.bestStars)
            ? Math.max(0, Math.min(3, Math.round(summary.bestStars)))
            : 0;
          btn.hidden = false;
          const active = !state.isEndless && safeStageIndex === summary.index;
          btn.setAttribute('data-active', active ? 'true' : 'false');
          btn.setAttribute('data-unlocked', summary.unlocked ? 'true' : 'false');
          btn.setAttribute('aria-label', `Stage ${safeSummaryId}: ${summary.name}`);
          item.idSpan.textContent = `#${safeSummaryId}`;
          item.starsSpan.textContent = formatStars(safeSummaryStars);
          item.nameSpan.textContent = summary.name;
        }
      }
    }

    if (safeEndlessBest !== this.lastEndlessBest) {
      this.lastEndlessBest = safeEndlessBest;
      this.endlessBestSpan.textContent = `Best ${safeEndlessBest}`;
    }
  }

  public showToast(message: string, durationMs = 2000): void {
    if (this.disposed || !message) {
      return;
    }
    this.toastEl.textContent = message;
    this.toastEl.hidden = false;
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    const safeMs = Number.isFinite(durationMs) ? Math.max(300, Math.min(durationMs, 8000)) : 2000;
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null;
      if (!this.disposed) {
        this.toastEl.hidden = true;
      }
    }, safeMs);
  }

  public clearToast(): void {
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (!this.disposed) {
      this.toastEl.hidden = true;
      this.toastEl.textContent = '';
    }
  }

  public openStageSelect(): void {
    if (this.disposed || this.stageSelectOpen) {
      return;
    }
    this.stageSelectOpen = true;
    this.stagesModal.hidden = false;
    this.callbacks.onModalToggle?.(true);
  }

  public closeStageSelect(): void {
    if (this.disposed || !this.stageSelectOpen) {
      return;
    }
    this.stageSelectOpen = false;
    this.stagesModal.hidden = true;
    this.callbacks.onModalToggle?.(false);
  }

  public isStageSelectOpen(): boolean {
    return this.stageSelectOpen;
  }

  /**
   * Returns the top viewport Y coordinate (CSS px) of the bottom ordnance dock when visible,
   * allowing GameController.getAimScreenCoords() to guarantee unobstructed canvas clearance.
   */
  public getBottomDockTop(): number | null {
    if (this.disposed || this.bottomWrap.hidden) {
      return null;
    }
    if (typeof this.dockEl.getBoundingClientRect !== 'function') {
      return null;
    }
    const rect = this.dockEl.getBoundingClientRect();
    if (!rect || !Number.isFinite(rect.top) || rect.height <= 0) {
      return null;
    }
    return rect.top;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.stageSelectOpen = false;
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    for (const rec of this.listeners) {
      rec.target.removeEventListener(rec.type, rec.listener);
    }
    this.listeners.length = 0;

    for (const node of this.createdNodes) {
      node.remove();
    }
    this.createdNodes.length = 0;
  }

  private el(tag: string, className?: string): HTMLElement {
    const node = this.doc.createElement(tag);
    if (className) {
      node.className = className;
    }
    return node;
  }

  private makeButton(className: string, testId: string, ariaLabel: string): HTMLButtonElement {
    const btn = this.doc.createElement('button') as HTMLButtonElement;
    btn.type = 'button';
    btn.className = className;
    btn.setAttribute('data-testid', testId);
    btn.setAttribute('aria-label', ariaLabel);
    return btn;
  }

  private bindButton(btn: HTMLButtonElement, onClick: () => void): void {
    this.addListener(btn, 'pointerdown', (ev) => {
      ev.stopPropagation();
      this.callbacks.onUserGesture?.();
    });
    this.addListener(btn, 'click', (ev) => {
      ev.stopPropagation();
      this.callbacks.onUserGesture?.();
      if (typeof btn.blur === 'function') {
        btn.blur();
      }
      onClick();
    });
  }

  private addListener(target: EventTarget, type: string, listener: EventListener): void {
    target.addEventListener(type, listener);
    this.listeners.push({ target, type, listener });
  }

  private mount(node: HTMLElement): void {
    this.createdNodes.push(node);
    this.root.appendChild(node);
  }
}
