import { Point3D } from '../store';
import { roundTo } from './rng';
import { monteCarloStrikeProbability } from './uncertainty';

export const SAFETY_CLEARANCE_THRESHOLDS: Record<
  string,
  { clearance_m: number; hazard_weight: number; critical_alert: string }
> = {
  gas: {
    clearance_m: 1.2,
    hazard_weight: 0.98,
    critical_alert:
      'Pneumatic/Mechanical excavator rupture risks catastrophic deflagration / pipeline rupture.',
  },
  electrical: {
    clearance_m: 1.0,
    hazard_weight: 0.95,
    critical_alert:
      'Direct tooth contact with 11kV cable induces lethal electric arc flash & grid blackouts.',
  },
  water: {
    clearance_m: 0.6,
    hazard_weight: 0.65,
    critical_alert:
      'High pressure potable main fracture causes localized street flooding, cavitation & road subsidence.',
  },
  drainage: {
    clearance_m: 0.8,
    hazard_weight: 0.55,
    critical_alert:
      'Sewer conduit breach releases hazardous bio-solids, toxic H2S fumes, and sanitary contamination.',
  },
};

export interface ExcavationParams {
  center_x: number;
  center_y: number;
  length_m: number;
  width_m: number;
  depth_m: number;
  rotation_deg: number;
  trench_purpose?: string;
}

