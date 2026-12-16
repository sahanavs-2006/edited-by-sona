import { Point3D, dbStore } from '../store';
import { SAFETY_CLEARANCE_THRESHOLDS } from './conflictDetection';
import {
  CATEGORY_HAZARD_WEIGHTS,
  RiskPredictionEngine,
  computeRuleBasedScore,
  riskEngine,
} from './riskEngine';
import { SeededRNG, chi2Ppf, mean, roundTo } from './rng';
import { monteCarloStrikeProbability } from './uncertainty';

const expCache = new Map<string, any>();

function nowIso(): string {
  return new Date().toISOString();
}

function runExp1(seed = 101) {
  const rng = new SeededRNG(seed);
  const nPoints = 50;

  const trueX: number[] = [];
  const trueY: number[] = [];
  const trueZ: number[] = [];

  for (let i = 0; i < nPoints; i++) {
    const x = -30 + (60 * i) / (nPoints - 1);
    trueX.push(x);
    trueY.push(2.0 + 0.05 * x);
    trueZ.push(-1.8 - 0.002 * x);
  }

  const cadX = trueX.map((v) => v + rng.normal(0.4, 0.75));
  const cadY = trueY.map((v) => v + rng.normal(0.5, 0.85));
  const cadZ = trueZ.map((v) => v + rng.normal(-0.1, 0.45));

  const histX = trueX.map((v) => v + rng.normal(-0.2, 0.5));
  const histY = trueY.map((v) => v + rng.normal(-0.3, 0.55));
  const histZ = trueZ.map((v) => v + rng.normal(0.05, 0.35));

  const gprX = trueX.map((v) => v + rng.normal(0.02, 0.18));
  const gprY = trueY.map((v) => v + rng.normal(0.03, 0.2));
  const gprZ = trueZ.map((v) => v + rng.normal(-0.01, 0.12));

  const wCad = 1.0 / 0.8 ** 2;
  const wHist = 1.0 / 0.52 ** 2;
  const wGpr = 1.0 / 0.19 ** 2;
  const wSum = wCad + wHist + wGpr;

  const fusedX = trueX.map((_, i) => (wCad * cadX[i] + wHist * histX[i] + wGpr * gprX[i]) / wSum);
  const fusedY = trueY.map((_, i) => (wCad * cadY[i] + wHist * histY[i] + wGpr * gprY[i]) / wSum);
  const fusedZ = trueZ.map((_, i) => (wCad * cadZ[i] + wHist * histZ[i] + wGpr * gprZ[i]) / wSum);

  const computeRmse = (px: number[], py: number[], pz: number[]) => {
    const errs = px.map((_, i) =>
      Math.sqrt((px[i] - trueX[i]) ** 2 + (py[i] - trueY[i]) ** 2 + (pz[i] - trueZ[i]) ** 2)
    );
    return roundTo(mean(errs), 4);
  };

  const rmseCad = computeRmse(cadX, cadY, cadZ);
  const rmseHist = computeRmse(histX, histY, histZ);
  const rmseGpr = computeRmse(gprX, gprY, gprZ);
  const rmseFused = computeRmse(fusedX, fusedY, fusedZ);

  const improvementPct = roundTo(((rmseCad - rmseFused) / rmseCad) * 100, 2);

  return {
    experiment_id: 1,
    name: 'Multi-Source Geospatial Fusion vs Single-Source Baseline',
    description:
      'Quantifies spatial error reduction achieved by precision-weighted Bayesian fusion over isolated government utility archives.',
    seed,
    n: nPoints,
    generated_at: nowIso(),
    sample_points: nPoints,
    rmse_results_meters: {
      'Municipal CAD (QL-D)': rmseCad,
      'Historical Survey (QL-C)': rmseHist,
      'Surface Geophysics GPR (QL-B)': rmseGpr,
      'Proposed Multi-Source Fused Twin': rmseFused,
    },
    sources: [
      { label: 'Municipal CAD', quality_level: 'QL-D', rmse_m: rmseCad },
      { label: 'Historical Survey', quality_level: 'QL-C', rmse_m: rmseHist },
      { label: 'Surface Geophysics GPR', quality_level: 'QL-B', rmse_m: rmseGpr },
      { label: 'Proposed Multi-Source Fused Twin', quality_level: 'Fused (QL-B+)', rmse_m: rmseFused },
    ],
    variance_reduction_percent: improvementPct,
    conclusion: `Multi-source Bayesian fusion reduced 3D positional RMSE from ${rmseCad} m (standalone CAD) to ${rmseFused} m, yielding a ${improvementPct}% accuracy improvement.`,
  };
}

