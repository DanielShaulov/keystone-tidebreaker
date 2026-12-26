import { DEFAULT_COLLAPSE_THRESHOLD, TOTAL_CAMPAIGN_STAGES } from '../core/constants';
import type {
  BlockShape,
  BlockSpec,
  LightingMood,
  MaterialKind,
  OrdnanceKind,
  StageDefinition,
} from '../core/types';

export interface FoundationOptions {
  bottomY?: number;
  shape?: 'box' | 'cylinder';
  material?: MaterialKind;
}

export interface SeatOptions {
  rotationY?: number;
  isKeystone?: boolean;
  bondStrengthMultiplier?: number;
}

/**
 * Flush-stacking architectural stage builder.
 * Guarantees exact center-origin placement (yGap === 0) and clean archetype reuse.
 */
export class StageBuilder {
  private readonly blocks: BlockSpec[] = [];

  public foundation(
    id: string,
    x: number,
    z: number,
    w: number,
    topY: number,
    d: number,
    opts: FoundationOptions = {},
  ): number {
    const bottomY = opts.bottomY ?? -4.0;
    const h = topY - bottomY;
    this.blocks.push({
      id,
      shape: opts.shape ?? 'box',
      material: opts.material ?? 'concrete',
      position: { x, y: bottomY + h * 0.5, z },
      size: { x: w, y: h, z: d },
      isStaticFoundation: true,
    });
    return topY;
  }

  public seat(
    id: string,
    shape: BlockShape,
    material: MaterialKind,
    x: number,
    baseY: number,
    z: number,
    w: number,
    h: number,
    d: number,
    opts: SeatOptions = {},
  ): number {
    const spec: BlockSpec = {
      id,
      shape,
      material,
      position: { x, y: baseY + h * 0.5, z },
      size: { x: w, y: h, z: d },
    };
    if (opts.rotationY !== undefined && opts.rotationY !== 0) {
      spec.rotationY = opts.rotationY;
    }
    if (opts.isKeystone) {
      spec.isKeystone = true;
    }
    if (opts.bondStrengthMultiplier !== undefined) {
      spec.bondStrengthMultiplier = opts.bondStrengthMultiplier;
    }
    this.blocks.push(spec);
    return baseY + h;
  }

  public build(): BlockSpec[] {
    return this.blocks.slice();
  }
}

const ALL_ORDNANCE: OrdnanceKind[] = ['slug', 'breach', 'resonance', 'vortex'];

function buildStage1Watchtower(): StageDefinition {
  const b = new StageBuilder();
  // Compact reef plinth flush with tower depth so toppled stories plunge straight into the emerald surf
  const y0 = b.foundation('s1_plinth', 0, 0, 5.0, 2.25, 2.0, { material: 'concrete' });

  // Story 1: slender outer timber struts + central load-bearing glowing brass keystone (y in [2.25, 4.80])
  b.seat('s1_p1_l', 'pillar', 'timber', -2.15, y0, 0, 0.54, 2.55, 0.54, {
    bondStrengthMultiplier: 0.32,
  });
  b.seat('s1_p1_r', 'pillar', 'timber', 2.15, y0, 0, 0.54, 2.55, 0.54, {
    bondStrengthMultiplier: 0.32,
  });
  const y1 = b.seat('s1_ks_base', 'keystone', 'brass', 0, y0, 0, 0.8, 2.55, 0.76, {
    isKeystone: true,
    bondStrengthMultiplier: 0.22,
  });

  // Split limestone beams spanning outer struts to central keystone:
  // Story-2 columns load the inner half (+-1.15), so popping the keystone collapses the tower under gravity
  b.seat('s1_slab1_l', 'beam', 'limestone', -1.35, y1, 0, 2.7, 0.7, 2.0, {
    bondStrengthMultiplier: 0.38,
  });
  const y2 = b.seat('s1_slab1_r', 'beam', 'limestone', 1.35, y1, 0, 2.7, 0.7, 2.0, {
    bondStrengthMultiplier: 0.38,
  });

  // Story 2: inward limestone pillars + slab
  b.seat('s1_p2_l', 'pillar', 'limestone', -1.15, y2, 0, 0.85, 2.6, 0.85, {
    bondStrengthMultiplier: 0.6,
  });
  b.seat('s1_p2_r', 'pillar', 'limestone', 1.15, y2, 0, 0.85, 2.6, 0.85, {
    bondStrengthMultiplier: 0.6,
  });
  const y3 = b.seat('s1_slab2', 'beam', 'limestone', 0, y2 + 2.6, 0, 4.6, 0.7, 2.1);

  // Story 3: timber gallery
  b.seat('s1_p3_l', 'pillar', 'timber', -1.5, y3, 0, 0.85, 2.4, 0.85);
  b.seat('s1_p3_r', 'pillar', 'timber', 1.5, y3, 0, 0.85, 2.4, 0.85);
  const y4 = b.seat('s1_slab3', 'beam', 'timber', 0, y3 + 2.4, 0, 4.4, 0.7, 2.2);

  // Crown & coastal brass beacon
  b.seat('s1_par_l', 'box', 'limestone', -1.6, y4, 0, 0.8, 1.0, 1.6);
  b.seat('s1_par_r', 'box', 'limestone', 1.6, y4, 0, 0.8, 1.0, 1.6);
  const y5 = b.seat('s1_ped', 'box', 'limestone', 0, y4, 0, 2.0, 0.9, 2.0);
  b.seat('s1_lantern', 'lantern', 'brass', 0, y5, 0, 1.8, 2.2, 1.8);

  return {
    id: 1,
    name: 'Watchtower',
    subtitle: 'Coastal Limestone Keep',
    lightingMood: 'golden',
    shotBudget: 4,
    parShots: 1,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ['slug'],
    foundationHeight: 2.25,
    cameraDistance: 23,
    cameraTargetY: 6.2,
    blocks: b.build(),
  };
}

function buildStage2Lighthouse(): StageDefinition {
  const b = new StageBuilder();
  // Compact cylindrical reef plinth so sheared lighthouse drums plunge straight into the waves
  const y0 = b.foundation('s2_plinth', 0, 0, 6.8, 2.0, 6.8, {
    shape: 'cylinder',
    material: 'concrete',
  });

  // Main Lighthouse Shaft centered at x = -0.9 on slender tall piers
  const cx = -0.9;
  b.seat('s2_p_w', 'pillar', 'limestone', cx - 1.25, y0, 0, 0.78, 3.0, 0.78, {
    bondStrengthMultiplier: 0.65,
  });
  b.seat('s2_p_e', 'pillar', 'limestone', cx + 1.25, y0, 0, 0.78, 3.0, 0.78, {
    bondStrengthMultiplier: 0.65,
  });
  const y1 = b.seat('s2_ks_base', 'keystone', 'brass', cx, y0, 0, 1.2, 3.0, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.56,
  });

  const y1b = b.seat('s2_base_slab', 'beam', 'limestone', cx, y1, 0, 3.6, 0.7, 2.4);
  const y2 = b.seat('s2_drum1', 'cylinder', 'concrete', cx, y1b, 0, 3.0, 2.6, 3.0);
  const y3 = b.seat('s2_drum2', 'cylinder', 'limestone', cx, y2, 0, 2.7, 2.6, 2.7);
  const y4 = b.seat('s2_drum3', 'cylinder', 'concrete', cx, y3, 0, 2.4, 2.4, 2.4);
  const y5 = b.seat('s2_gallery', 'cylinder', 'limestone', cx, y4, 0, 3.0, 0.7, 3.0);
  b.seat('s2_lantern', 'lantern', 'brass', cx, y5, 0, 2.0, 2.8, 2.0);

  // Keeper's Annex at x = +2.0 flush to the lighthouse base cornice
  const ax = 2.0;
  b.seat('s2_ann_pr', 'pillar', 'limestone', ax + 0.9, y0, 0, 0.78, 3.0, 0.78, {
    bondStrengthMultiplier: 0.65,
  });
  b.seat('s2_ann_glass', 'glassPane', 'glass', ax - 0.15, y0, 0, 1.2, 3.0, 0.35);
  const ay1 = b.seat('s2_ann_roof', 'beam', 'limestone', ax, y1, 0, 2.4, 0.7, 2.2);
  b.seat('s2_ann_crest', 'box', 'brass', ax, ay1, 0, 1.3, 0.9, 1.3);

  return {
    id: 2,
    name: 'Lighthouse',
    subtitle: 'Beacon of the Reef',
    lightingMood: 'emerald_noon',
    shotBudget: 4,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ['slug', 'breach'],
    foundationHeight: 2.0,
    cameraDistance: 26,
    cameraTargetY: 7.8,
    blocks: b.build(),
  };
}