export function evaluateExcavationConflict(excavation: ExcavationParams, utility: any) {
  const cat = String(utility.category || 'water').toLowerCase();
  const meta = SAFETY_CLEARANCE_THRESHOLDS[cat] ?? SAFETY_CLEARANCE_THRESHOLDS.water;
  const clearanceM = meta.clearance_m;
  const hazardWeight = meta.hazard_weight;

  const pipeRadiusM = Number(utility.diameter_mm ?? 200.0) / 1000.0 / 2.0;
  const horizUnc = Number(utility.horizontal_uncertainty_m ?? 0.5);
  const vertUnc = Number(utility.vertical_uncertainty_m ?? 0.3);
  const confScore = Number(utility.confidence_score ?? 0.7);
  const asceQl = String(utility.asce_quality_level ?? 'QL-D');

  const excCx = Number(excavation.center_x ?? 0.0);
  const excCy = Number(excavation.center_y ?? 0.0);
  const excL = Number(excavation.length_m ?? 10.0);
  const excW = Number(excavation.width_m ?? 3.0);
  const excDepth = Number(excavation.depth_m ?? 2.0);
  const rotation = (Number(excavation.rotation_deg ?? 0.0) * Math.PI) / 180;
  const cosR = Math.cos(rotation);
  const sinR = Math.sin(rotation);

  let path: Point3D[] = utility.path_3d || [];
  if ((!path || path.length === 0) && utility.path_3d_json) {
    try {
      path = JSON.parse(utility.path_3d_json);
    } catch {
      path = [];
    }
  }

  let minDistance = Infinity;
  let closestUtilPt: Point3D = { x: 0, y: 0, z: -Number(utility.nominal_depth_m ?? 1.5) };
  let closestExcPt: Point3D = { x: excCx, y: excCy, z: -excDepth };

  const xMin = -excL / 2.0;
  const xMax = excL / 2.0;
  const yMin = -excW / 2.0;
  const yMax = excW / 2.0;
  const zMin = -excDepth;
  const zMax = 0.0;

  for (let i = 0; i < path.length - 1; i++) {
    const p1 = path[i];
    const p2 = path[i + 1];
    const samples = 15;
    for (let s = 0; s <= samples; s++) {
      const t = s / samples;
      const ux = p1.x + t * (p2.x - p1.x);
      const uy = p1.y + t * (p2.y - p1.y);
      const uz = p1.z + t * (p2.z - p1.z);

      const dx = ux - excCx;
      const dy = uy - excCy;
      const localX = cosR * dx + sinR * dy;
      const localY = -sinR * dx + cosR * dy;

      const cx = Math.max(xMin, Math.min(xMax, localX));
      const cy = Math.max(yMin, Math.min(yMax, localY));
      const cz = Math.max(zMin, Math.min(zMax, uz));

      const dist = Math.sqrt(
        (localX - cx) ** 2 + (localY - cy) ** 2 + (uz - cz) ** 2
      );
      if (dist < minDistance) {
        minDistance = dist;
        closestUtilPt = { x: roundTo(ux, 2), y: roundTo(uy, 2), z: roundTo(uz, 2) };
        closestExcPt = {
          x: roundTo(excCx + cosR * cx - sinR * cy, 2),
          y: roundTo(excCy + sinR * cx + cosR * cy, 2),
          z: roundTo(cz, 2),
        };
      }
    }
  }

  if (!Number.isFinite(minDistance)) {
    minDistance = 5.0;
  }

  const nominalDist = roundTo(minDistance, 3);
  const nominalIntersection = nominalDist <= pipeRadiusM;
  const clearanceViolation = nominalDist <= pipeRadiusM + clearanceM;

  const uncertaintyMargin = roundTo(
    1.96 * Math.sqrt(horizUnc ** 2 + vertUnc ** 2),
    3
  );
  const worstCaseDistance = Math.max(
    0.0,
    roundTo(nominalDist - uncertaintyMargin - pipeRadiusM, 3)
  );

  const mcResults = monteCarloStrikeProbability({
    nominal_distance_m: nominalDist,
    pipe_radius_m: pipeRadiusM,
    clearance_threshold_m: clearanceM,
    horizontal_unc_m: horizUnc,
    vertical_unc_m: vertUnc,
    iterations: 1000,
    seed: 42,
  });

  const conflictProb = mcResults.combined_conflict_probability;
  const utilCode = String(utility.utility_code ?? 'U-UNKNOWN');

  let classification:
    | 'Direct Collision'
    | 'Potential Conflict Considering Uncertainty'
    | 'Caution Distance Violation'
    | 'No Conflict';
  let severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'SAFE';
  let justification: string;
  let action: string;

  if (nominalIntersection) {
    classification = 'Direct Collision';
    severity = 'CRITICAL';
    justification = `Planned trench directly bisects ${utilCode} nominal geometry at depth ${(-closestUtilPt.z).toFixed(2)}m.`;
    action =
      'STOP EXCAVATION. Redesign trench alignment or lower/reroute utility line before machinery mobilization.';
  } else if (worstCaseDistance === 0.0 || conflictProb >= 0.3) {
    classification = 'Potential Conflict Considering Uncertainty';
    severity = hazardWeight >= 0.9 ? 'CRITICAL' : 'HIGH';
    justification = `Nominal clearance is ${nominalDist}m, but 95% positional uncertainty (${uncertaintyMargin}m) creates ${roundTo(
      conflictProb * 100,
      1
    )}% probability of strike.`;
    action =
      'Mandatory Non-Destructive Vacuum Potholing (QL-A verification) required along corridor before any mechanical backhoe excavation.';
  } else if (clearanceViolation) {
    classification = 'Caution Distance Violation';
    severity = hazardWeight >= 0.9 ? 'HIGH' : 'MEDIUM';
    justification = `Utility is within mandatory ${clearanceM}m safety buffer (${meta.critical_alert}).`;
    action = `Maintain manual hand-digging protocols within ${clearanceM}m of boundary. Assign dedicated spotter.`;
  } else {
    classification = 'No Conflict';
    severity = 'SAFE';
    justification = `Utility path is ${nominalDist}m away, safely outside clearance threshold (${clearanceM}m) even under 95% uncertainty envelope.`;
    action = 'Standard careful excavation allowed per approved work method statement.';
  }

  return {
    utility_id: utility.id,
    utility_code: utilCode,
    category: cat,
    category_name: utility.category_name || cat.charAt(0).toUpperCase() + cat.slice(1),
    nominal_depth_m: Number(utility.nominal_depth_m ?? 1.5),
    nominal_distance_m: nominalDist,
    nominal_intersection: nominalIntersection,
    clearance_violation: clearanceViolation,
    worst_case_distance_m: worstCaseDistance,
    uncertainty_margin_m: uncertaintyMargin,
    conflict_probability: conflictProb,
    conflict_classification: classification,
    severity_level: severity,
    hazard_weight: hazardWeight,
    closest_utility_point: closestUtilPt,
    closest_excavation_point: closestExcPt,
    asce_quality_level: asceQl,
    confidence_score: confScore,
    justification,
    recommended_action: action,
    monte_carlo_details: mcResults,
  };
}
