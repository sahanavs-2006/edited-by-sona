import crypto from 'crypto';
import { Point3D, dbStore } from '../store';
import { ExcavationParams, evaluateExcavationConflict } from './conflictDetection';
import { riskEngine } from './riskEngine';
import { roundTo } from './rng';

export const ENGINEERING_DISCLAIMER =
  'DECISION SUPPORT DISCLAIMER: These engineering directives are generated from ' +
  'probabilistic geospatial fusion (ASCE 38-22) and AI risk inference. Final field ' +
  'excavation authorization requires on-site utility agency NOC, physical QL-A ' +
  'vacuum potholing where indicated, and certified site engineer sign-off.';

export interface SimulationRequest extends ExcavationParams {
  corridor_id: string;
  center_lat?: number;
  center_lon?: number;
  custom_utilities?: any[];
}

function normalizeCustomUtilities(customList: any[]) {
  return customList.slice(0, 60).map((u) => ({
    ...u,
    diameter_mm: u.diameter_mm ?? 200.0,
    horizontal_uncertainty_m: u.horizontal_uncertainty_m ?? 0.45,
    vertical_uncertainty_m: u.vertical_uncertainty_m ?? 0.25,
    confidence_score: u.confidence_score ?? 0.72,
    nominal_depth_m: u.nominal_depth_m ?? 1.5,
    source_department: u.source_department ?? 'Bengaluru GIS',
    nearest_road: u.nearest_road ?? 'Selected Route Alignment',
    depth_measurement_status: u.depth_measurement_status ?? 'inferred',
  }));
}

export function runSimulation(req: SimulationRequest, providedRows?: any[]) {
  const rows =
    providedRows ??
    (req.custom_utilities && req.custom_utilities.length > 0
      ? normalizeCustomUtilities(req.custom_utilities)
      : dbStore.utilities.filter((u) => u.corridor_id === req.corridor_id));

  const excavationDict: ExcavationParams = {
    center_x: req.center_x ?? 0.0,
    center_y: req.center_y ?? 0.0,
    length_m: req.length_m ?? 12.0,
    width_m: req.width_m ?? 3.5,
    depth_m: req.depth_m ?? 2.0,
    rotation_deg: req.rotation_deg ?? 0.0,
    trench_purpose: req.trench_purpose ?? 'Road Widening & White-Topping Trench',
  };

  if (!rows || rows.length === 0) {
    return {
      simulation_id: `sim-${crypto.randomBytes(4).toString('hex')}`,
      corridor_id: req.corridor_id,
      excavation_parameters: excavationDict,
      total_utilities_evaluated: 0,
      critical_conflicts_count: 0,
      overall_risk_score: 0.0,
      overall_risk_class: 'LOW',
      conflicts: [],
      engineering_recommendations: [],
    };
  }

  const conflictResults: any[] = [];
  let criticalCount = 0;
  let maxRiskScore = 0.0;

  for (const u of rows) {
    const res: any = evaluateExcavationConflict(excavationDict, u);
    const riskPred = riskEngine.predictRisk({
      utility_category: res.category,
      nominal_distance_m: res.nominal_distance_m,
      excavation_depth_m: excavationDict.depth_m,
      utility_depth_m: res.nominal_depth_m,
      horizontal_unc_m: Number(u.horizontal_uncertainty_m ?? 0.5),
      vertical_unc_m: Number(u.vertical_uncertainty_m ?? 0.3),
      confidence_score: Number(u.confidence_score ?? 0.7),
      diameter_mm: Number(u.diameter_mm || 200.0),
      nearby_utilities_count: rows.length,
    });

    res.ai_risk_assessment = riskPred;
    res.source_department = u.source_department || 'Municipal Agency';
    res.nearest_road = u.nearest_road || 'Corridor Alignment';
    res.depth_measurement_status = u.depth_measurement_status || 'inferred';
    res.confidence_score = Number(u.confidence_score ?? 0.7);
    res.horizontal_uncertainty_m = Number(u.horizontal_uncertainty_m ?? 0.5);
    res.vertical_uncertainty_m = Number(u.vertical_uncertainty_m ?? 0.3);

    if (riskPred.risk_score > maxRiskScore) maxRiskScore = riskPred.risk_score;
    if (res.severity_level === 'CRITICAL' || res.severity_level === 'HIGH') criticalCount++;
    conflictResults.push(res);
  }

  const sevRank = (s: string) =>
    s === 'CRITICAL' ? 0 : s === 'HIGH' ? 1 : s === 'MEDIUM' ? 2 : 3;

  conflictResults.sort(
    (a, b) =>
      sevRank(a.severity_level) - sevRank(b.severity_level) ||
      b.conflict_probability - a.conflict_probability
  );

  const overallRiskClass =
    criticalCount > 0 || maxRiskScore >= 60
      ? 'CRITICAL'
      : maxRiskScore >= 35
      ? 'MEDIUM'
      : 'LOW';

  const recommendations: Array<{
    code: string;
    title: string;
    priority: string;
    directive: string;
  }> = [];

  if (criticalCount > 0) {
    recommendations.push({
      code: 'REC-01',
      title: 'Mandatory Non-Destructive Vacuum Potholing (QL-A)',
      priority: 'IMMEDIATE',
      directive: `Direct collision or high-uncertainty strike predicted with ${criticalCount} utilities. Mechanized hydraulic excavators prohibited. Pothole to visually expose pipe datum before proceeding.`,
    });
  }
  if (excavationDict.depth_m >= 1.5) {
    recommendations.push({
      code: 'REC-02',
      title: 'Trench Depth Review & Stepping',
      priority: 'HIGH',
      directive: `Excavation depth (${excavationDict.depth_m}m) exceeds typical Bengaluru gas (1.0m) and 11kV electrical (1.2m) utility horizons. Consider stepping or reducing depth to 0.8m.`,
    });
  }
  recommendations.push({
    code: 'REC-03',
    title: 'Geophysical Line Tracing on Footpath Alignment',
    priority: 'MEDIUM',
    directive:
      'Perform multi-frequency 400/900 MHz GPR scan along the transverse corridor boundary to upgrade QL-D records to QL-B precision.',
  });

  return {
    simulation_id: `sim-${crypto.randomBytes(4).toString('hex')}`,
    corridor_id: req.corridor_id,
    excavation_parameters: excavationDict,
    total_utilities_evaluated: rows.length,
    critical_conflicts_count: criticalCount,
    overall_risk_score: roundTo(maxRiskScore, 1),
    overall_risk_class: overallRiskClass,
    conflicts: conflictResults,
    engineering_recommendations: recommendations,
  };
}

