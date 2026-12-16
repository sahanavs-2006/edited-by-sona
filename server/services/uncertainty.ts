import { Point3D, StoredUtilityRecord } from '../store';
import { SeededRNG, quantile, roundTo } from './rng';

export const ASCE_QL_SPECS: Record<
  string,
  {
    description: string;
    max_horizontal_uncertainty_m: number;
    max_vertical_uncertainty_m: number;
    base_reliability: number;
    verification_class: string;
  }
> = {
  'QL-A': {
    description:
      'Precise horizontal and vertical location determined by non-destructive actual exposure (e.g., vacuum excavation potholing).',
    max_horizontal_uncertainty_m: 0.08,
    max_vertical_uncertainty_m: 0.05,
    base_reliability: 0.98,
    verification_class: 'Field Validated',
  },
  'QL-B': {
    description:
      'Two-dimensional horizontal mapping and depth estimation using surface geophysical methods (e.g., GPR, electromagnetic locators).',
    max_horizontal_uncertainty_m: 0.25,
    max_vertical_uncertainty_m: 0.18,
    base_reliability: 0.88,
    verification_class: 'Geophysically Traced',
  },
  'QL-C': {
    description:
      'Correlation of surface-visible utility features (manholes, valve boxes, hydrants) with municipal utility records.',
    max_horizontal_uncertainty_m: 0.65,
    max_vertical_uncertainty_m: 0.4,
    base_reliability: 0.75,
    verification_class: 'Surface Correlated',
  },
  'QL-D': {
    description:
      'Information derived purely from existing records, historical drawings, schematic route maps, or verbal recollections.',
    max_horizontal_uncertainty_m: 1.5,
    max_vertical_uncertainty_m: 0.8,
    base_reliability: 0.55,
    verification_class: 'Unverified Records',
  },
};

export const CONFIDENCE_WEIGHTS = {
  source_reliability: 0.25,
  attribute_completeness: 0.15,
  age_decay: 0.15,
  horizontal_precision: 0.25,
  vertical_precision: 0.2,
};

export const CONFIDENCE_THRESHOLDS = {
  High: 0.8,
  Medium: 0.6,
  Low: 0.0,
};

