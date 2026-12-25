import { DEFAULT_COLLAPSE_THRESHOLD } from '../core/constants';
import type {
  BlockSpec,
  LightingMood,
  MaterialKind,
  OrdnanceKind,
  StageDefinition,
} from '../core/types';
import { StageBuilder } from './stages';

export interface EndlessStageDefinition extends StageDefinition {
  readonly isEndless: true;
  readonly seed: number;
  readonly wave: number;
}

export const DEFAULT_ENDLESS_SEED = 1337;

const MOODS: readonly LightingMood[] = ['golden', 'emerald_noon', 'amber_dusk', 'storm_break'];
const ADJECTIVES: readonly string[] = [
  'Gilded',
  'Emerald',
  'Tidal',
  'Sunken',
  'Aegis',
  'Obsidian',
  'Solstice',
  'Tempest',
  'Cobalt',
  'Sunlit',
  'Basalt',
  'Horizon',
];
const NOUNS: readonly string[] = [
  'Spire',
  'Bastion',
  'Beacon',
  'Keep',
  'Citadel',
  'Obelisk',
  'Sanctum',
  'Tower',
  'Pavilion',
  'Vault',
  'Arcade',
  'Monolith',
];
const ALL_ORDNANCE: readonly OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];

/**
 * Normalizes any numeric/undefined/NaN/negative/float seed into a deterministic uint32.
 */