function buildStage3Viaduct(): StageDefinition {
  const b = new StageBuilder();
  const y0 = b.foundation('s3_plinth', 0, 0, 14.6, 1.8, 4.4, { material: 'concrete' });

  // 4 Piers: outer concrete, inner limestone + glowing brass keystone capitals
  b.seat('s3_pier_far_l', 'pillar', 'concrete', -5.7, y0, 0, 1.2, 3.2, 1.2, {
    bondStrengthMultiplier: 0.85,
  });
  b.seat('s3_pier_far_r', 'pillar', 'concrete', 5.7, y0, 0, 1.2, 3.2, 1.2, {
    bondStrengthMultiplier: 0.85,
  });

  const yInL = b.seat('s3_pier_in_l', 'pillar', 'limestone', -1.9, y0, 0, 1.2, 2.0, 1.2, {
    bondStrengthMultiplier: 0.8,
  });
  b.seat('s3_ks_l', 'keystone', 'brass', -1.9, yInL, 0, 1.2, 1.2, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.72,
  });

  const yInR = b.seat('s3_pier_in_r', 'pillar', 'limestone', 1.9, y0, 0, 1.2, 2.0, 1.2, {
    bondStrengthMultiplier: 0.8,
  });
  b.seat('s3_ks_r', 'keystone', 'brass', 1.9, yInR, 0, 1.2, 1.2, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.72,
  });

  const y1 = y0 + 3.2;

  // 3 Flush Limestone Arches spanning x = -5.7 -> +5.7
  b.seat('s3_arch_l', 'arch', 'limestone', -3.8, y1, 0, 3.8, 3.0, 2.2);
  b.seat('s3_arch_c', 'arch', 'limestone', 0, y1, 0, 3.8, 3.0, 2.2);
  const y2 = b.seat('s3_arch_r', 'arch', 'limestone', 3.8, y1, 0, 3.8, 3.0, 2.2);

  // Roadway deck beams
  b.seat('s3_deck_l', 'beam', 'concrete', -4.2, y2, 0, 4.2, 0.8, 2.6);
  b.seat('s3_deck_c', 'beam', 'concrete', 0, y2, 0, 4.2, 0.8, 2.6);
  const y3 = b.seat('s3_deck_r', 'beam', 'concrete', 4.2, y2, 0, 4.2, 0.8, 2.6);

  // Parapet posts & central brass keystone crest
  b.seat('s3_par_1', 'box', 'limestone', -5.4, y3, 0, 1.2, 1.4, 2.0);
  b.seat('s3_par_2', 'box', 'limestone', -2.2, y3, 0, 1.2, 1.4, 2.0);
  b.seat('s3_par_3', 'box', 'limestone', 2.2, y3, 0, 1.2, 1.4, 2.0);
  b.seat('s3_par_4', 'box', 'limestone', 5.4, y3, 0, 1.2, 1.4, 2.0);
  b.seat('s3_ks_top', 'keystone', 'brass', 0, y3, 0, 1.4, 1.8, 1.4, {
    isKeystone: true,
    bondStrengthMultiplier: 0.75,
  });

  return {
    id: 3,
    name: 'Viaduct',
    subtitle: 'Three-Arch Sea Causeway',
    lightingMood: 'amber_dusk',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ['slug', 'breach'],
    foundationHeight: 1.8,
    cameraDistance: 28,
    cameraTargetY: 6.0,
    blocks: b.build(),
  };
}