export function calculateConfidenceScore(params: {
  asce_ql: string;
  source_reliability: number;
  depth_status: string;
  has_diameter: boolean;
  has_material: boolean;
  installation_year: number;
  horizontal_unc_m: number;
  vertical_unc_m: number;
  current_year?: number;
}) {
  const currentYear = params.current_year ?? 2026;
  const completenessElements = [
    params.depth_status === 'measured' ? 1.0 : 0.5,
    params.has_diameter ? 1.0 : 0.0,
    params.has_material ? 1.0 : 0.0,
    params.installation_year > 1900 ? 1.0 : 0.0,
  ];
  const completenessScore =
    completenessElements.reduce((a, b) => a + b, 0) / completenessElements.length;

  const ageYears = Math.max(0, currentYear - params.installation_year);
  const ageDecay = Math.exp(-0.015 * Math.min(ageYears, 60));

  const horizPrecision = Math.max(0.0, Math.min(1.0, 1.0 - params.horizontal_unc_m / 2.0));
  const vertPrecision = Math.max(0.0, Math.min(1.0, 1.0 - params.vertical_unc_m / 1.0));

  const wSource = CONFIDENCE_WEIGHTS.source_reliability;
  const wComp = CONFIDENCE_WEIGHTS.attribute_completeness;
  const wAge = CONFIDENCE_WEIGHTS.age_decay;
  const wHoriz = CONFIDENCE_WEIGHTS.horizontal_precision;
  const wVert = CONFIDENCE_WEIGHTS.vertical_precision;

  const cSource = wSource * params.source_reliability;
  const cComp = wComp * completenessScore;
  const cAge = wAge * ageDecay;
  const cHoriz = wHoriz * horizPrecision;
  const cVert = wVert * vertPrecision;

  const rawScore = cSource + cComp + cAge + cHoriz + cVert;
  const finalScore = roundTo(Math.max(0.05, Math.min(0.99, rawScore)), 3);

  const confClass: 'High' | 'Medium' | 'Low' =
    finalScore >= CONFIDENCE_THRESHOLDS.High
      ? 'High'
      : finalScore >= CONFIDENCE_THRESHOLDS.Medium
      ? 'Medium'
      : 'Low';

  const terms = [
    {
      name: 'Source Agency Reliability',
      symbol: 'R_s',
      raw_value: roundTo(params.source_reliability, 4),
      weight: wSource,
      contribution: roundTo(cSource, 4),
    },
    {
      name: 'Attribute Completeness',
      symbol: 'C_attr',
      raw_value: roundTo(completenessScore, 4),
      weight: wComp,
      contribution: roundTo(cComp, 4),
    },
    {
      name: 'Temporal Age Decay',
      symbol: 'A(Δt)',
      raw_value: roundTo(ageDecay, 4),
      weight: wAge,
      contribution: roundTo(cAge, 4),
    },
    {
      name: 'Horizontal Precision',
      symbol: '1 - σ_h/2.0',
      raw_value: roundTo(horizPrecision, 4),
      weight: wHoriz,
      contribution: roundTo(cHoriz, 4),
    },
    {
      name: 'Vertical Precision',
      symbol: '1 - σ_z/1.0',
      raw_value: roundTo(vertPrecision, 4),
      weight: wVert,
      contribution: roundTo(cVert, 4),
    },
  ];

  return {
    confidence_score: finalScore,
    raw_score: roundTo(rawScore, 4),
    confidence_percentage: roundTo(finalScore * 100, 1),
    confidence_class: confClass,
    terms,
    breakdown: {
      source_reliability_contribution: roundTo(cSource, 3),
      completeness_score: roundTo(completenessScore, 3),
      age_decay_factor: roundTo(ageDecay, 3),
      horizontal_precision_factor: roundTo(horizPrecision, 3),
      vertical_precision_factor: roundTo(vertPrecision, 3),
    },
    asce_quality_level: params.asce_ql,
    asce_description: ASCE_QL_SPECS[params.asce_ql]?.description ?? 'Standard specification',
  };
}

export function explainConfidence(
  utilityRow: Partial<StoredUtilityRecord>,
  datasetReliability?: number | null
) {
  const ql = utilityRow.asce_quality_level || 'QL-D';
  const fallbackRel = (ASCE_QL_SPECS[ql] ?? ASCE_QL_SPECS['QL-D']).base_reliability;
  const sourceRel =
    datasetReliability !== null && datasetReliability !== undefined
      ? Number(datasetReliability)
      : fallbackRel;

  const depthStatus = utilityRow.depth_measurement_status || 'inferred';
  const hasDiameter = Boolean(utilityRow.diameter_mm && Number(utilityRow.diameter_mm) > 0);
  const hasMaterial = Boolean(utilityRow.material);
  const installYear = Number(utilityRow.installation_year || 2000);
  const horizUnc = Number(utilityRow.horizontal_uncertainty_m || 0.5);
  const vertUnc = Number(utilityRow.vertical_uncertainty_m || 0.3);

  const calc = calculateConfidenceScore({
    asce_ql: ql,
    source_reliability: sourceRel,
    depth_status: depthStatus,
    has_diameter: hasDiameter,
    has_material: hasMaterial,
    installation_year: installYear,
    horizontal_unc_m: horizUnc,
    vertical_unc_m: vertUnc,
  });

  const storedScore = Number(utilityRow.confidence_score ?? calc.confidence_score);
  const computedScore = calc.confidence_score;

  return {
    utility_id: utilityRow.id,
    utility_code: utilityRow.utility_code,
    asce_quality_level: ql,
    asce_description: calc.asce_description,
    source_reliability_used: roundTo(sourceRel, 4),
    terms: calc.terms,
    raw_sum: calc.raw_score,
    computed_score: computedScore,
    stored_score: roundTo(storedScore, 3),
    delta: roundTo(computedScore - storedScore, 4),
    confidence_class: calc.confidence_class,
  };
}