export function normalizeEndlessSeed(seed?: number): number {
  if (seed === undefined || !Number.isFinite(seed)) {
    return DEFAULT_ENDLESS_SEED;
  }
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setFloat64(0, Object.is(seed, -0) ? 0 : seed, true);
  const lo = view.getUint32(0, true);
  const hi = view.getUint32(4, true);
  let h = (lo ^ Math.imul(hi ^ 0x9e3779b9, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const idx = Math.floor(rng() * items.length) % items.length;
  return items[idx]!;
}

function randRange(rng: () => number, min: number, max: number): number {
  return min + rng() * (max - min);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function generateEndlessStage(seed?: number, wave = 1): EndlessStageDefinition {
  const safeWave = Number.isFinite(wave) ? Math.max(1, Math.floor(wave)) : 1;
  const normalizedSeed = normalizeEndlessSeed(seed);
  // Mix wave cleanly when wave > 1 while preserving exact normalizedSeed determinism for wave === 1
  const effectiveSeed =
    safeWave === 1
      ? normalizedSeed
      : (Math.imul(normalizedSeed ^ safeWave, 0x85ebca6b) ^ (safeWave * 0x9e3779b9)) >>> 0;

  const rng = mulberry32(effectiveSeed);

  const mood = pick(rng, MOODS);
  const adjective = pick(rng, ADJECTIVES);
  const noun = pick(rng, NOUNS);
  const displayTag = normalizedSeed % 1000;
  const name = `${adjective} ${noun} #${displayTag}`;
  const subtitle = `Endless Spire · Wave ${safeWave} · Seed ${normalizedSeed}`;

  const archetype = Math.floor(rng() * 4) % 4;
  const stories = 3 + Math.min(2, Math.floor(rng() * 3) + (safeWave >= 4 ? 1 : 0));
  const foundationHeight = rng() < 0.5 ? 1.8 : 2.0;

  const b = new StageBuilder();
  let topY = foundationHeight;

  if (archetype === 0) {
    // Stepped Coastal Pagoda (split Story-0 deck on central brass keystone)
    const primary: MaterialKind = pick(rng, ['limestone', 'concrete']);
    const accent: MaterialKind = pick(rng, ['timber', 'limestone', 'brass']);
    const halfSpan = round2(randRange(rng, 2.0, 2.4));
    const storyH = round2(randRange(rng, 2.7, 3.0));
    const plinthW = round2(halfSpan * 2 + 1.4);

    let y = b.foundation('e_plinth', 0, 0, plinthW, foundationHeight, 2.8, {
      material: 'concrete',
    });

    for (let s = 0; s < stories; s++) {
      const span = round2(Math.max(1.4, halfSpan - s * 0.22));
      const pMat = s === 0 ? 'timber' : s === stories - 1 ? accent : primary;
      const pSize = s === 0 ? 0.8 : 0.85;
      b.seat(`e_s${s}_pl`, 'pillar', pMat, -span, y, 0, pSize, storyH, pSize, {
        bondStrengthMultiplier: s === 0 ? 0.58 : 0.78,
      });
      b.seat(`e_s${s}_pr`, 'pillar', pMat, span, y, 0, pSize, storyH, pSize, {
        bondStrengthMultiplier: s === 0 ? 0.58 : 0.78,
      });
      if (s === 0) {
        b.seat(`e_s${s}_ks`, 'keystone', 'brass', 0, y, 0, 1.2, storyH, 1.2, {
          isKeystone: true,
          bondStrengthMultiplier: 0.5,
        });
        const halfDeckW = round2(span + 0.6);
        b.seat(`e_s0_slab_l`, 'beam', primary, -round2(halfDeckW * 0.5), y + storyH, 0, halfDeckW, 0.7, 2.2, {
          bondStrengthMultiplier: 0.68,
        });
        y = b.seat(
          `e_s0_slab_r`,
          'beam',
          primary,
          round2(halfDeckW * 0.5),
          y + storyH,
          0,
          halfDeckW,
          0.7,
          2.2,
          { bondStrengthMultiplier: 0.68 },
        );
      } else {
        if (s === 1) {
          b.seat(
            `e_s${s}_glass`,
            'glassPane',
            'glass',
            0,
            y,
            0,
            round2(span * 2 - pSize),
            storyH,
            0.35,
          );
        }
        const slabW = round2(span * 2 + 1.4);
        y = b.seat(`e_s${s}_slab`, 'beam', primary, 0, y + storyH, 0, slabW, 0.7, 2.2);
      }
    }

    const yPed = b.seat('e_ped', 'box', primary, 0, y, 0, 2.0, 0.9, 2.0);
    topY = b.seat('e_lantern', 'lantern', 'brass', 0, yPed, 0, 1.8, 2.2, 1.8);
  } else if (archetype === 1) {
    // Coastal Arch Keep (slender limestone arches + split deck on central brass keystone)
    const primary: MaterialKind = pick(rng, ['limestone', 'concrete']);
    const bayW = round2(randRange(rng, 2.3, 2.7));
    const archH = round2(randRange(rng, 2.8, 3.1));
    const plinthW = round2(bayW * 2 + 1.6);

    let y = b.foundation('e_plinth', 0, 0, plinthW, foundationHeight, 2.6, {
      material: 'concrete',
    });

    b.seat('e_arch_l', 'arch', 'limestone', -round2(bayW * 0.5 + 0.65), y, 0, bayW, archH, 1.5, {
      bondStrengthMultiplier: 0.55,
    });
    b.seat('e_arch_r', 'arch', 'limestone', round2(bayW * 0.5 + 0.65), y, 0, bayW, archH, 1.5, {
      bondStrengthMultiplier: 0.55,
    });
    y = b.seat('e_ks_base', 'keystone', 'brass', 0, y, 0, 1.3, archH, 1.5, {
      isKeystone: true,
      bondStrengthMultiplier: 0.48,
    });

    const halfDeckW = round2(bayW + 0.75);
    b.seat('e_deck0_l', 'beam', primary, -round2(halfDeckW * 0.5), y, 0, halfDeckW, 0.75, 2.2, {
      bondStrengthMultiplier: 0.65,
    });
    y = b.seat('e_deck0_r', 'beam', primary, round2(halfDeckW * 0.5), y, 0, halfDeckW, 0.75, 2.2, {
      bondStrengthMultiplier: 0.65,
    });

    const upperStories = stories - 1;
    for (let s = 0; s < upperStories; s++) {
      const span = round2(Math.max(1.4, bayW * 0.7 - s * 0.22));
      const h = 2.5;
      b.seat(`e_u${s}_pl`, 'pillar', primary, -span, y, 0, 0.9, h, 0.9);
      b.seat(`e_u${s}_pr`, 'pillar', primary, span, y, 0, 0.9, h, 0.9);
      if (s === 0) {
        b.seat(`e_u${s}_mid`, 'box', 'timber', 0, y, 0, 1.3, h, 1.6);
      }
      y = b.seat(`e_u${s}_slab`, 'beam', primary, 0, y + h, 0, round2(span * 2 + 1.4), 0.7, 2.2);
    }

    const yDrum = b.seat('e_drum', 'cylinder', primary, 0, y, 0, 2.4, 2.2, 2.4);
    topY = b.seat('e_lantern', 'lantern', 'brass', 0, yDrum, 0, 1.9, 2.2, 1.9);
  } else if (archetype === 2) {
    // Glass & Steel Monolith (split Story-0 transfer truss on central brass keystone)
    const span = round2(randRange(rng, 2.2, 2.7));
    const storyH = round2(randRange(rng, 2.7, 3.0));
    const plinthW = round2(span * 2 + 1.4);

    let y = b.foundation('e_plinth', 0, 0, plinthW, foundationHeight, 2.8, {
      material: 'concrete',
    });

    for (let s = 0; s < stories; s++) {
      const curSpan = round2(Math.max(1.5, span - s * 0.2));
      b.seat(`e_m${s}_pl`, 'pillar', 'steel', -curSpan, y, 0, 0.78, storyH, 0.78, {
        bondStrengthMultiplier: s === 0 ? 0.56 : 0.76,
      });
      b.seat(`e_m${s}_pr`, 'pillar', 'steel', curSpan, y, 0, 0.78, storyH, 0.78, {
        bondStrengthMultiplier: s === 0 ? 0.56 : 0.76,
      });
      if (s === 0) {
        b.seat('e_ks_m0', 'keystone', 'brass', 0, y, 0, 1.2, storyH, 1.3, {
          isKeystone: true,
          bondStrengthMultiplier: 0.48,
        });
        const paneW = round2(curSpan - 0.39 - 0.6);
        if (paneW >= 0.8) {
          const paneX = round2(0.6 + paneW * 0.5);
          b.seat('e_g0_l', 'glassPane', 'glass', -paneX, y, 0, paneW, storyH, 0.35);
          b.seat('e_g0_r', 'glassPane', 'glass', paneX, y, 0, paneW, storyH, 0.35);
        }
        const halfTrussW = round2(curSpan + 0.6);
        b.seat('e_t0_floor_l', 'truss', 'steel', -round2(halfTrussW * 0.5), y + storyH, 0, halfTrussW, 0.85, 2.2, {
          bondStrengthMultiplier: 0.66,
        });
        y = b.seat(
          'e_t0_floor_r',
          'truss',
          'steel',
          round2(halfTrussW * 0.5),
          y + storyH,
          0,
          halfTrussW,
          0.85,
          2.2,
          { bondStrengthMultiplier: 0.66 },
        );
      } else {
        b.seat(
          `e_g${s}_c`,
          'glassPane',
          'glass',
          0,
          y,
          0,
          round2(curSpan * 2 - 0.78),
          storyH,
          0.35,
        );
        y = b.seat(
          `e_t${s}_floor`,
          'truss',
          'steel',
          0,
          y + storyH,
          0,
          round2(curSpan * 2 + 1.3),
          0.85,
          2.2,
        );
      }
    }

    const yCap = b.seat('e_cap', 'box', 'concrete', 0, y, 0, 2.8, 1.0, 2.0);
    topY = b.seat('e_lantern', 'lantern', 'brass', 0, yCap, 0, 1.8, 2.2, 1.8);
  } else {
    // Offshore Steel Truss Beacon (split Story-0 timber deck on central brass keystone)
    const baseSpan = round2(randRange(rng, 2.1, 2.5));
    const tierH = round2(randRange(rng, 2.7, 3.0));
    const plinthW = round2(baseSpan * 2 + 1.4);

    let y = b.foundation('e_plinth', 0, 0, plinthW, foundationHeight, 2.8, {
      material: 'concrete',
    });

    for (let s = 0; s < stories; s++) {
      const span = round2(Math.max(1.4, baseSpan - s * 0.22));
      b.seat(`e_tr${s}_l`, 'truss', 'steel', -span, y, 0, 0.82, tierH, 0.82, {
        bondStrengthMultiplier: s === 0 ? 0.56 : 0.76,
      });
      b.seat(`e_tr${s}_r`, 'truss', 'steel', span, y, 0, 0.82, tierH, 0.82, {
        bondStrengthMultiplier: s === 0 ? 0.56 : 0.76,
      });
      if (s === 0 || s === 2) {
        b.seat(`e_tr${s}_ks`, 'keystone', 'brass', 0, y, 0, 1.2, tierH, 1.2, {
          isKeystone: true,
          bondStrengthMultiplier: 0.48,
        });
      }
      if (s === 0) {
        const halfDeckW = round2(span + 0.6);
        b.seat('e_tr0_deck_l', 'beam', 'timber', -round2(halfDeckW * 0.5), y + tierH, 0, halfDeckW, 0.8, 2.2, {
          bondStrengthMultiplier: 0.66,
        });
        y = b.seat(
          'e_tr0_deck_r',
          'beam',
          'timber',
          round2(halfDeckW * 0.5),
          y + tierH,
          0,
          halfDeckW,
          0.8,
          2.2,
          { bondStrengthMultiplier: 0.66 },
        );
      } else {
        const deckMat: MaterialKind = s % 2 === 0 ? 'timber' : 'steel';
        const deckShape = deckMat === 'timber' ? 'beam' : 'truss';
        y = b.seat(
          `e_tr${s}_deck`,
          deckShape,
          deckMat,
          0,
          y + tierH,
          0,
          round2(span * 2 + 1.4),
          0.8,
          2.2,
        );
      }
    }

    const yRoom = b.seat('e_room', 'cylinder', 'concrete', 0, y, 0, 2.4, 2.0, 2.4);
    topY = b.seat('e_beacon', 'lantern', 'brass', 0, yRoom, 0, 1.9, 2.2, 1.9);
  }

  const totalHeight = Math.max(10, topY - foundationHeight);
  const shotBudget = Math.min(6, 5 + (stories >= 5 ? 1 : 0));
  const parShots = stories >= 5 ? 3 : 2;
  const cameraDistance = round2(25 + stories * 1.4);
  const cameraTargetY = round2(4.5 + totalHeight * 0.34);

  return Object.freeze({
    id: 1000 + safeWave,
    name,
    subtitle,
    lightingMood: mood,
    shotBudget,
    parShots,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: Object.freeze(ALL_ORDNANCE.slice()) as OrdnanceKind[],
    foundationHeight,
    cameraDistance,
    cameraTargetY,
    blocks: Object.freeze(
      b.build().map((block) =>
        Object.freeze({
          ...block,
          position: Object.freeze({ ...block.position }),
          size: Object.freeze({ ...block.size }),
        }),
      ),
    ) as BlockSpec[],
    isEndless: true as const,
    seed: normalizedSeed,
    wave: safeWave,
  });
}