function buildStage4GlassAtrium(): StageDefinition {
  const b = new StageBuilder();
  // Wide sunlit conservatory plinth (w=14.14, d=1.8) + raised central atrium dais (w=3.6, topY=2.5, d=0.84)
  // Wide 2.0m open-air courtyards isolate central keystone cascades & Breach shockwaves from flanking wings,
  // eliminating 1-shot cheese across all Breach fuse timings and aim perturbations while preserving crisp
  // single-shot Resonance collapse (T1_ORD_07), Par-2 Breach, and 3-shot Resonance victory.
  const y0 = b.foundation('s4_plinth', 0, 0, 14.14, 1.8, 1.8, { material: 'concrete' });
  const yCore = b.foundation('s4_core_dais', 0, 0, 3.6, 2.5, 0.84, {
    bottomY: 1.8,
    material: 'concrete',
  });

  // Central Grand Conservatory Nave (Story 1: y = 2.5 -> 5.4, h = 2.9)
  const hCore = 2.9;
  b.seat('s4_c_pl', 'pillar', 'steel', -1.52, yCore, 0, 0.46, hCore, 0.34, {
    bondStrengthMultiplier: 0.08,
  });
  b.seat('s4_c_pr', 'pillar', 'steel', 1.52, yCore, 0, 0.46, hCore, 0.34, {
    bondStrengthMultiplier: 0.08,
  });
  const y1 = b.seat('s4_ks_c', 'keystone', 'brass', 0, yCore, 0, 0.84, hCore, 0.34, {
    isKeystone: true,
    bondStrengthMultiplier: 0.06,
  });
  // Un-pinched central glass curtain walls (2.65m tall -> 0.25m clerestory transom reveal)
  b.seat('s4_g1_cl', 'glassPane', 'glass', -0.86, yCore, 0, 0.78, 2.65, 0.22);
  b.seat('s4_g1_cr', 'glassPane', 'glass', 0.86, yCore, 0, 0.78, 2.65, 0.22);

  // Split central conservatory transfer trusses ([-1.78, -0.16] & [+0.16, +1.78]; 0.32m gap prevents arch wedging)
  b.seat('s4_truss_cl', 'truss', 'steel', -0.97, y1, 0, 1.62, 0.58, 0.86, {
    bondStrengthMultiplier: 0.05,
  });
  const y2 = b.seat('s4_truss_cr', 'truss', 'steel', 0.97, y1, 0, 1.62, 0.58, 0.86, {
    bondStrengthMultiplier: 0.05,
  });

  // Central Upper Glass Pavilion (Story 2: y = 5.98 -> 8.88; pillars at +-0.86 strictly between keystone & base pillars)
  b.seat('s4_s2_pl', 'pillar', 'steel', -0.86, y2, 0, 0.46, hCore, 0.34, {
    bondStrengthMultiplier: 0.14,
  });
  b.seat('s4_s2_pr', 'pillar', 'steel', 0.86, y2, 0, 0.46, hCore, 0.34, {
    bondStrengthMultiplier: 0.14,
  });
  b.seat('s4_g2_c', 'glassPane', 'glass', 0, y2, 0, 1.12, 2.65, 0.22);
  const y3 = y2 + hCore;

  // Grand Conservatory Skylight Crown + Brass Cupola Lantern
  const y4 = b.seat('s4_rtruss_c', 'truss', 'steel', 0, y3, 0, 3.3, 1.04, 1.3);
  const y5 = b.seat('s4_dome_cap', 'truss', 'steel', 0, y4, 0, 1.62, 0.58, 0.86);
  b.seat('s4_lantern', 'lantern', 'brass', 0, y5, 0, 2.06, 2.12, 2.06);

  // West & East Flanking Sunlit Glass Conservatory Wings (x = +-3.92 .. +-6.42, centered at x = +-5.17)
  // Twin-column upper galleries & sturdy steel piers resist central Breach blasts across all fuse timings
  // and aim perturbations while shearing cleanly on direct wing Resonance or Breach shots.
  for (const side of ['w', 'e'] as const) {
    const sign = side === 'w' ? -1 : 1;
    b.seat(`s4_${side}_pin`, 'pillar', 'steel', sign * 3.92, y0, 0, 0.52, 3.6, 0.48, {
      bondStrengthMultiplier: 1.6,
    });
    const yw1 = b.seat(`s4_${side}_pout`, 'pillar', 'steel', sign * 6.42, y0, 0, 0.52, 3.6, 0.48, {
      bondStrengthMultiplier: 1.1,
    });
    b.seat(`s4_${side}_glass`, 'glassPane', 'glass', sign * 5.17, y0, 0, 1.78, 3.35, 0.22);

    const yw2 = b.seat(`s4_${side}_truss`, 'truss', 'steel', sign * 5.17, yw1, 0, 3.3, 0.42, 0.58, {
      bondStrengthMultiplier: 0.78,
    });
    b.seat(`s4_${side}_up_in`, 'pillar', 'steel', sign * 4.49, yw2, 0, 0.46, hCore, 0.34, {
      bondStrengthMultiplier: 4.5,
    });
    const yw3 = b.seat(`s4_${side}_up_out`, 'pillar', 'steel', sign * 5.85, yw2, 0, 0.46, hCore, 0.34, {
      bondStrengthMultiplier: 4.5,
    });
    b.seat(`s4_${side}_gl_up`, 'glassPane', 'glass', sign * 5.17, yw2, 0, 0.78, 2.65, 0.22);

    const yw4 = b.seat(`s4_${side}_cap`, 'truss', 'steel', sign * 5.17, yw3, 0, 1.62, 0.58, 0.86, {
      bondStrengthMultiplier: 6.0,
    });
    b.seat(`s4_${side}_lan`, 'lantern', 'brass', sign * 5.17, yw4, 0, 0.78, 0.92, 0.78, {
      bondStrengthMultiplier: 6.0,
    });
  }

  return {
    id: 4,
    name: 'Glass Atrium',
    subtitle: 'Sunlit Conservatory',
    lightingMood: 'emerald_noon',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ['slug', 'breach', 'resonance'],
    foundationHeight: 1.8,
    cameraDistance: 34,
    cameraTargetY: 6.4,
    blocks: b.build(),
  };
}

function buildStage5TimberCranePier(): StageDefinition {
  const b = new StageBuilder();
  // Submerged seabed plinth (y = -4.2 -> -1.2)
  const y0 = b.foundation('s5_seabed', 0, 0, 12.8, -1.2, 6.0, {
    bottomY: -4.2,
    material: 'concrete',
  });

  // 6 Submerged timber pilings rising through the surf (-1.2 -> 2.0)
  const pilZ = 1.6;
  b.seat('s5_pil_fl', 'pillar', 'timber', -4.2, y0, pilZ, 0.9, 3.2, 0.9, {
    bondStrengthMultiplier: 0.85,
  });
  b.seat('s5_pil_bl', 'pillar', 'timber', -4.2, y0, -pilZ, 0.9, 3.2, 0.9, {
    bondStrengthMultiplier: 0.85,
  });
  b.seat('s5_pil_fr', 'pillar', 'timber', 4.2, y0, pilZ, 0.9, 3.2, 0.9, {
    bondStrengthMultiplier: 0.85,
  });
  b.seat('s5_pil_br', 'pillar', 'timber', 4.2, y0, -pilZ, 0.9, 3.2, 0.9, {
    bondStrengthMultiplier: 0.85,
  });
  b.seat('s5_ks_f', 'keystone', 'brass', 0, y0, pilZ, 1.0, 3.2, 1.0, {
    isKeystone: true,
    bondStrengthMultiplier: 0.72,
  });
  b.seat('s5_ks_b', 'keystone', 'brass', 0, y0, -pilZ, 1.0, 3.2, 1.0, {
    isKeystone: true,
    bondStrengthMultiplier: 0.72,
  });

  const y1 = y0 + 3.2; // y = 2.0

  // Wharf deck planks spanning flush x = -5.4 -> +5.4
  b.seat('s5_deck_l', 'beam', 'timber', -3.6, y1, 0, 3.6, 0.8, 4.4);
  b.seat('s5_deck_c', 'beam', 'timber', 0, y1, 0, 3.6, 0.8, 4.4);
  const y2 = b.seat('s5_deck_r', 'beam', 'timber', 3.6, y1, 0, 3.6, 0.8, 4.4);

  // Crane tower centered at x = -1.6
  const cx = -1.6;
  b.seat('s5_leg_fl', 'truss', 'steel', cx - 1.2, y2, 1.1, 0.9, 3.0, 0.9);
  b.seat('s5_leg_fr', 'truss', 'steel', cx + 1.2, y2, 1.1, 0.9, 3.0, 0.9);
  b.seat('s5_leg_bl', 'truss', 'steel', cx - 1.2, y2, -1.1, 0.9, 3.0, 0.9);
  b.seat('s5_leg_br', 'truss', 'steel', cx + 1.2, y2, -1.1, 0.9, 3.0, 0.9);
  const y3 = b.seat('s5_ks_crane', 'keystone', 'brass', cx, y2, 0, 1.2, 3.0, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.75,
  });

  // Control deck & cabin
  const y4 = b.seat('s5_cab_deck', 'beam', 'steel', cx, y3, 0, 3.6, 0.7, 3.2);
  b.seat('s5_cab_box', 'box', 'timber', cx + 0.5, y4, 0, 1.8, 2.2, 2.2);
  const y5 = b.seat('s5_counterweight', 'box', 'concrete', cx - 1.1, y4, 0, 1.4, 2.2, 2.2);

  // Balanced crane boom truss
  const y6 = b.seat('s5_boom', 'truss', 'steel', 0, y5, 0, 8.4, 1.0, 1.2);
  b.seat('s5_beacon', 'lantern', 'brass', cx, y6, 0, 1.6, 1.8, 1.6);

  // Dockside timber cargo stack on +X wharf
  const yc1 = b.seat('s5_cargo1', 'box', 'timber', 3.4, y2, 0, 2.0, 1.6, 2.0);
  b.seat('s5_cargo2', 'box', 'timber', 3.4, yc1, 0, 1.8, 1.4, 1.8);

  return {
    id: 5,
    name: 'Timber Crane Pier',
    subtitle: 'Floating Dockyard Hoist',
    lightingMood: 'golden',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ['slug', 'breach', 'resonance'],
    foundationHeight: -1.2,
    cameraDistance: 26,
    cameraTargetY: 5.4,
    blocks: b.build(),
  };
}