function runExp2(seed = 202) {
  const rng = new SeededRNG(seed);
  const nTrials = 1000;
  const sigmaH = 0.45;
  const sigmaZ = 0.28;

  const rSqH: number[] = [];
  const zSq: number[] = [];
  const dSq3d: number[] = [];

  for (let i = 0; i < nTrials; i++) {
    const ex = rng.normal(0.0, sigmaH);
    const ey = rng.normal(0.0, sigmaH);
    const ez = rng.normal(0.0, sigmaZ);
    const rh = (ex / sigmaH) ** 2 + (ey / sigmaH) ** 2;
    const zs = (ez / sigmaZ) ** 2;
    rSqH.push(rh);
    zSq.push(zs);
    dSq3d.push(rh + zs);
  }

  const c2d95 = chi2Ppf(0.95, 2);
  const c1d95 = chi2Ppf(0.95, 1);
  const c3d95 = chi2Ppf(0.95, 3);

  const coverageH = roundTo((rSqH.filter((v) => v <= c2d95).length / nTrials) * 100, 2);
  const coverageZ = roundTo((zSq.filter((v) => v <= c1d95).length / nTrials) * 100, 2);
  const coverageJoint = roundTo((dSq3d.filter((v) => v <= c3d95).length / nTrials) * 100, 2);

  const calStatus =
    Math.abs(coverageJoint - 95.0) <= 1.5
      ? `Well-Calibrated (${coverageJoint.toFixed(2)}% within 95.0±1.5%)`
      : coverageJoint > 96.5
      ? `Over-Conservative (${coverageJoint.toFixed(2)}% > 96.5%)`
      : `Under-Confident (${coverageJoint.toFixed(2)}% < 93.5%)`;

  const calibrationCurve = [50, 68, 80, 90, 95, 99].map((nomPct) => {
    const p = nomPct / 100.0;
    const c2 = chi2Ppf(p, 2);
    const c1 = chi2Ppf(p, 1);
    const c3 = chi2Ppf(p, 3);
    return {
      nominal_pct: nomPct,
      empirical_horiz_pct: roundTo((rSqH.filter((v) => v <= c2).length / nTrials) * 100, 2),
      empirical_vert_pct: roundTo((zSq.filter((v) => v <= c1).length / nTrials) * 100, 2),
      empirical_joint_pct: roundTo((dSq3d.filter((v) => v <= c3).length / nTrials) * 100, 2),
    };
  });

  return {
    experiment_id: 2,
    name: 'Positional Uncertainty Estimation & Ellipsoid Calibration',
    description:
      'Tests theoretical Gaussian confidence bounds (Rayleigh 2D, 1D normal, and 3D Mahalanobis χ²₃) against 1,000 empirical deviations.',
    seed,
    n: nTrials,
    generated_at: nowIso(),
    sample_size: nTrials,
    target_confidence_level: 95.0,
    empirical_coverage_percentages: {
      horizontal_coverage: coverageH,
      vertical_coverage: coverageZ,
      joint_3d_envelope_coverage: coverageJoint,
    },
    calibration_curve: calibrationCurve,
    calibration_status: calStatus,
    conclusion: `Empirical coverage reached ${coverageH}% horizontal (2.448σ), ${coverageZ}% vertical (1.96σ), and ${coverageJoint}% joint 3D Mahalanobis envelope (χ²₃=7.815), status: ${calStatus}.`,
  };
}