function categoryActions(category: string, depthM: number): string[] {
  const cat = category.toLowerCase();
  if (cat === 'gas') {
    return [
      'Verify non-conductive MDPE tracer wire continuity and perform 400/900 MHz GPR sweep.',
      'Notify GAIL Gas CGD emergency control room before any ground breaking.',
      'Prohibit mechanized excavation within 1.2 m buffer; use hand tools only.',
    ];
  }
  if (cat === 'electrical') {
    return [
      'Execute non-destructive air-vacuum potholing (ASCE QL-A) to expose 11kV cable duct.',
      'Coordinate BESCOM feeder isolation / LOTO permit prior to trenching.',
      'Install protective insulated warning slabs and dedicated electrical spotter.',
    ];
  }
  if (cat === 'water') {
    const actions = [
      'Verify BWSSB isolation valve locations upstream and downstream before trenching.',
      'Expose pipe crown manually within 0.6 m clearance threshold.',
    ];
    if (depthM >= 1.5) {
      actions.push(
        `Install engineered trench shoring and thrust-block bracing (excavation depth ${depthM.toFixed(1)} m >= 1.5 m).`
      );
    }
    return actions;
  }
  return [
    'Perform CCTV inspection and manhole invert dip verification to confirm crown elevation.',
    'Maintain minimum 0.8 m lateral clearance from reinforced concrete conduit.',
    'Monitor for H2S gas and groundwater seepage during trenching.',
  ];
}

function standardRef(category: string): string {
  const cat = category.toLowerCase();
  if (cat === 'gas') return 'PNGRB T4S / ASCE 38-22 / IRC:98-2011';
  if (cat === 'electrical') return 'CEA Safety Regs 2023 / ASCE 38-22';
  if (cat === 'water') return 'CPHEEO Manual / IRC:98-2011 / ASCE 38-22';
  return 'IRC:98-2011 / ASCE 38-22';
}