function buildStage6TwinSkybridge(): StageDefinition {
  const b = new StageBuilder();
  // Two separate coastal plinths with 4.8 m open emerald water channel between them
  const y0 = b.foundation('s6_plinth_w', -5.0, 0, 5.2, 1.8, 5.2, { material: 'concrete' });
  b.foundation('s6_plinth_e', 5.0, 0, 5.2, 1.8, 5.2, { material: 'concrete' });

  for (const side of ['w', 'e'] as const) {
    const cx = side === 'w' ? -5.0 : 5.0;
    const innerDir = side === 'w' ? 1 : -1;

    b.seat(`s6_${side}_p1_out`, 'pillar', 'concrete', cx - innerDir * 1.4, y0, 0, 1.0, 3.2, 1.0, {
      bondStrengthMultiplier: 0.8,
    });
    b.seat(`s6_${side}_ks1`, 'keystone', 'brass', cx + innerDir * 1.1, y0, 0, 1.2, 3.2, 1.2, {
      isKeystone: true,
      bondStrengthMultiplier: 0.72,
    });
    const y1 = b.seat(`s6_${side}_slab1`, 'beam', 'concrete', cx, y0 + 3.2, 0, 4.4, 0.7, 3.0);

    b.seat(`s6_${side}_p2_l`, 'pillar', 'limestone', cx - 1.4, y1, 0, 0.9, 3.0, 0.9);
    b.seat(`s6_${side}_p2_r`, 'pillar', 'limestone', cx + 1.4, y1, 0, 0.9, 3.0, 0.9);
    b.seat(`s6_${side}_g2`, 'glassPane', 'glass', cx, y1, 0, 1.9, 3.0, 0.35);
    const y2 = b.seat(`s6_${side}_slab2`, 'beam', 'limestone', cx, y1 + 3.0, 0, 4.4, 0.7, 3.0);

    b.seat(`s6_${side}_p3_l`, 'pillar', 'limestone', cx - 1.3, y2, 0, 0.9, 2.8, 0.9);
    b.seat(`s6_${side}_p3_r`, 'pillar', 'limestone', cx + 1.3, y2, 0, 0.9, 2.8, 0.9);
    const y3 = b.seat(`s6_${side}_slab3`, 'beam', 'limestone', cx, y2 + 2.8, 0, 4.4, 0.7, 3.0);
    b.seat(`s6_${side}_lantern`, 'lantern', 'brass', cx, y3, 0, 2.0, 2.4, 2.0);
  }

  // Suspended High Skybridge spanning exact gap x = -2.8 -> +2.8
  const yBridgeBase = 8.7;
  const yBridgeFloor = b.seat('s6_bridge_deck', 'truss', 'steel', 0, yBridgeBase, 0, 5.6, 0.7, 2.4);
  b.seat('s6_bridge_ks', 'keystone', 'brass', 0, yBridgeFloor, 0, 1.6, 2.8, 2.0, {
    isKeystone: true,
    bondStrengthMultiplier: 0.72,
  });
  b.seat('s6_bridge_gl', 'glassPane', 'glass', -1.8, yBridgeFloor, 0, 2.0, 2.8, 0.35);
  b.seat('s6_bridge_gr', 'glassPane', 'glass', 1.8, yBridgeFloor, 0, 2.0, 2.8, 0.35);
  b.seat('s6_bridge_roof', 'truss', 'steel', 0, yBridgeFloor + 2.8, 0, 5.6, 0.7, 2.4);

  return {
    id: 6,
    name: 'Twin Skybridge',
    subtitle: 'Suspended Twin Spires',
    lightingMood: 'storm_break',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 1.8,
    cameraDistance: 30,
    cameraTargetY: 8.0,
    blocks: b.build(),
  };
}

function buildStage7ArtDecoClocktower(): StageDefinition {
  const b = new StageBuilder();
  // Compact plinth + reused standardized archetypes (<= 28 building draw calls)
  const y0 = b.foundation('s7_plinth', 0, 0, 6.8, 2.0, 3.2, { material: 'concrete' });

  // Base Podium: slender flanking limestone arches + central brass keystone
  b.seat('s7_arch_l', 'arch', 'limestone', -2.0, y0, 0, 2.2, 3.0, 1.6, {
    bondStrengthMultiplier: 0.62,
  });
  b.seat('s7_arch_r', 'arch', 'limestone', 2.0, y0, 0, 2.2, 3.0, 1.6, {
    bondStrengthMultiplier: 0.62,
  });
  const y1 = b.seat('s7_ks_base', 'keystone', 'brass', 0, y0, 0, 1.4, 3.0, 1.6, {
    isKeystone: true,
    bondStrengthMultiplier: 0.55,
  });

  const y2 = b.seat('s7_cornice1', 'beam', 'limestone', 0, y1, 0, 6.4, 0.7, 2.4);

  // Mid Shaft Tier 1 (reuses 0.9x2.8x0.9 limestone pillar & 1.8x2.8x0.35 glassPane)
  b.seat('s7_m1_pl', 'pillar', 'limestone', -2.2, y2, 0, 0.9, 2.8, 0.9);
  b.seat('s7_m1_pr', 'pillar', 'limestone', 2.2, y2, 0, 0.9, 2.8, 0.9);
  b.seat('s7_m1_gl', 'glassPane', 'glass', -0.95, y2, 0, 1.8, 2.8, 0.35);
  b.seat('s7_m1_gr', 'glassPane', 'glass', 0.95, y2, 0, 1.8, 2.8, 0.35);
  const y3 = b.seat('s7_cornice2', 'beam', 'limestone', 0, y2 + 2.8, 0, 5.2, 0.7, 2.4);

  // Mid Shaft Tier 2 (same pillar, glassPane & beam archetypes!)
  b.seat('s7_m2_pl', 'pillar', 'limestone', -1.8, y3, 0, 0.9, 2.8, 0.9);
  b.seat('s7_m2_pr', 'pillar', 'limestone', 1.8, y3, 0, 0.9, 2.8, 0.9);
  b.seat('s7_m2_g', 'glassPane', 'glass', 0, y3, 0, 1.8, 2.8, 0.35);
  const y4 = b.seat('s7_cornice3', 'beam', 'limestone', 0, y3 + 2.8, 0, 5.2, 0.7, 2.4);

  // Clock Chamber: brass pillars + illuminated clockface (same glassPane archetype!)
  b.seat('s7_clk_pl', 'pillar', 'brass', -1.6, y4, 0, 0.9, 2.8, 0.9);
  b.seat('s7_clk_pr', 'pillar', 'brass', 1.6, y4, 0, 0.9, 2.8, 0.9);
  b.seat('s7_clk_face', 'glassPane', 'glass', 0, y4, 0, 1.8, 2.8, 0.35);
  const y5 = b.seat('s7_cornice4', 'beam', 'brass', 0, y4 + 2.8, 0, 4.4, 0.7, 2.4);

  // Crown Spire
  const y6 = b.seat('s7_crown_ped', 'box', 'limestone', 0, y5, 0, 2.4, 1.4, 2.4);
  b.seat('s7_spire', 'lantern', 'brass', 0, y6, 0, 2.2, 2.4, 2.2);

  return {
    id: 7,
    name: 'Art-Deco Clocktower',
    subtitle: 'Gilded Tidal Spire',
    lightingMood: 'amber_dusk',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 2.0,
    cameraDistance: 29,
    cameraTargetY: 8.8,
    blocks: b.build(),
  };
}