export function generate3DUncertaintyEnvelope(
  pathPoints: Point3D[],
  horizontalUncM: number,
  verticalUncM: number
) {
  const k = 1.96;
  const envelopes = pathPoints.map((pt) => {
    const { x, y, z } = pt;
    return {
      center: { x, y, z },
      semi_axes: {
        dx: roundTo(k * horizontalUncM, 3),
        dy: roundTo(k * horizontalUncM, 3),
        dz: roundTo(k * verticalUncM, 3),
      },
      bounds: {
        x_min: roundTo(x - k * horizontalUncM, 3),
        x_max: roundTo(x + k * horizontalUncM, 3),
        y_min: roundTo(y - k * horizontalUncM, 3),
        y_max: roundTo(y + k * horizontalUncM, 3),
        z_min: roundTo(z - k * verticalUncM, 3),
        z_max: roundTo(z + k * verticalUncM, 3),
      },
    };
  });

  return {
    k_factor: k,
    confidence_interval: '95%',
    points_count: pathPoints.length,
    envelopes,
  };
}

export function monteCarloStrikeProbability(params: {
  nominal_distance_m: number;
  pipe_radius_m: number;
  clearance_threshold_m: number;
  horizontal_unc_m: number;
  vertical_unc_m: number;
  iterations?: number;
  seed?: number;
}) {
  const iterations = params.iterations ?? 1000;
  const seed = params.seed ?? 42;
  const rng = new SeededRNG(seed);

  const perturbed = new Array<number>(iterations);
  const strikeThresh = params.pipe_radius_m;
  const clearanceThresh = params.pipe_radius_m + params.clearance_threshold_m;

  let directStrikes = 0;
  let clearanceViolations = 0;
  let maxVal = 0;
  let minVal = Infinity;

  for (let i = 0; i < iterations; i++) {
    const dx = rng.normal(0.0, params.horizontal_unc_m);
    const dy = rng.normal(0.0, params.horizontal_unc_m);
    const dz = rng.normal(0.0, params.vertical_unc_m);
    const radialOffset = Math.sqrt(dx * dx + dy * dy);
    const d = Math.max(0.0, params.nominal_distance_m - radialOffset - Math.abs(dz));
    perturbed[i] = d;
    if (d <= strikeThresh) directStrikes++;
    if (d <= clearanceThresh) clearanceViolations++;
    if (d > maxVal) maxVal = d;
    if (d < minVal) minVal = d;
  }

  const pStrike = directStrikes / iterations;
  const pClearance = clearanceViolations / iterations;

  const sorted = perturbed.slice().sort((a, b) => a - b);
  const maxDist = Math.max(maxVal, 0.5);
  const bins = 10;
  const counts = new Array<number>(bins).fill(0);
  const step = maxDist / bins;

  for (let i = 0; i < iterations; i++) {
    let idx = Math.floor(perturbed[i] / step);
    if (idx >= bins) idx = bins - 1;
    if (idx < 0) idx = 0;
    counts[idx]++;
  }

  const histogram = counts.map((count, i) => {
    const start = i * step;
    const end = (i + 1) * step;
    return {
      bin_start: roundTo(start, 2),
      bin_end: roundTo(end, 2),
      bin_label: `${start.toFixed(2)}–${end.toFixed(2)}m`,
      count,
    };
  });

  return {
    iterations,
    seed,
    direct_strike_probability: roundTo(pStrike, 4),
    clearance_violation_probability: roundTo(pClearance, 4),
    combined_conflict_probability: roundTo(pClearance, 4),
    min_simulated_distance_m: roundTo(minVal === Infinity ? 0 : minVal, 3),
    median_simulated_distance_m: roundTo(quantile(sorted, 0.5), 3),
    p95_worst_case_distance_m: roundTo(quantile(sorted, 0.05), 3),
    distance_histogram: histogram,
  };
}