function fastMinDistance(
  excCx: number,
  excCy: number,
  excL: number,
  excW: number,
  excDepth: number,
  cosR: number,
  sinR: number,
  path: Point3D[]
): number {
  const xMin = -excL / 2.0;
  const xMax = excL / 2.0;
  const yMin = -excW / 2.0;
  const yMax = excW / 2.0;
  const zMin = -excDepth;
  const zMax = 0.0;
  let minD = Infinity;
  for (let i = 0; i < path.length - 1; i++) {
    const p1 = path[i];
    const p2 = path[i + 1];
    for (let s = 0; s <= 8; s++) {
      const t = s / 8.0;
      const ux = p1.x + t * (p2.x - p1.x);
      const uy = p1.y + t * (p2.y - p1.y);
      const uz = p1.z + t * (p2.z - p1.z);
      const dx = ux - excCx;
      const dy = uy - excCy;
      const lx = cosR * dx + sinR * dy;
      const ly = -sinR * dx + cosR * dy;
      const cx = Math.max(xMin, Math.min(xMax, lx));
      const cy = Math.max(yMin, Math.min(yMax, ly));
      const cz = Math.max(zMin, Math.min(zMax, uz));
      const d = Math.sqrt((lx - cx) ** 2 + (ly - cy) ** 2 + (uz - cz) ** 2);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

function optimiseTrench(req: SimulationRequest, rows: any[], currentRisk: number) {
  const rot = ((req.rotation_deg ?? 0) * Math.PI) / 180;
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);
  const depthDeltas = [0.0, 0.2, 0.4, 0.6];

  const candidates: Array<{
    proxyMax: number;
    dx: number;
    dy: number;
    dd: number;
    candCx: number;
    candCy: number;
    candDepth: number;
  }> = [];

  for (let dx = -4; dx <= 4; dx++) {
    for (let dy = -4; dy <= 4; dy++) {
      for (const dd of depthDeltas) {
        const candDepth = roundTo((req.depth_m ?? 2.0) - dd, 2);
        if (candDepth < 0.5) continue;
        if (dx === 0 && dy === 0 && dd === 0.0) continue;
        const candCx = (req.center_x ?? 0.0) + dx;
        const candCy = (req.center_y ?? 0.0) + dy;
        let proxyMax = 0.0;
        for (const u of rows) {
          const path: Point3D[] = u.path_3d || [];
          const d = fastMinDistance(
            candCx,
            candCy,
            req.length_m ?? 12.0,
            req.width_m ?? 3.5,
            candDepth,
            cosR,
            sinR,
            path
          );
          const prox = Math.max(0.0, 1.0 - d / 3.0);
          const dr =
            Math.min(1.5, candDepth / Math.max(0.2, Number(u.nominal_depth_m ?? 1.5))) / 1.5;
          const s = Number(u.hazard_weight ?? 0.65) * (0.65 * prox + 0.35 * dr) * 100.0;
          if (s > proxyMax) proxyMax = s;
        }
        candidates.push({ proxyMax, dx, dy, dd, candCx, candCy, candDepth });
      }
    }
  }

  candidates.sort((a, b) => a.proxyMax - b.proxyMax);

  let bestRisk = currentRisk;
  let bestShift: [number, number, number] = [0.0, 0.0, 0.0];

  for (const c of candidates.slice(0, 6)) {
    const sim = runSimulation(
      {
        ...req,
        center_x: c.candCx,
        center_y: c.candCy,
        depth_m: c.candDepth,
      },
      rows
    );
    if (sim.overall_risk_score < bestRisk) {
      bestRisk = sim.overall_risk_score;
      bestShift = [c.dx, c.dy, roundTo(-c.dd, 2)];
    }
  }

  let note: string;
  if (bestRisk < currentRisk) {
    const parts: string[] = [];
    if (bestShift[0] !== 0) {
      parts.push(
        `shift ${Math.abs(bestShift[0]).toFixed(1)} m ${bestShift[0] > 0 ? 'East (+X)' : 'West (-X)'}`
      );
    }
    if (bestShift[1] !== 0) {
      parts.push(
        `shift ${Math.abs(bestShift[1]).toFixed(1)} m ${bestShift[1] > 0 ? 'North (+Y)' : 'South (-Y)'}`
      );
    }
    if (bestShift[2] !== 0) {
      parts.push(`reduce depth by ${Math.abs(bestShift[2]).toFixed(1)} m`);
    }
    note = `Recommended boundary adjustment (${parts.join(', ')}) reduces peak overall risk from ${currentRisk.toFixed(1)} to ${bestRisk.toFixed(1)}.`;
  } else {
    bestRisk = currentRisk;
    bestShift = [0.0, 0.0, 0.0];
    note =
      'Current trench alignment is already optimal within ±4 m lateral shift and 0.6 m depth stepping.';
  }

  return {
    current_risk: roundTo(currentRisk, 1),
    best_risk: roundTo(bestRisk, 1),
    shift_x_m: bestShift[0],
    shift_y_m: bestShift[1],
    depth_change_m: bestShift[2],
    note,
  };
}

export function buildDecisionSupport(req: SimulationRequest) {
  const rows =
    req.custom_utilities && req.custom_utilities.length > 0
      ? normalizeCustomUtilities(req.custom_utilities)
      : dbStore.utilities.filter((u) => u.corridor_id === req.corridor_id);

  if (rows.length === 0) {
    return {
      corridor_id: req.corridor_id,
      excavation_parameters: {
        center_x: req.center_x ?? 0,
        center_y: req.center_y ?? 0,
        length_m: req.length_m ?? 12,
        width_m: req.width_m ?? 3.5,
        depth_m: req.depth_m ?? 2.0,
        rotation_deg: req.rotation_deg ?? 0,
        trench_purpose: req.trench_purpose ?? 'Road Widening & White-Topping Trench',
      },
      directives: [],
      optimisation: {
        current_risk: 0.0,
        best_risk: 0.0,
        shift_x_m: 0.0,
        shift_y_m: 0.0,
        depth_change_m: 0.0,
        note: 'No utilities present in this corridor to optimise against.',
      },
      summary: {
        overall_risk_class: 'LOW',
        overall_risk_score: 0.0,
        critical_count: 0,
        utilities_evaluated: 0,
        model_version: 'RandomForest-v2.4-Calibrated',
        generated_at: new Date().toISOString(),
        message: `No utility records found for corridor '${req.corridor_id}'.`,
      },
      disclaimer: ENGINEERING_DISCLAIMER,
      conflicts: [],
    };
  }

  const sim = runSimulation(req, rows);
  const priorityMap: Record<string, 'IMMEDIATE' | 'HIGH' | 'MEDIUM'> = {
    CRITICAL: 'IMMEDIATE',
    HIGH: 'HIGH',
    MEDIUM: 'MEDIUM',
  };

  const actionable = sim.conflicts
    .filter((c: any) => ['CRITICAL', 'HIGH', 'MEDIUM'].includes(c.severity_level))
    .slice(0, 8);

  const directives = actionable.map((c: any, idx: number) => {
    const sev = c.severity_level;
    const prio = priorityMap[sev] ?? 'MEDIUM';
    const pt = c.closest_utility_point || { x: 0.0, y: 0.0, z: -c.nominal_depth_m };
    const chainage = roundTo(Number(pt.x ?? 0), 1);
    const road = c.nearest_road || 'Corridor Alignment';
    const confPct = roundTo(Number(c.confidence_score ?? 0.7) * 100.0, 1);
    const probPct = roundTo(Number(c.conflict_probability ?? 0.0) * 100.0, 1);
    const sigH = Number(c.horizontal_uncertainty_m ?? 0.5);
    const sigZ = Number(c.vertical_uncertainty_m ?? 0.3);
    const depthM = Number(c.nominal_depth_m ?? 1.5);
    const dStatus = c.depth_measurement_status || 'inferred';
    const signStr = chainage >= 0 ? `+${chainage.toFixed(1)}` : chainage.toFixed(1);

    return {
      id: `dir-${c.utility_id}-${idx + 1}`,
      code: `DIR-${String(idx + 1).padStart(2, '0')}`,
      priority: prio,
      severity: sev,
      title: `${c.conflict_classification}: ${c.utility_code} (${String(c.category).toUpperCase()})`,
      target_utility: `${c.utility_code} — ${c.category_name} (${c.source_department || 'Agency'})`,
      location: `${road} (Chainage ${signStr} m)`,
      description: `${c.category_name} (${c.utility_code}) at ${depthM.toFixed(2)} m depth (${dStatus}) lies ${Number(c.nominal_distance_m).toFixed(2)} m from the planned trench with ${probPct.toFixed(1)}% Monte Carlo conflict probability (confidence ${confPct.toFixed(1)}%, σ_h=±${sigH.toFixed(2)} m, σ_z=±${sigZ.toFixed(2)} m).`,
      standard_ref: standardRef(c.category),
      actions: categoryActions(c.category, req.depth_m ?? 2.0),
      conflict_probability: c.conflict_probability,
      risk_score: c.ai_risk_assessment?.risk_score ?? 0,
    };
  });

  const optimisation = optimiseTrench(req, rows, sim.overall_risk_score);

  return {
    corridor_id: req.corridor_id,
    excavation_parameters: sim.excavation_parameters,
    directives,
    optimisation,
    summary: {
      overall_risk_class: sim.overall_risk_class,
      overall_risk_score: sim.overall_risk_score,
      critical_count: sim.critical_conflicts_count,
      utilities_evaluated: sim.total_utilities_evaluated,
      model_version: 'RandomForest-v2.4-Calibrated',
      generated_at: new Date().toISOString(),
    },
    disclaimer: ENGINEERING_DISCLAIMER,
    conflicts: sim.conflicts,
  };
}