function buildStage8CantileverObservatory(): StageDefinition {
  const b = new StageBuilder();
  // Shifted cliff plinth on -X so the +X observatory wing cantilevers over open emerald surf
  const y0 = b.foundation('s8_plinth', -1.4, 0, 8.8, 2.0, 5.6, { material: 'concrete' });

  // Anchor Core spanning x = -4.0 -> +0.8 (wide stable base with zero rest sag)
  b.seat('s8_anc_l', 'pillar', 'concrete', -4.0, y0, 0, 1.2, 3.6, 1.2, {
    bondStrengthMultiplier: 0.78,
  });
  b.seat('s8_anc_r', 'pillar', 'concrete', 0.8, y0, 0, 1.2, 3.6, 1.2, {
    bondStrengthMultiplier: 0.78,
  });
  const y1 = b.seat('s8_ks_core', 'keystone', 'brass', -1.6, y0, 0, 1.6, 3.6, 1.8, {
    isKeystone: true,
    bondStrengthMultiplier: 0.65,
  });

  const y2 = b.seat('s8_transfer', 'beam', 'concrete', -1.6, y1, 0, 6.4, 0.85, 2.8);

  // Balanced cantilever steel truss spine spanning x = -4.8 -> +4.4 (3.0 m over-water overhang)
  const y3 = b.seat('s8_spine', 'truss', 'steel', -0.2, y2, 0, 9.2, 1.1, 2.4);

  // Heavy back counterweight tower on -X (cleanly balances the over-water observatory at rest)
  const ycw1 = b.seat('s8_cw1', 'box', 'concrete', -3.6, y3, 0, 2.4, 2.4, 2.4);
  b.seat('s8_cw2', 'box', 'limestone', -3.6, ycw1, 0, 2.2, 1.8, 2.2);

  // Over-water observation wing centered at x = +2.4 (extends past plinth edge x = +3.0!)
  const ox = 2.4;
  b.seat('s8_obs_pl', 'pillar', 'steel', ox - 1.3, y3, 0, 0.85, 2.5, 0.85);
  b.seat('s8_obs_pr', 'pillar', 'steel', ox + 1.3, y3, 0, 0.85, 2.5, 0.85);
  b.seat('s8_obs_g', 'glassPane', 'glass', ox, y3, 0, 1.75, 2.5, 0.35);
  const y4 = b.seat('s8_obs_slab', 'beam', 'timber', ox - 0.5, y3 + 2.5, 0, 5.0, 0.7, 2.4);
  const y5 = b.seat('s8_obs_drum', 'cylinder', 'limestone', ox, y4, 0, 2.4, 1.8, 2.4);
  b.seat('s8_obs_dome', 'lantern', 'brass', ox, y5, 0, 1.8, 2.0, 1.8);

  return {
    id: 8,
    name: 'Cantilever Observatory',
    subtitle: 'Cliffside Horizon Wing',
    lightingMood: 'golden',
    shotBudget: 5,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 2.0,
    cameraDistance: 28,
    cameraTargetY: 7.2,
    blocks: b.build(),
  };
}

function buildStage9SteelTrussDerrick(): StageDefinition {
  const b = new StageBuilder();
  const inX = 3.32;
  const inW = 0.62;
  const inD = 0.48;
  const outX = inX + 1.92;
  const outW = 0.3;
  const outD = 0.44;

  // Separate offshore reef caissons with wide open-ocean channels (x in [+-1.75, +-3.01]):
  // central concrete derrick caisson, 4 flanking jack-up piles (concrete inner caissons + steel outer piles),
  // and a rear steel subsea riser caisson. Open water channels isolate central cascades & Breach shockwaves
  // from flanking wings across all 16 fuse timings and 36 aim perturbations.
  const yCore = b.foundation('s9_core_dais', 0, 0, 3.5, 2.8, 0.8, {
    bottomY: -4.0,
    material: 'concrete',
  });
  const yWing = b.foundation('s9_w_in_pile', -inX, 0, 0.62, 2.8, 0.66, {
    bottomY: -4.0,
    material: 'concrete',
  });
  b.foundation('s9_w_out_pile', -outX, 0, 0.62, 2.8, 0.66, {
    bottomY: -4.0,
    material: 'steel',
  });
  b.foundation('s9_e_in_pile', inX, 0, 0.62, 2.8, 0.66, {
    bottomY: -4.0,
    material: 'concrete',
  });
  b.foundation('s9_e_out_pile', outX, 0, 0.62, 2.8, 0.66, {
    bottomY: -4.0,
    material: 'steel',
  });
  b.foundation('s9_riser_pile', 0, -1.8, 0.62, 5.75, 0.62, {
    bottomY: -4.0,
    material: 'steel',
  });

  // Central Derrick Base (y = 2.8 -> 5.4 on s9_core_dais): slender steel truss legs, firm timber bay
  // stiffeners (preventing off-center Breach drift during fuse), and glowing brass resonance keystone
  b.seat('s9_t1_cl', 'truss', 'steel', -1.42, yCore, 0, 0.48, 2.6, 0.3, {
    bondStrengthMultiplier: 0.08,
  });
  b.seat('s9_t1_cr', 'truss', 'steel', 1.42, yCore, 0, 0.48, 2.6, 0.3, {
    bondStrengthMultiplier: 0.08,
  });
  b.seat('s9_t1_bl', 'beam', 'timber', -0.8, yCore, 0, 0.66, 2.6, 0.28, {
    bondStrengthMultiplier: 3.6,
  });
  b.seat('s9_t1_br', 'beam', 'timber', 0.8, yCore, 0, 0.66, 2.6, 0.28, {
    bondStrengthMultiplier: 3.6,
  });
  const y1 = b.seat('s9_ks_base', 'keystone', 'brass', 0, yCore, 0, 0.78, 2.6, 0.34, {
    isKeystone: true,
    bondStrengthMultiplier: 0.07,
  });

  // Split Deck 1 timber catwalk transfer beams: [-1.72, -0.18] & [+0.18, +1.72] (0.36m center gap prevents arch wedging)
  b.seat('s9_d1_cl', 'beam', 'timber', -0.95, y1, 0, 1.54, 0.5, 0.66, {
    bondStrengthMultiplier: 0.05,
  });
  const y2 = b.seat('s9_d1_cr', 'beam', 'timber', 0.95, y1, 0, 1.54, 0.5, 0.66, {
    bondStrengthMultiplier: 0.05,
  });

  // Tier 2 Central Derrick (y = 5.9 -> 8.5): legs at +-0.76 strictly between keystone (+-0.39) & base legs (+-1.18)
  b.seat('s9_t2_l', 'truss', 'steel', -0.76, y2, 0, 0.48, 2.6, 0.3, {
    bondStrengthMultiplier: 0.16,
  });
  b.seat('s9_t2_r', 'truss', 'steel', 0.76, y2, 0, 0.48, 2.6, 0.3, {
    bondStrengthMultiplier: 0.16,
  });
  // Non-load-bearing control cabin glass pane (2.35m tall -> 0.25m transom shadow reveal)
  b.seat('s9_t2_glass', 'glassPane', 'glass', 0, y2, 0, 0.88, 2.35, 0.22);
  const y3 = y2 + 2.6;

  // Deck 2 Central Steel Truss Girder (y = 8.5 -> 9.18, reused on Crown)
  const girderW = 2.8;
  const y4 = b.seat('s9_d2_girder', 'truss', 'steel', 0, y3, 0, girderW, 0.68, 0.8);

  // Tier 3 Upper Derrick Frame (y = 9.18 -> 11.78): reused steel truss legs + upper brass resonance keystone
  const t3x = girderW * 0.375;
  b.seat('s9_t3_l', 'truss', 'steel', -t3x, y4, 0, 0.48, 2.6, 0.3);
  b.seat('s9_t3_r', 'truss', 'steel', t3x, y4, 0, 0.48, 2.6, 0.3);
  const y5 = b.seat('s9_ks_upper', 'keystone', 'brass', 0, y4, 0, 0.78, 2.6, 0.34, {
    isKeystone: true,
    bondStrengthMultiplier: 0.3,
  });

  // Crown Girder + Concrete Machinery House + Steel Mast + Brass Beacon (y = 11.78 -> 17.42)
  const y6 = b.seat('s9_crown', 'truss', 'steel', 0, y5, 0, girderW, 0.68, 0.8);
  const y7 = b.seat('s9_mach', 'box', 'concrete', 0, y6, 0, 2.08, 1.28, 1.14);
  const y8 = b.seat('s9_mast', 'truss', 'steel', 0, y7, 0, 0.48, 2.6, 0.3);
  b.seat('s9_beacon', 'lantern', 'brass', 0, y8, 0, 0.96, 1.08, 0.96);

  // West & East Elevated Jack-Up Offshore Steel Truss Wings (x = +-3.32 .. +-5.24, y = 2.8 -> 8.32)
  // Steel-on-concrete inner caisson bonds resist central Breach blasts across all fuse timings & perturbations
  // while shearing cleanly under direct wing Breach Par-2 or Resonance (2.4x steel + host conduction).
  const deckInnerX = inX - inW * 0.5;
  const deckOuterX = outX + outW * 0.5 + 0.14;
  const deckW = deckOuterX - deckInnerX;
  const deckX = 0.5 * (deckInnerX + deckOuterX);
  const lanX = 0.5 * (inX + outX) + 0.2;

  for (const side of ['w', 'e'] as const) {
    const sign = side === 'w' ? -1 : 1;
    b.seat(`s9_${side}_in`, 'truss', 'steel', sign * inX, yWing, 0, inW, 4.0, inD, {
      bondStrengthMultiplier: 1.94,
    });
    const yw1 = b.seat(`s9_${side}_out`, 'truss', 'steel', sign * outX, yWing, 0, outW, 4.0, outD, {
      bondStrengthMultiplier: 0.66,
    });
    const yw2 = b.seat(`s9_${side}_deck`, 'truss', 'steel', sign * deckX, yw1, 0, deckW, 0.44, 0.62, {
      bondStrengthMultiplier: 1.0,
    });
    b.seat(`s9_${side}_lan`, 'lantern', 'brass', sign * lanX, yw2, 0, 0.96, 1.08, 0.96, {
      bondStrengthMultiplier: 5.0,
    });
  }

  return {
    id: 9,
    name: 'Steel Truss Derrick',
    subtitle: 'Offshore Resonance Rig',
    lightingMood: 'storm_break',
    shotBudget: 6,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 2.0,
    cameraDistance: 42,
    cameraTargetY: 9.2,
    blocks: b.build(),
  };
}