function detectorMetrics(yTrue: number[], yPred: number[]) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (let i = 0; i < yTrue.length; i++) {
    if (yTrue[i] === 1 && yPred[i] === 1) tp++;
    else if (yTrue[i] === 0 && yPred[i] === 1) fp++;
    else if (yTrue[i] === 1 && yPred[i] === 0) fn++;
    else tn++;
  }
  return {
    tp,
    fp,
    fn,
    tn,
    recall: roundTo((tp / Math.max(1, tp + fn)) * 100.0, 1),
    precision: roundTo((tp / Math.max(1, tp + fp)) * 100.0, 1),
    fnr: roundTo((fn / Math.max(1, tp + fn)) * 100.0, 1),
    detected: tp + fp,
  };
}

function runExp3(seed = 303) {
  const rng = new SeededRNG(seed);
  const nScenarios = 500;
  const radii = [0.075, 0.15, 0.225, 0.3];
  const clearances = [0.6, 0.8, 1.0, 1.2];

  const yTrue: number[] = [];
  const predNomInt: number[] = [];
  const predNomBuf: number[] = [];
  const predUnc: number[] = [];

  for (let i = 0; i < nScenarios; i++) {
    const dNom = rng.uniform(0.0, 4.0);
    const rad = rng.choice(radii);
    const clr = rng.choice(clearances);
    const sh = rng.uniform(0.1, 1.2);
    const sz = rng.uniform(0.05, 0.7);

    const dx = rng.normal(0.0, sh);
    const dy = rng.normal(0.0, sh);
    const dz = rng.normal(0.0, sz);
    const trueDist = Math.max(0.0, dNom - Math.sqrt(dx * dx + dy * dy) - Math.abs(dz));

    yTrue.push(trueDist <= rad + clr ? 1 : 0);
    predNomInt.push(dNom <= rad ? 1 : 0);
    predNomBuf.push(dNom <= rad + clr ? 1 : 0);

    const mc = monteCarloStrikeProbability({
      nominal_distance_m: dNom,
      pipe_radius_m: rad,
      clearance_threshold_m: clr,
      horizontal_unc_m: sh,
      vertical_unc_m: sz,
      iterations: 300,
      seed: seed + i,
    });
    predUnc.push(mc.combined_conflict_probability >= 0.25 ? 1 : 0);
  }

  const mNomInt = detectorMetrics(yTrue, predNomInt);
  const mNomBuf = detectorMetrics(yTrue, predNomBuf);
  const mUnc = detectorMetrics(yTrue, predUnc);

  const fnNom = mNomInt.fn;
  const fnUnc = mUnc.fn;
  const preventionRate = roundTo(((fnNom - fnUnc) / Math.max(1, fnNom)) * 100.0, 1);
  const gtCount = yTrue.reduce((a, b) => a + b, 0);

  return {
    experiment_id: 3,
    name: 'Uncertainty-Aware Conflict Detection vs Nominal 3D Baseline',
    seed,
    n: nScenarios,
    generated_at: nowIso(),
    scenarios_evaluated: nScenarios,
    ground_truth_collisions: gtCount,
    detectors: {
      nominal_intersection: mNomInt,
      nominal_plus_clearance: mNomBuf,
      uncertainty_aware: mUnc,
    },
    metrics: {
      nominal_detected_conflicts: mNomInt.detected,
      nominal_buffer_detected_conflicts: mNomBuf.detected,
      uncertainty_aware_detected_conflicts: mUnc.detected,
      nominal_baseline_false_negatives: fnNom,
      uncertainty_aware_false_negatives: fnUnc,
      nominal_recall_percent: mNomInt.recall,
      uncertainty_recall_percent: mUnc.recall,
      false_negative_prevention_rate_percent: preventionRate,
    },
    critical_finding: `Across ${nScenarios} scenarios (${gtCount} true collisions), the nominal intersection check missed ${fnNom} collisions (recall ${mNomInt.recall}%), whereas the uncertainty-aware detector achieved ${mUnc.recall}% recall (${fnUnc} false negatives, preventing ${preventionRate}% of nominal misses).`,
  };
}

