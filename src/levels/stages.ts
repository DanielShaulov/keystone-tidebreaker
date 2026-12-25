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
  const y0 = b.foundation('s4_plinth', 0, 0, 10.0, 1.8, 5.4, { material: 'concrete' });

  // Story 1: 4 outer steel pillars + 2 central brass keystones + 4 glass curtain walls
  const zRow = 1.6;
  b.seat('s4_s1_p_fl', 'pillar', 'steel', -3.8, y0, zRow, 0.8, 3.4, 0.8, {
    bondStrengthMultiplier: 0.68,
  });
  b.seat('s4_s1_p_fr', 'pillar', 'steel', 3.8, y0, zRow, 0.8, 3.4, 0.8, {
    bondStrengthMultiplier: 0.68,
  });
  b.seat('s4_s1_p_bl', 'pillar', 'steel', -3.8, y0, -zRow, 0.8, 3.4, 0.8, {
    bondStrengthMultiplier: 0.68,
  });
  b.seat('s4_s1_p_br', 'pillar', 'steel', 3.8, y0, -zRow, 0.8, 3.4, 0.8, {
    bondStrengthMultiplier: 0.68,
  });

  b.seat('s4_ks_f', 'keystone', 'brass', 0, y0, zRow, 1.0, 3.4, 1.0, {
    isKeystone: true,
    bondStrengthMultiplier: 0.6,
  });
  b.seat('s4_ks_b', 'keystone', 'brass', 0, y0, -zRow, 1.0, 3.4, 1.0, {
    isKeystone: true,
    bondStrengthMultiplier: 0.6,
  });

  // Flush glass panes between x = ±3.8 (radius 0.4 -> 3.4) and x = 0 (half 0.5 -> 0.5): width = 2.9, center = ±1.95
  b.seat('s4_g1_fl', 'glassPane', 'glass', -1.95, y0, zRow, 2.9, 3.4, 0.35);
  b.seat('s4_g1_fr', 'glassPane', 'glass', 1.95, y0, zRow, 2.9, 3.4, 0.35);
  b.seat('s4_g1_bl', 'glassPane', 'glass', -1.95, y0, -zRow, 2.9, 3.4, 0.35);
  b.seat('s4_g1_br', 'glassPane', 'glass', 1.95, y0, -zRow, 2.9, 3.4, 0.35);

  const y1 = y0 + 3.4;

  // Longitudinal steel trusses along z = ±1.6 + cross beams fitting strictly between z = -1.15..+1.15 (depth 2.3)
  b.seat('s4_truss_f', 'truss', 'steel', 0, y1, zRow, 8.8, 0.9, 0.9, {
    bondStrengthMultiplier: 0.78,
  });
  b.seat('s4_truss_b', 'truss', 'steel', 0, y1, -zRow, 8.8, 0.9, 0.9, {
    bondStrengthMultiplier: 0.78,
  });
  b.seat('s4_xbeam_l', 'beam', 'steel', -3.8, y1, 0, 0.9, 0.9, 2.3);
  b.seat('s4_xbeam_c', 'beam', 'steel', 0, y1, 0, 0.9, 0.9, 2.3);
  const y2 = b.seat('s4_xbeam_r', 'beam', 'steel', 3.8, y1, 0, 0.9, 0.9, 2.3);

  // Story 2: upper glass pavilion
  b.seat('s4_s2_p_fl', 'pillar', 'steel', -2.6, y2, zRow, 0.8, 3.2, 0.8, {
    bondStrengthMultiplier: 0.75,
  });
  b.seat('s4_s2_p_fr', 'pillar', 'steel', 2.6, y2, zRow, 0.8, 3.2, 0.8, {
    bondStrengthMultiplier: 0.75,
  });
  b.seat('s4_s2_p_bl', 'pillar', 'steel', -2.6, y2, -zRow, 0.8, 3.2, 0.8, {
    bondStrengthMultiplier: 0.75,
  });
  b.seat('s4_s2_p_br', 'pillar', 'steel', 2.6, y2, -zRow, 0.8, 3.2, 0.8, {
    bondStrengthMultiplier: 0.75,
  });

  b.seat('s4_g2_f', 'glassPane', 'glass', 0, y2, zRow, 4.4, 3.2, 0.35);
  b.seat('s4_g2_b', 'glassPane', 'glass', 0, y2, -zRow, 4.4, 3.2, 0.35);

  const y3 = y2 + 3.2;

  // Roof steel trusses + central skylight + brass finial lantern
  b.seat('s4_rtruss_f', 'truss', 'steel', 0, y3, zRow, 6.4, 0.9, 0.9);
  b.seat('s4_rtruss_b', 'truss', 'steel', 0, y3, -zRow, 6.4, 0.9, 0.9);
  const y4 = b.seat('s4_sky_beam', 'beam', 'steel', 0, y3, 0, 2.4, 0.9, 2.3);
  b.seat('s4_lantern', 'lantern', 'brass', 0, y4, 0, 2.0, 2.4, 2.0);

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
    cameraDistance: 25,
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
  const y0 = b.foundation('s9_plinth', 0, 0, 9.6, 1.8, 6.2, { material: 'concrete' });

  // Tier 1: 4 vertical steel truss legs at (±2.6, ±1.5) + central glowing brass keystone riser
  b.seat('s9_t1_fl', 'truss', 'steel', -2.6, y0, 1.5, 1.0, 3.0, 1.0, {
    bondStrengthMultiplier: 0.76,
  });
  b.seat('s9_t1_fr', 'truss', 'steel', 2.6, y0, 1.5, 1.0, 3.0, 1.0, {
    bondStrengthMultiplier: 0.76,
  });
  b.seat('s9_t1_bl', 'truss', 'steel', -2.6, y0, -1.5, 1.0, 3.0, 1.0, {
    bondStrengthMultiplier: 0.76,
  });
  b.seat('s9_t1_br', 'truss', 'steel', 2.6, y0, -1.5, 1.0, 3.0, 1.0, {
    bondStrengthMultiplier: 0.76,
  });
  const y1 = b.seat('s9_ks_base', 'keystone', 'brass', 0, y0, 0, 1.4, 3.0, 1.4, {
    isKeystone: true,
    bondStrengthMultiplier: 0.65,
  });

  // Deck 1: sturdy horizontal steel truss girders + flush timber catwalk (z = -1.0..+1.0)
  b.seat('s9_d1_f', 'truss', 'steel', 0, y1, 1.5, 6.4, 0.9, 1.0);
  b.seat('s9_d1_b', 'truss', 'steel', 0, y1, -1.5, 6.4, 0.9, 1.0);
  const y2 = b.seat('s9_cat1', 'beam', 'timber', 0, y1, 0, 6.4, 0.9, 2.0);

  // Tier 2: directly aligned vertical steel truss legs (zero mid-span sag!) + central steel truss spine
  b.seat('s9_t2_fl', 'truss', 'steel', -2.4, y2, 1.5, 1.0, 3.0, 1.0);
  b.seat('s9_t2_fr', 'truss', 'steel', 2.4, y2, 1.5, 1.0, 3.0, 1.0);
  b.seat('s9_t2_bl', 'truss', 'steel', -2.4, y2, -1.5, 1.0, 3.0, 1.0);
  b.seat('s9_t2_br', 'truss', 'steel', 2.4, y2, -1.5, 1.0, 3.0, 1.0);
  const y3 = b.seat('s9_t2_core', 'truss', 'steel', 0, y2, 0, 1.0, 3.0, 1.0);

  // Deck 2 (same girder & timber beam geometry reused!)
  b.seat('s9_d2_f', 'truss', 'steel', 0, y3, 1.5, 6.4, 0.9, 1.0);
  b.seat('s9_d2_b', 'truss', 'steel', 0, y3, -1.5, 6.4, 0.9, 1.0);
  const y4 = b.seat('s9_cat2', 'beam', 'timber', 0, y3, 0, 6.4, 0.9, 2.0);

  // Tier 3: upper derrick legs + upper brass keystone node
  b.seat('s9_t3_l', 'truss', 'steel', -1.8, y4, 0, 1.0, 2.8, 1.0);
  b.seat('s9_t3_r', 'truss', 'steel', 1.8, y4, 0, 1.0, 2.8, 1.0);
  const y5 = b.seat('s9_ks_upper', 'keystone', 'brass', 0, y4, 0, 1.2, 2.8, 1.2, {
    isKeystone: true,
    bondStrengthMultiplier: 0.68,
  });

  const y6 = b.seat('s9_crown', 'truss', 'steel', 0, y5, 0, 4.8, 0.9, 2.2);

  // Tier 4: machinery house + derrick mast + beacon
  const y7 = b.seat('s9_mach', 'box', 'concrete', 0, y6, 0, 2.8, 1.6, 2.0);
  const y8 = b.seat('s9_mast', 'truss', 'steel', 0, y7, 0, 1.0, 1.8, 1.0);
  b.seat('s9_beacon', 'lantern', 'brass', 0, y8, 0, 1.6, 1.6, 1.6);

  return {
    id: 9,
    name: 'Steel Truss Derrick',
    subtitle: 'Offshore Resonance Rig',
    lightingMood: 'storm_break',
    shotBudget: 6,
    parShots: 2,
    collapseThreshold: DEFAULT_COLLAPSE_THRESHOLD,
    allowedOrdnance: ALL_ORDNANCE.slice(),
    foundationHeight: 1.8,
    cameraDistance: 30,
    cameraTargetY: 8.6,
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
  // Uses ALL 9 BlockShapes and ALL 6 MaterialKinds while staying <= 13 archetypes
  const y0 = b.foundation('s12_plinth', 0, 0, 14.4, 2.0, 6.6, { material: 'concrete' });

  // Lower Fortress Bastion (y = 2.0 -> 5.6)
  b.seat('s12_b_p1', 'pillar', 'concrete', -6.0, y0, 0, 1.1, 2.8, 1.1, {
    bondStrengthMultiplier: 0.68,
  });
  b.seat('s12_b_p2', 'pillar', 'concrete', -2.4, y0, 0, 1.1, 2.8, 1.1, {
    bondStrengthMultiplier: 0.68,
  });
  b.seat('s12_b_p3', 'pillar', 'concrete', 2.4, y0, 0, 1.1, 2.8, 1.1, {
    bondStrengthMultiplier: 0.68,
  });
  b.seat('s12_b_p4', 'pillar', 'concrete', 6.0, y0, 0, 1.1, 2.8, 1.1, {
    bondStrengthMultiplier: 0.68,
  });
  // Flanking arches between x = ±6.0 and ±2.4
  b.seat('s12_b_al', 'arch', 'limestone', -4.2, y0, 0, 2.5, 2.8, 2.0, {
    bondStrengthMultiplier: 0.72,
  });
  b.seat('s12_b_ar', 'arch', 'limestone', 4.2, y0, 0, 2.5, 2.8, 2.0, {
    bondStrengthMultiplier: 0.72,
  });
  // Central glowing brass keystone gate (reused archetype across bastion & keep)
  const y1 = b.seat('s12_ks_gate', 'keystone', 'brass', 0, y0, 0, 1.4, 2.8, 1.8, {
    isKeystone: true,
    bondStrengthMultiplier: 0.6,
  });

  // Bastion deck beams spanning flush x = -7.2 -> +7.2
  b.seat('s12_deck_l', 'beam', 'concrete', -4.8, y1, 0, 4.8, 0.8, 3.0);
  b.seat('s12_deck_c', 'beam', 'concrete', 0, y1, 0, 4.8, 0.8, 3.0);
  const y2 = b.seat('s12_deck_r', 'beam', 'concrete', 4.8, y1, 0, 4.8, 0.8, 3.0);

  // Flanking Twin Turrets at x = ±5.0 (near plinth edge so they topple cleanly into the waves)
  for (const side of ['w', 'e'] as const) {
    const tx = side === 'w' ? -5.0 : 5.0;
    const yt1 = b.seat(`s12_tur_${side}_c1`, 'cylinder', 'limestone', tx, y2, 0, 2.8, 3.0, 2.8);
    const yt2 = b.seat(`s12_tur_${side}_gal`, 'beam', 'timber', tx, yt1, 0, 3.2, 0.7, 3.2);
    const yt3 = b.seat(`s12_tur_${side}_c2`, 'cylinder', 'concrete', tx, yt2, 0, 2.4, 2.6, 2.4);
    b.seat(`s12_tur_${side}_lan`, 'lantern', 'brass', tx, yt3, 0, 2.2, 2.6, 2.2);
  }

  // Central Keep Tier 2: steel pillars + glass hall + 2nd brass keystone (same archetype!) + steel truss floor
  b.seat('s12_k2_pl', 'pillar', 'steel', -2.6, y2, 0, 0.9, 2.8, 0.9);
  b.seat('s12_k2_pr', 'pillar', 'steel', 2.6, y2, 0, 0.9, 2.8, 0.9);
  b.seat('s12_k2_gl', 'glassPane', 'glass', -1.42, y2, 0, 1.45, 2.8, 0.35);
  b.seat('s12_k2_gr', 'glassPane', 'glass', 1.42, y2, 0, 1.45, 2.8, 0.35);
  const y3 = b.seat('s12_ks_hall', 'keystone', 'brass', 0, y2, 0, 1.4, 2.8, 1.8, {
    isKeystone: true,
    bondStrengthMultiplier: 0.65,
  });

  const y4 = b.seat('s12_k2_truss', 'truss', 'steel', 0, y3, 0, 6.0, 0.8, 2.8);

  // Central Keep Tier 3: twin limestone arches + limestone beam roof
  b.seat('s12_k3_al', 'arch', 'limestone', -1.3, y4, 0, 2.5, 2.8, 2.0);
  const y5 = b.seat('s12_k3_ar', 'arch', 'limestone', 1.3, y4, 0, 2.5, 2.8, 2.0);
  const y6 = b.seat('s12_k3_roof', 'beam', 'limestone', 0, y5, 0, 5.6, 0.8, 2.6);

  // Central Keep Tier 4: steel truss spires + clerestory glass (same glassPane archetype!) + cap + grand apex lantern
  b.seat('s12_k4_tl', 'truss', 'steel', -1.2, y6, 0, 0.9, 2.8, 0.9);
  b.seat('s12_k4_tr', 'truss', 'steel', 1.2, y6, 0, 0.9, 2.8, 0.9);
  b.seat('s12_k4_g', 'glassPane', 'glass', 0, y6, 0, 1.45, 2.8, 0.35);
  const y7 = y6 + 2.8;

  const y8 = b.seat('s12_k4_cap', 'box', 'concrete', 0, y7, 0, 4.0, 0.8, 2.4);
  b.seat('s12_apex', 'lantern', 'brass', 0, y8, 0, 2.2, 2.6, 2.2);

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