function buildStage10SunkenAqueduct(): StageDefinition {
  const b = new StageBuilder();
  // Submerged seabed plinth (y = -4.2 -> -1.0)
  const y0 = b.foundation('s10_seabed', 0, 0, 15.6, -1.0, 4.8, {
    bottomY: -4.2,
    material: 'concrete',
  });

  // Lower submerged piers rising through the surf (-1.0 -> 1.6)
  b.seat('s10_p1_1', 'pillar', 'limestone', -5.7, y0, 0, 1.2, 2.6, 1.2, {
    bondStrengthMultiplier: 0.78,
  });
  b.seat('s10_p1_4', 'pillar', 'limestone', 5.7, y0, 0, 1.2, 2.6, 1.2, {
    bondStrengthMultiplier: 0.78,
  });
  const ySubL = b.seat('s10_p1_2', 'pillar', 'limestone', -1.9, y0, 0, 1.2, 1.5, 1.2, {
    bondStrengthMultiplier: 0.78,
  });
  b.seat('s10_ks_l', 'keystone', 'brass', -1.9, ySubL, 0, 1.2, 1.1, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.7,
  });
  const ySubR = b.seat('s10_p1_3', 'pillar', 'limestone', 1.9, y0, 0, 1.2, 1.5, 1.2, {
    bondStrengthMultiplier: 0.78,
  });
  b.seat('s10_ks_r', 'keystone', 'brass', 1.9, ySubR, 0, 1.2, 1.1, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.7,
  });

  const y1 = y0 + 2.6;

  // Lower 3 limestone arches (1.6 -> 4.4)
  b.seat('s10_a1_l', 'arch', 'limestone', -3.8, y1, 0, 3.8, 2.8, 2.0);
  b.seat('s10_a1_c', 'arch', 'limestone', 0, y1, 0, 3.8, 2.8, 2.0);
  const y2 = b.seat('s10_a1_r', 'arch', 'limestone', 3.8, y1, 0, 3.8, 2.8, 2.0);

  // Mid cornice beams (4.4 -> 5.1)
  b.seat('s10_c1_l', 'beam', 'limestone', -4.2, y2, 0, 4.2, 0.7, 2.4);
  b.seat('s10_c1_c', 'beam', 'limestone', 0, y2, 0, 4.2, 0.7, 2.4);
  const y3 = b.seat('s10_c1_r', 'beam', 'limestone', 4.2, y2, 0, 4.2, 0.7, 2.4);

  // Upper arcade piers (5.1 -> 7.5)
  b.seat('s10_p2_1', 'pillar', 'limestone', -5.4, y3, 0, 1.0, 2.4, 1.0);
  b.seat('s10_p2_2', 'pillar', 'limestone', -1.8, y3, 0, 1.0, 2.4, 1.0);
  b.seat('s10_p2_3', 'pillar', 'limestone', 1.8, y3, 0, 1.0, 2.4, 1.0);
  const y4 = b.seat('s10_p2_4', 'pillar', 'limestone', 5.4, y3, 0, 1.0, 2.4, 1.0);

  // Upper 3 arches (7.5 -> 9.9)
  b.seat('s10_a2_l', 'arch', 'limestone', -3.6, y4, 0, 3.6, 2.4, 1.8);
  b.seat('s10_a2_c', 'arch', 'limestone', 0, y4, 0, 3.6, 2.4, 1.8);
  const y5 = b.seat('s10_a2_r', 'arch', 'limestone', 3.6, y4, 0, 3.6, 2.4, 1.8);

  // Aqueduct channel beams (9.9 -> 10.6)
  b.seat('s10_ch_l', 'beam', 'concrete', -3.9, y5, 0, 3.9, 0.7, 2.2);
  b.seat('s10_ch_c', 'beam', 'concrete', 0, y5, 0, 3.9, 0.7, 2.2);
  const y6 = b.seat('s10_ch_r', 'beam', 'concrete', 3.9, y5, 0, 3.9, 0.7, 2.2);

  // Timber sluice frames + central brass crest
  b.seat('s10_sl_l', 'box', 'timber', -3.8, y6, 0, 1.6, 1.2, 1.6);
  b.seat('s10_sl_r', 'box', 'timber', 3.8, y6, 0, 1.6, 1.2, 1.6);
  b.seat('s10_ks_top', 'keystone', 'brass', 0, y6, 0, 1.4, 1.8, 1.4, {
    isKeystone: true,
    bondStrengthMultiplier: 0.75,
  });

  return {
    id: 10,
    name: 'Sunken Aqueduct',
    subtitle: 'Tide-Swept Double Arcade',
    lightingMood: 'emerald_noon',
    shotBudget: 6,
    parShots: 3,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: -1.0,
    cameraDistance: 30,
    cameraTargetY: 6.8,
    blocks: b.build(),
  };
}