function runExp4(seed = 42) {
  const engine = seed === 42 ? riskEngine : new RiskPredictionEngine(seed);
  const benchmarks = engine.getBenchmarks();
  const models = benchmarks.models;

  const bestName = Object.keys(models).reduce((best, cur) =>
    models[cur].accuracy > models[best].accuracy ||
    (models[cur].accuracy === models[best].accuracy && models[cur].roc_auc > models[best].roc_auc)
      ? cur
      : best
  );
  const best = models[bestName];
  const ruleAcc = models['Rule-Based Baseline (Deterministic)'].accuracy;

  return {
    experiment_id: 4,
    name: 'Machine Learning Model Comparison & Risk Benchmark',
    description:
      'Compares multi-class risk classification performance across Random Forest, Gradient Boosting, Logistic Regression, and Rule-Based baselines.',
    seed,
    n: benchmarks.n_train + benchmarks.n_test,
    generated_at: nowIso(),
    n_train: benchmarks.n_train,
    n_test: benchmarks.n_test,
    labels: benchmarks.labels,
    class_distribution: benchmarks.class_distribution,
    benchmark_data: models,
    top_feature_importances: benchmarks.feature_importance.slice(0, 5),
    verdict: `${bestName} achieved the highest test accuracy at ${(best.accuracy * 100).toFixed(1)}% (macro-F1 ${(best.f1_score * 100).toFixed(1)}%, ROC-AUC ${best.roc_auc.toFixed(3)}, 5-fold CV ${(best.cv_mean * 100).toFixed(1)}±${(best.cv_std * 100).toFixed(1)}%), outperforming the Rule-Based Baseline (${(ruleAcc * 100).toFixed(1)}% accuracy).`,
  };
}

function runExp5(seed = 505) {
  const horizRange = [0.1, 0.3, 0.5, 0.8, 1.2, 1.5];
  const vertRange = [0.05, 0.15, 0.3, 0.5, 0.7];
  const fixedDist = 1.2;
  const fixedRad = 0.15;
  const fixedClr = 0.8;

  const grid: any[] = [];
  const allProbs: number[] = [];
  let thresholdH: number | null = null;
  let idx = 0;

  for (const h of horizRange) {
    const row = {
      horizontal_uncertainty_m: h,
      depth_sensitivities: [] as Array<{ vertical_uncertainty_m: number; conflict_probability: number }>,
    };
    const rowProbs: number[] = [];
    for (const v of vertRange) {
      const res = monteCarloStrikeProbability({
        nominal_distance_m: fixedDist,
        pipe_radius_m: fixedRad,
        clearance_threshold_m: fixedClr,
        horizontal_unc_m: h,
        vertical_unc_m: v,
        iterations: 500,
        seed: seed + idx,
      });
      idx++;
      const p = res.combined_conflict_probability;
      allProbs.push(p);
      rowProbs.push(p);
      row.depth_sensitivities.push({ vertical_uncertainty_m: v, conflict_probability: p });
    }
    if (thresholdH === null && Math.max(...rowProbs) > 0.5) thresholdH = h;
    grid.push(row);
  }

  const minPct = roundTo(Math.min(...allProbs) * 100.0, 1);
  const maxPct = roundTo(Math.max(...allProbs) * 100.0, 1);
  const threshText = thresholdH !== null ? `σ_h = ${thresholdH} m` : 'above 1.5 m';

  return {
    experiment_id: 5,
    name: 'Sensitivity Analysis: Uncertainty Dispersion vs Strike Probability',
    description: `Varies horizontal (0.1–1.5 m) and vertical (0.05–0.70 m) standard deviations for a fixed ${fixedDist} m separation trench.`,
    seed,
    n: horizRange.length * vertRange.length * 500,
    generated_at: nowIso(),
    fixed_parameters: {
      nominal_distance_m: fixedDist,
      pipe_radius_m: fixedRad,
      clearance_threshold_m: fixedClr,
    },
    vertical_uncertainties: vertRange,
    grid,
    min_probability_percent: minPct,
    max_probability_percent: maxPct,
    exceeds_50pct_at_sigma_h_m: thresholdH,
    sensitivity_takeaway: `Conflict probability rises from ${minPct}% (minimum dispersion) to ${maxPct}% (maximum dispersion), first exceeding 50% at ${threshText} for a ${fixedDist} m nominal separation.`,
  };
}

