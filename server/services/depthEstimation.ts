import { roundTo } from './rng';

export const IRC_98_STANDARDS: Record<
  string,
  {
    min_cover_m: number;
    max_cover_m: number;
    recommended_cover_m: number;
    specification: string;
    default_depth_uncertainty_m: number;
  }
> = {
  water: {
    min_cover_m: 1.8,
    max_cover_m: 2.4,
    recommended_cover_m: 1.8,
    specification:
      'IRC:98-2011 Clause 5.3 & CPHEEO Manual. Minimum 1.8m cover below Finished Road Level to protect against heavy commercial axle loads (10.2 tonnes standard axle).',
    default_depth_uncertainty_m: 0.35,
  },
  drainage: {
    min_cover_m: 2.0,
    max_cover_m: 3.5,
    recommended_cover_m: 2.4,
    specification:
      'IRC:98-2011 Clause 5.4. Gravity sewer conduits placed deepest among services to maintain hydraulic self-cleansing velocity (min 0.6 m/s) with adequate cover beneath crossing ducts.',
    default_depth_uncertainty_m: 0.25,
  },
  electrical: {
    min_cover_m: 1.0,
    max_cover_m: 1.5,
    recommended_cover_m: 1.2,
    specification:
      'IRC:98-2011 Clause 5.1 & Central Electricity Authority (CEA) Regulations 2010. HV 11kV cables laid in sand bedding at minimum 1.0m to 1.2m depth with RCC warning slabs.',
    default_depth_uncertainty_m: 0.5,
  },
  gas: {
    min_cover_m: 1.0,
    max_cover_m: 1.4,
    recommended_cover_m: 1.0,
    specification:
      'IRC:98-2011 Clause 5.5 & PNGRB T4S Regulations. City gas distribution pipelines laid with minimum 1.0m cover in unpaved footpaths or 1.2m under carriageways with warning tape 300mm above.',
    default_depth_uncertainty_m: 0.4,
  },
};

export function estimateUtilityDepth(
  category: string,
  measuredDepthM?: number | null,
  asBuiltDepthM?: number | null,
  manholeInvertDepthM?: number | null
) {
  const cat = category.toLowerCase();
  const std = IRC_98_STANDARDS[cat] ?? IRC_98_STANDARDS.water;

  if (measuredDepthM !== null && measuredDepthM !== undefined && measuredDepthM > 0) {
    return {
      estimated_depth_m: roundTo(measuredDepthM, 2),
      depth_measurement_status: 'measured' as const,
      hierarchy_tier: 'Tier 1: Direct Physical / Geophysical Measurement',
      source_of_estimation: 'Calibrated On-Site Sensor (GPR B-Scan or Vacuum Pothole)',
      applicable_assumptions:
        'Zero extrapolation; localized physical confirmation within survey tolerance.',
      depth_uncertainty_m: measuredDepthM < 1.0 ? 0.08 : 0.12,
      verification_status: 'Field Verified',
      is_inferred: false,
    };
  }

  if (asBuiltDepthM !== null && asBuiltDepthM !== undefined && asBuiltDepthM > 0) {
    return {
      estimated_depth_m: roundTo(asBuiltDepthM, 2),
      depth_measurement_status: 'inferred' as const,
      hierarchy_tier: 'Tier 2: As-Built Engineering Drawings',
      source_of_estimation: 'Departmental As-Built CAD Profile with Finished Datum',
      applicable_assumptions:
        'Assumes negligible ground elevation changes since construction completion date.',
      depth_uncertainty_m: 0.25,
      verification_status: 'As-Built Archive',
      is_inferred: true,
    };
  }

  if (manholeInvertDepthM !== null && manholeInvertDepthM !== undefined && manholeInvertDepthM > 0) {
    return {
      estimated_depth_m: roundTo(manholeInvertDepthM, 2),
      depth_measurement_status: 'measured' as const,
      hierarchy_tier: 'Tier 3: Survey-Derived Manhole Invert Level',
      source_of_estimation: 'Physical Dip Measurement at Upstream/Downstream Manholes',
      applicable_assumptions:
        'Linear slope gradient maintained between inspected manhole chambers.',
      depth_uncertainty_m: 0.2,
      verification_status: 'Surface Correlated (QL-C)',
      is_inferred: false,
    };
  }

  const cap = cat.charAt(0).toUpperCase() + cat.slice(1);
  return {
    estimated_depth_m: std.recommended_cover_m,
    depth_measurement_status: 'inferred' as const,
    hierarchy_tier: 'Tier 4: Applicable Engineering Specification (IRC:98-2011 Prior)',
    source_of_estimation: `IRC:98-2011 Urban Utility Guidelines (${cap} Standard Cover)`,
    applicable_assumptions: `${std.specification} Note: Depth is purely inferential; subject to local utility crossing adjustments.`,
    depth_uncertainty_m: std.default_depth_uncertainty_m,
    verification_status: 'Unverified Inferred Prior',
    is_inferred: true,
  };
}