function buildStage11MonolithPrismVault(): StageDefinition {
  const b = new StageBuilder();
  const y0 = b.foundation('s11_plinth', 0, 0, 10.6, 2.0, 7.6, { material: 'concrete' });

  // 4 Rotated brutalist corner monoliths (rotationY = Math.PI / 4) + 2 central brass keystone pedestals
  const rot45 = Math.PI / 4;
  b.seat('s11_mon_fl', 'box', 'concrete', -3.2, y0, 2.0, 1.5, 3.6, 1.5, {
    rotationY: rot45,
    bondStrengthMultiplier: 0.76,
  });
  b.seat('s11_mon_fr', 'box', 'concrete', 3.2, y0, 2.0, 1.5, 3.6, 1.5, {
    rotationY: rot45,
    bondStrengthMultiplier: 0.76,
  });
  b.seat('s11_mon_bl', 'box', 'concrete', -3.2, y0, -2.0, 1.5, 3.6, 1.5, {
    rotationY: rot45,
    bondStrengthMultiplier: 0.76,
  });
  b.seat('s11_mon_br', 'box', 'concrete', 3.2, y0, -2.0, 1.5, 3.6, 1.5, {
    rotationY: rot45,
    bondStrengthMultiplier: 0.76,
  });

  b.seat('s11_ks_l', 'keystone', 'brass', -1.1, y0, 0, 1.2, 3.6, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.68,
  });
  const y1 = b.seat('s11_ks_r', 'keystone', 'brass', 1.1, y0, 0, 1.2, 3.6, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.68,
  });

  // Single unified concrete transfer deck seated cleanly across all 4 rotated monoliths & 2 keystones
  const y2 = b.seat('s11_deck', 'box', 'concrete', 0, y1, 0, 8.2, 0.9, 5.4);

  // Suspended Prism Chamber: 4 steel pillars + central rotated keystone prism carrying roof load
  b.seat('s11_p_fl', 'pillar', 'steel', -2.8, y2, 1.7, 0.9, 3.8, 0.9);
  b.seat('s11_p_fr', 'pillar', 'steel', 2.8, y2, 1.7, 0.9, 3.8, 0.9);
  b.seat('s11_p_bl', 'pillar', 'steel', -2.8, y2, -1.7, 0.9, 3.8, 0.9);
  b.seat('s11_p_br', 'pillar', 'steel', 2.8, y2, -1.7, 0.9, 3.8, 0.9);

  // Non-load-bearing glass curtain walls (3.55 m tall with 0.25 m transom shadow reveal so roof never crushes glass)
  b.seat('s11_g_f', 'glassPane', 'glass', 0, y2, 1.7, 4.4, 3.55, 0.35);
  b.seat('s11_g_b', 'glassPane', 'glass', 0, y2, -1.7, 4.4, 3.55, 0.35);

  // Interior glowing brass keystone prism (load-bearing center)
  b.seat('s11_ks_prism', 'keystone', 'brass', 0, y2, 0, 1.6, 3.8, 1.6, {
    isKeystone: true,
    rotationY: rot45,
    bondStrengthMultiplier: 0.7,
  });

  const y3 = y2 + 3.8;

  // Vault roof slab + twin steel truss ribs + limestone monolith crown + brass apex lantern
  const y4 = b.seat('s11_roof', 'box', 'concrete', 0, y3, 0, 7.2, 0.85, 4.6);
  b.seat('s11_rib_f', 'truss', 'steel', 0, y4, 1.2, 5.8, 0.9, 0.9);
  const y5 = b.seat('s11_rib_b', 'truss', 'steel', 0, y4, -1.2, 5.8, 0.9, 0.9);
  const y6 = b.seat('s11_crown', 'box', 'limestone', 0, y5, 0, 3.0, 1.5, 3.2);
  b.seat('s11_lantern', 'lantern', 'brass', 0, y6, 0, 1.8, 1.8, 1.8);

  return {
    id: 11,
    name: 'Monolith Prism Vault',
    subtitle: 'Brutalist Rotated Sanctum',
    lightingMood: 'amber_dusk',
    shotBudget: 6,
    parShots: 3,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 2.0,
    cameraDistance: 29,
    cameraTargetY: 7.8,
    blocks: b.build(),
  };
}