function minDistTrenchToPath(
  trench: [number, number, number, number, number],
  path: Point3D[]
): number {
  const [cx, cy, tl, tw, td] = trench;
  const x0 = cx - tl / 2.0;
  const x1 = cx + tl / 2.0;
  const y0 = cy - tw / 2.0;
  const y1 = cy + tw / 2.0;
  const z0 = -td;
  const z1 = 0.0;
  let best = Infinity;

  for (let i = 0; i < path.length - 1; i++) {
    const p1 = path[i];
    const p2 = path[i + 1];
    for (let s = 0; s <= 6; s++) {
      const t = s / 6.0;
      const ux = p1.x + t * (p2.x - p1.x);
      const uy = p1.y + t * (p2.y - p1.y);
      const uz = p1.z + t * (p2.z - p1.z);
      const px = Math.max(x0, Math.min(x1, ux));
      const py = Math.max(y0, Math.min(y1, uy));
      const pz = Math.max(z0, Math.min(z1, uz));
      const d = Math.sqrt((ux - px) ** 2 + (uy - py) ** 2 + (uz - pz) ** 2);
      if (d < best) best = d;
    }
  }
  return best;
}

function runExp6(corridorId = 'blr-corridor-rvce', seed = 606) {
  const utilities = dbStore.utilities.filter((u) => u.corridor_id === corridorId);
  if (utilities.length === 0) {
    return {
      experiment_id: 6,
      name: 'Impact of Missing & Incomplete Infrastructure Records',
      description: 'Simulates selective agency omission and QL-D degradation across random trench placements.',
      corridor_id: corridorId,
      seed,
      n: 0,
      generated_at: nowIso(),
      scenarios: [],
      research_recommendation: `No utilities available for corridor '${corridorId}'.`,
    };
  }

  const xs: number[] = [];
  const ys: number[] = [];
  for (const u of utilities) {
    for (const pt of u.path_3d) {
      xs.push(pt.x);
      ys.push(pt.y);
    }
  }

  const rng = new SeededRNG(seed);
  const nTrenches = 300;
  const xLo = xs.length ? Math.min(...xs) : -20;
  const xHi = xs.length ? Math.max(...xs) : 20;
  const yLo = ys.length ? Math.min(...ys) : -6;
  const yHi = ys.length ? Math.max(...ys) : 6;

  const trenches: Array<[number, number, number, number, number]> = [];
  for (let i = 0; i < nTrenches; i++) {
    trenches.push([
      rng.uniform(xLo, xHi),
      rng.uniform(yLo, yHi),
      rng.uniform(4.0, 12.0),
      rng.uniform(1.5, 3.5),
      rng.uniform(0.8, 2.6),
    ]);
  }

  const scenarioDefs: Array<[string, string, string | null, boolean]> = [
    ['Complete Integrated Twin (All 4 Layers)', 'None', null, false],
    ['Missing GAIL Gas Records', 'Gas Pipelines', 'gas', false],
    ['Missing BESCOM Power Records', '11kV Electrical', 'electrical', false],
    ['Missing BWSSB Water Mains', 'Potable Water', 'water', false],
    ['Missing Drainage & Sewer Records', 'Stormwater/Sewer', 'drainage', false],
    ['Legacy CAD Only (QL-D Inflated σ)', 'Geophysics (QL-B/A)', null, true],
  ];

  const scenariosOut = scenarioDefs.map(([label, omittedLabel, omitCat, inflateQld]) => {
    let unmitigatedHits = 0;
    const riskScores: number[] = [];

    for (const trench of trenches) {
      const td = trench[4];
      let missed = false;
      const vals: number[] = [];

      for (const u of utilities) {
        const cat = u.category.toLowerCase();
        const meta = SAFETY_CLEARANCE_THRESHOLDS[cat] ?? SAFETY_CLEARANCE_THRESHOLDS.water;
        const rad = Number(u.diameter_mm || 200.0) / 1000.0 / 2.0;
        const clr = meta.clearance_m;
        const dReal = minDistTrenchToPath(trench, u.path_3d);
        const trueBreach = dReal <= rad + clr;

        if (omitCat !== null && cat === omitCat) {
          if (trueBreach) missed = true;
          const hw = CATEGORY_HAZARD_WEIGHTS[cat] ?? 0.65;
          vals.push(trueBreach ? hw * 95.0 : hw * 45.0);
        } else {
          const sh = inflateQld ? 1.5 : Number(u.horizontal_uncertainty_m ?? 0.4);
          const sz = inflateQld ? 0.8 : Number(u.vertical_uncertainty_m ?? 0.25);
          const conf = inflateQld ? 0.45 : Number(u.confidence_score ?? 0.75);

          if (inflateQld) {
            const offset = rng.normal(0.0, 0.9);
            const perceivedD = Math.max(0.0, dReal + Math.abs(offset));
            if (trueBreach && perceivedD > rad + clr) missed = true;
          }

          const dr = td / Math.max(0.2, Number(u.nominal_depth_m ?? 1.5));
          vals.push(
            computeRuleBasedScore({
              hazard_weight: CATEGORY_HAZARD_WEIGHTS[cat] ?? 0.65,
              nominal_distance_m: dReal,
              depth_ratio: dr,
              horizontal_unc_m: sh,
              vertical_unc_m: sz,
              confidence_score: conf,
              diameter_mm: Number(u.diameter_mm || 200.0),
            })
          );
        }
      }

      if (missed) unmitigatedHits++;
      riskScores.push(vals.length ? Math.max(...vals) : 0.0);
    }

    const strikeRate = roundTo(unmitigatedHits / nTrenches, 4);
    const meanRisk = roundTo(mean(riskScores), 1);
    const safetyScore = roundTo(100.0 * (1.0 - strikeRate), 1);

    return {
      scenario: label,
      omitted_layer: omittedLabel,
      unmitigated_risk_index: meanRisk,
      incident_strike_rate: strikeRate,
      safety_score: safetyScore,
    };
  });

  const baseline = scenariosOut[0];
  const worst = scenariosOut.reduce((w, cur) => (cur.safety_score < w.safety_score ? cur : w));

  return {
    experiment_id: 6,
    name: 'Impact of Missing & Incomplete Infrastructure Records',
    description: `Simulates ${nTrenches} randomized trench placements on corridor '${corridorId}' under selective agency omission and QL-D degradation.`,
    corridor_id: corridorId,
    seed,
    n: nTrenches,
    generated_at: nowIso(),
    scenarios: scenariosOut,
    research_recommendation: `Complete integrated twin achieved ${baseline.safety_score}% safety score (${(baseline.incident_strike_rate * 100).toFixed(1)}% unmitigated strike rate), whereas '${worst.scenario}' dropped safety to ${worst.safety_score}% (${(worst.incident_strike_rate * 100).toFixed(1)}% strike rate).`,
  };
}

export function getExperiment(expId: number, seed?: number, corridorId = 'blr-corridor-rvce') {
  const defaultSeeds: Record<number, number> = {
    1: 101,
    2: 202,
    3: 303,
    4: 42,
    5: 505,
    6: 606,
  };
  const s = seed ?? defaultSeeds[expId] ?? 42;
  const key = `${expId}:${s}:${expId === 6 ? corridorId : 'default'}`;
  if (expCache.has(key)) return expCache.get(key);

  let result: any;
  if (expId === 1) result = runExp1(s);
  else if (expId === 2) result = runExp2(s);
  else if (expId === 3) result = runExp3(s);
  else if (expId === 4) result = runExp4(s);
  else if (expId === 5) result = runExp5(s);
  else if (expId === 6) result = runExp6(corridorId, s);
  else return null;

  if (expCache.size > 64) {
    const firstKey = expCache.keys().next().value;
    if (firstKey) expCache.delete(firstKey);
  }
  expCache.set(key, result);
  return result;
}