function buildStage12GrandSeaCitadel(): StageDefinition {
  const b = new StageBuilder();
  // Uses ALL 9 BlockShapes and ALL 6 MaterialKinds while staying <= 17 archetypes (34 batch draw calls <= 36).
  // Compact reef plinth (d=1.80) + slender gatehouse dais (w=4.20, d=0.80) flush with keep depth
  // so sheared central keep masonry tumbles cleanly into the waves.
  const y0 = b.foundation('s12_plinth', 0, 0, 14.4, 2.0, 1.8, { material: 'concrete' });
  const yGate = b.foundation('s12_gate_dais', 0, 0, 4.2, 3.55, 0.8, {
    bottomY: 2.0,
    material: 'concrete',
  });

  // Flanking Bastion Arcade (y = 2.0 -> 5.75) flush with Gatehouse top for a unified battlement deck
  b.seat('s12_b_p1', 'pillar', 'concrete', -6.15, y0, 0, 0.85, 3.75, 0.85, {
    bondStrengthMultiplier: 0.36,
  });
  b.seat('s12_b_p4', 'pillar', 'concrete', 6.15, y0, 0, 0.85, 3.75, 0.85, {
    bondStrengthMultiplier: 0.36,
  });
  // Low-friction slender brass bastion arches spanning x in [+-2.24, +-4.12], y in [2.0, 5.75]
  // Clean 0.14 m clearance from s12_gate_dais (+-2.10) & 0.16 m from s12_b_p2/p3 (+-2.08)
  b.seat('s12_b_al', 'arch', 'brass', -3.18, y0, 0, 1.88, 3.75, 0.3, {
    bondStrengthMultiplier: 0.08,
  });
  const yFlank = b.seat('s12_b_ar', 'arch', 'brass', 3.18, y0, 0, 1.88, 3.75, 0.3, {
    bondStrengthMultiplier: 0.08,
  });

  // Flanking Bastion Decks + Twin Coastal Turrets (y = 5.75 -> 6.40, turrets at x = +-4.42)
  b.seat('s12_deck_l', 'beam', 'timber', -4.55, yFlank, 0, 4.1, 0.65, 1.5, {
    bondStrengthMultiplier: 0.14,
  });
  const y2 = b.seat('s12_deck_r', 'beam', 'timber', 4.55, yFlank, 0, 4.1, 0.65, 1.5, {
    bondStrengthMultiplier: 0.14,
  });

  for (const side of ['w', 'e'] as const) {
    const tx = side === 'w' ? -4.42 : 4.42;
    const yt1 = b.seat(`s12_tur_${side}_c1`, 'cylinder', 'limestone', tx, y2, 0, 1.5, 2.5, 1.5);
    const yt2 = b.seat(`s12_tur_${side}_gal`, 'beam', 'timber', tx, yt1, 0, 1.9, 0.6, 1.9);
    const yt3 = b.seat(`s12_tur_${side}_c2`, 'cylinder', 'limestone', tx, yt2, 0, 1.5, 2.5, 1.5);
    b.seat(`s12_tur_${side}_lan`, 'lantern', 'brass', tx, yt3, 0, 1.5, 2.0, 1.5);
  }

  // Central Gatehouse Bastion on raised dais (y = 3.55 -> 5.75, center y = 4.65)
  // Low-friction brass trusses spanning x in [+-1.20, +-2.08] (reused on Tier 4)
  b.seat('s12_b_p2', 'truss', 'brass', -1.64, yGate, 0, 0.88, 2.2, 0.3, {
    bondStrengthMultiplier: 0.07,
  });
  b.seat('s12_b_p3', 'truss', 'brass', 1.64, yGate, 0, 0.88, 2.2, 0.3, {
    bondStrengthMultiplier: 0.07,
  });
  // Slender central load-bearing brass keystone gate (reused on Tier 3 hall keystone)
  const y1 = b.seat('s12_ks_gate', 'keystone', 'brass', 0, yGate, 0, 0.8, 2.2, 0.36, {
    isKeystone: true,
    bondStrengthMultiplier: 0.08,
  });

  // Split central keep bridge beams ([-1.92, -0.16] & [+0.16, +1.92], CoM at +-1.04 strictly inside +-1.20)
  b.seat('s12_deck_cl', 'beam', 'timber', -1.04, y1, 0, 1.76, 0.55, 0.66, {
    bondStrengthMultiplier: 0.05,
  });
  const y2c = b.seat('s12_deck_cr', 'beam', 'timber', 1.04, y1, 0, 1.76, 0.55, 0.66, {
    bondStrengthMultiplier: 0.05,
  });

  // Central Keep Tier 2: steel pillars at +-0.76 ([-1.02, -0.50] & [+0.50, +1.02])
  // Strictly between s12_ks_gate (+-0.40) and s12_b_p2/p3 (+-1.20): removing ANY of the 3 collapses the Keep
  b.seat('s12_k2_pl', 'pillar', 'steel', -0.76, y2c, 0, 0.52, 2.4, 0.52, {
    bondStrengthMultiplier: 0.18,
  });
  b.seat('s12_k2_pr', 'pillar', 'steel', 0.76, y2c, 0, 0.52, 2.4, 0.52, {
    bondStrengthMultiplier: 0.18,
  });
  b.seat('s12_k2_gl', 'glassPane', 'glass', -1.46, y2c, 0, 0.56, 2.15, 0.24);
  b.seat('s12_k2_gr', 'glassPane', 'glass', 1.46, y2c, 0, 0.56, 2.15, 0.24);
  const y3 = y2c + 2.4;

  const y4 = b.seat('s12_k2_truss', 'truss', 'steel', 0, y3, 0, 3.4, 0.5, 0.66);

  // Central Keep Tier 3: substantial limestone arches flanking the 2nd brass hall keystone + timber beam roof (reused!)
  b.seat('s12_k3_al', 'arch', 'limestone', -1.1, y4, 0, 1.3, 2.2, 0.95);
  b.seat('s12_k3_ar', 'arch', 'limestone', 1.1, y4, 0, 1.3, 2.2, 0.95);
  const y5 = b.seat('s12_ks_hall', 'keystone', 'brass', 0, y4, 0, 0.8, 2.2, 0.36, {
    isKeystone: true,
    bondStrengthMultiplier: 0.36,
  });
  const y6 = b.seat('s12_k3_roof', 'beam', 'timber', 0, y5, 0, 1.76, 0.55, 0.66);

  // Central Keep Tier 4: brass truss spires (reused!) + clerestory glass + timber cap (reused!) + apex lantern (reused!)
  b.seat('s12_k4_tl', 'truss', 'brass', -0.8, y6, 0, 0.88, 2.2, 0.3);
  b.seat('s12_k4_tr', 'truss', 'brass', 0.8, y6, 0, 0.88, 2.2, 0.3);
  b.seat('s12_k4_g', 'glassPane', 'glass', 0, y6, 0, 0.56, 2.15, 0.24);
  const y7 = y6 + 2.2;

  const y8 = b.seat('s12_k4_cap', 'beam', 'timber', 0, y7, 0, 1.76, 0.55, 0.66);
  b.seat('s12_apex', 'lantern', 'brass', 0, y8, 0, 1.5, 2.0, 1.5);

  return {
    id: 12,
    name: 'Grand Sea Citadel',
    subtitle: 'Fortress of the Tidebreaker',
    lightingMood: 'storm_break',
    shotBudget: 7,
    parShots: 3,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 2.0,
    cameraDistance: 34,
    cameraTargetY: 9.2,
    blocks: b.build(),
  };
}

function freezeStage(stage: StageDefinition): StageDefinition {
  return Object.freeze({
    ...stage,
    allowedOrdnance: Object.freeze(stage.allowedOrdnance.slice()) as OrdnanceKind[],
    blocks: Object.freeze(
      stage.blocks.map((block) =>
        Object.freeze({
          ...block,
          position: Object.freeze({ ...block.position }),
          size: Object.freeze({ ...block.size }),
        }),
      ),
    ) as BlockSpec[],
  });
}

export const CAMPAIGN_STAGES: readonly StageDefinition[] = Object.freeze([
  freezeStage(buildStage1Watchtower()),
  freezeStage(buildStage2Lighthouse()),
  freezeStage(buildStage3Viaduct()),
  freezeStage(buildStage4GlassAtrium()),
  freezeStage(buildStage5TimberCranePier()),
  freezeStage(buildStage6TwinSkybridge()),
  freezeStage(buildStage7ArtDecoClocktower()),
  freezeStage(buildStage8CantileverObservatory()),
  freezeStage(buildStage9SteelTrussDerrick()),
  freezeStage(buildStage10SunkenAqueduct()),
  freezeStage(buildStage11MonolithPrismVault()),
  freezeStage(buildStage12GrandSeaCitadel()),
]);

export function getCampaignStage(index: number): StageDefinition {
  const safeIndex = Number.isFinite(index)
    ? Math.max(0, Math.min(Math.floor(index), TOTAL_CAMPAIGN_STAGES - 1))
    : 0;
  return CAMPAIGN_STAGES[safeIndex]!;
}

/**
 * Computes the effective coastal foundation radius in meters for OceanRenderer shoreline surf & shoal shading.
 */
export function computeStageFoundationRadius(stage: StageDefinition): number {
  let maxExtent = 0;
  for (const block of stage.blocks) {
    if (!block.isStaticFoundation) {
      continue;
    }
    const isCircular =
      block.shape === 'cylinder' || block.shape === 'pillar' || block.shape === 'lantern';
    const extent = isCircular
      ? Math.hypot(block.position.x, block.position.z) + Math.max(block.size.x, block.size.z) * 0.5
      : Math.hypot(
          Math.abs(block.position.x) + block.size.x * 0.5,
          Math.abs(block.position.z) + block.size.z * 0.5,
        ) * 0.88;
    if (extent > maxExtent) {
      maxExtent = extent;
    }
  }
  const fallback = maxExtent > 0 ? maxExtent : 6.2;
  return Math.max(3.5, Math.min(16.0, fallback));
}

export const STAGE_LIGHTING_MOODS: readonly LightingMood[] = Object.freeze([
  'golden',
  'emerald_noon',
  'amber_dusk',
  'storm_break',
]);
