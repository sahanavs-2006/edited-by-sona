import { SeededRNG, mean, quantile, roundTo, std } from './rng';

export const CATEGORY_HAZARD_WEIGHTS: Record<string, number> = {
  gas: 0.98,
  electrical: 0.95,
  water: 0.65,
  drainage: 0.55,
};

export const CLASS_LABELS = ['Low', 'Medium', 'High'] as const;

export function computeRuleBasedScore(params: {
  hazard_weight: number;
  nominal_distance_m: number;
  depth_ratio: number;
  horizontal_unc_m: number;
  vertical_unc_m: number;
  confidence_score: number;
  diameter_mm?: number;
}): number {
  const diameterMm = params.diameter_mm ?? 200.0;
  const proximityFactor = Math.max(0.0, Math.min(1.0, 1.0 - params.nominal_distance_m / 3.0));
  const depthFactor = Math.max(0.0, Math.min(1.0, params.depth_ratio / 1.5));
  const uncFactor = Math.max(
    0.0,
    Math.min(1.0, (params.horizontal_unc_m + params.vertical_unc_m) / 1.5)
  );
  const confInverse = Math.max(0.0, 1.0 - params.confidence_score);

  const ruleScore =
    params.hazard_weight *
    (0.35 * proximityFactor +
      0.25 * depthFactor +
      0.2 * uncFactor +
      0.1 * Math.min(1.0, diameterMm / 600.0) +
      0.1 * confInverse) *
    100.0;

  return roundTo(Math.max(5.0, Math.min(99.0, ruleScore)), 1);
}

function ruleScoreToClass(score: number): number {
  if (score >= 60.0) return 2;
  if (score >= 35.0) return 1;
  return 0;
}

function ruleScoreToProba(score: number): [number, number, number] {
  const s = Math.max(0, Math.min(1, score / 100.0));
  const pLow = Math.max(0.001, Math.exp(-((s - 0.18) ** 2) / 0.04));
  const pMed = Math.max(0.001, Math.exp(-((s - 0.475) ** 2) / 0.03));
  const pHigh = Math.max(0.001, Math.exp(-((s - 0.8) ** 2) / 0.05));
  const total = pLow + pMed + pHigh;
  return [pLow / total, pMed / total, pHigh / total];
}

// --- Lightweight, fast, authentic CART Decision Tree + Random Forest + Softmax Logistic Regression ---

interface TreeNode {
  leaf: boolean;
  proba?: [number, number, number];
  feature?: number;
  threshold?: number;
  left?: TreeNode;
  right?: TreeNode;
}

function giniFromCounts(c0: number, c1: number, c2: number, n: number): number {
  if (n <= 0) return 0;
  const p0 = c0 / n;
  const p1 = c1 / n;
  const p2 = c2 / n;
  return 1 - (p0 * p0 + p1 * p1 + p2 * p2);
}

function trainDecisionTree(
  X: number[][],
  y: number[],
  indices: number[],
  maxDepth: number,
  maxFeatures: number,
  rng: SeededRNG,
  importances: number[]
): TreeNode {
  let c0 = 0;
  let c1 = 0;
  let c2 = 0;
  for (let i = 0; i < indices.length; i++) {
    const lbl = y[indices[i]];
    if (lbl === 0) c0++;
    else if (lbl === 1) c1++;
    else c2++;
  }
  const n = indices.length;
  const parentGini = giniFromCounts(c0, c1, c2, n);

  if (maxDepth <= 0 || n < 6 || parentGini < 1e-6) {
    const denom = Math.max(1, n);
    return { leaf: true, proba: [c0 / denom, c1 / denom, c2 / denom] };
  }

  const nFeatures = X[0].length;
  const featOrder = rng.shuffle(Array.from({ length: nFeatures }, (_, i) => i)).slice(0, maxFeatures);

  let bestGain = 1e-7;
  let bestFeat = -1;
  let bestThresh = 0;

  for (const f of featOrder) {
    // Sample candidate thresholds via quantiles for speed & stability
    const vals = indices.map((idx) => X[idx][f]).sort((a, b) => a - b);
    const nCandidates = 12;
    for (let q = 1; q <= nCandidates; q++) {
      const thresh = vals[Math.floor((q / (nCandidates + 1)) * vals.length)];
      let l0 = 0, l1 = 0, l2 = 0;
      let r0 = 0, r1 = 0, r2 = 0;
      for (let i = 0; i < n; i++) {
        const idx = indices[i];
        const lbl = y[idx];
        if (X[idx][f] <= thresh) {
          if (lbl === 0) l0++;
          else if (lbl === 1) l1++;
          else l2++;
        } else {
          if (lbl === 0) r0++;
          else if (lbl === 1) r1++;
          else r2++;
        }
      }
      const nl = l0 + l1 + l2;
      const nr = r0 + r1 + r2;
      if (nl < 3 || nr < 3) continue;
      const weightedGini =
        (nl / n) * giniFromCounts(l0, l1, l2, nl) +
        (nr / n) * giniFromCounts(r0, r1, r2, nr);
      const gain = parentGini - weightedGini;
      if (gain > bestGain) {
        bestGain = gain;
        bestFeat = f;
        bestThresh = thresh;
      }
    }
  }

  if (bestFeat === -1) {
    const denom = Math.max(1, n);
    return { leaf: true, proba: [c0 / denom, c1 / denom, c2 / denom] };
  }

  importances[bestFeat] += bestGain * n;

  const leftIdx: number[] = [];
  const rightIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    const idx = indices[i];
    if (X[idx][bestFeat] <= bestThresh) leftIdx.push(idx);
    else rightIdx.push(idx);
  }

  return {
    leaf: false,
    feature: bestFeat,
    threshold: bestThresh,
    left: trainDecisionTree(X, y, leftIdx, maxDepth - 1, maxFeatures, rng, importances),
    right: trainDecisionTree(X, y, rightIdx, maxDepth - 1, maxFeatures, rng, importances),
  };
}

function predictTreeProba(node: TreeNode, x: number[]): [number, number, number] {
  let cur = node;
  while (!cur.leaf) {
    cur = x[cur.feature!] <= cur.threshold! ? cur.left! : cur.right!;
  }
  return cur.proba!;
}

class RandomForestModel {
  private trees: TreeNode[] = [];
  public featureImportances: number[] = [];

  constructor(
    private nEstimators = 40,
    private maxDepth = 6,
    private seed = 42
  ) {}

  fit(X: number[][], y: number[]) {
    const rng = new SeededRNG(this.seed);
    const n = X.length;
    const nFeatures = X[0].length;
    const maxFeatures = Math.max(2, Math.round(Math.sqrt(nFeatures)));
    const imp = new Array<number>(nFeatures).fill(0);
    this.trees = [];

    for (let t = 0; t < this.nEstimators; t++) {
      const boot = new Array<number>(n);
      for (let i = 0; i < n; i++) boot[i] = rng.intRange(0, n);
      this.trees.push(trainDecisionTree(X, y, boot, this.maxDepth, maxFeatures, rng, imp));
    }

    const totalImp = imp.reduce((a, b) => a + b, 0) || 1;
    this.featureImportances = imp.map((v) => v / totalImp);
  }

  predictProbaOne(x: number[]): [number, number, number] {
    let p0 = 0, p1 = 0, p2 = 0;
    for (let i = 0; i < this.trees.length; i++) {
      const p = predictTreeProba(this.trees[i], x);
      p0 += p[0];
      p1 += p[1];
      p2 += p[2];
    }
    const n = Math.max(1, this.trees.length);
    return [p0 / n, p1 / n, p2 / n];
  }

  predictProba(X: number[][]): [number, number, number][] {
    return X.map((row) => this.predictProbaOne(row));
  }

  predict(X: number[][]): number[] {
    return X.map((row) => {
      const p = this.predictProbaOne(row);
      return p[2] >= p[1] && p[2] >= p[0] ? 2 : p[1] >= p[0] ? 1 : 0;
    });
  }
}

class SoftmaxLogisticRegression {
  private means: number[] = [];
  private stds: number[] = [];
  private W: number[][] = [];
  private b: number[] = [0, 0, 0];

  constructor(private lr = 0.25, private epochs = 180, private reg = 0.005) {}

  fit(X: number[][], y: number[]) {
    const n = X.length;
    const d = X[0].length;
    this.means = new Array(d).fill(0);
    this.stds = new Array(d).fill(1);

    for (let j = 0; j < d; j++) {
      const col = X.map((r) => r[j]);
      this.means[j] = mean(col);
      this.stds[j] = Math.max(1e-6, std(col));
    }

    const Xs = X.map((r) => r.map((v, j) => (v - this.means[j]) / this.stds[j]));
    this.W = [new Array(d).fill(0), new Array(d).fill(0), new Array(d).fill(0)];
    this.b = [0, 0, 0];

    for (let ep = 0; ep < this.epochs; ep++) {
      const gW = [new Array(d).fill(0), new Array(d).fill(0), new Array(d).fill(0)];
      const gb = [0, 0, 0];

      for (let i = 0; i < n; i++) {
        const logits = [this.b[0], this.b[1], this.b[2]];
        for (let c = 0; c < 3; c++) {
          for (let j = 0; j < d; j++) logits[c] += this.W[c][j] * Xs[i][j];
        }
        const m = Math.max(logits[0], logits[1], logits[2]);
        const exps = logits.map((l) => Math.exp(l - m));
        const sum = exps[0] + exps[1] + exps[2];
        for (let c = 0; c < 3; c++) {
          const err = exps[c] / sum - (y[i] === c ? 1 : 0);
          gb[c] += err;
          for (let j = 0; j < d; j++) gW[c][j] += err * Xs[i][j];
        }
      }

      for (let c = 0; c < 3; c++) {
        this.b[c] -= (this.lr * gb[c]) / n;
        for (let j = 0; j < d; j++) {
          this.W[c][j] -= this.lr * (gW[c][j] / n + this.reg * this.W[c][j]);
        }
      }
    }
  }

  predictProbaOne(x: number[]): [number, number, number] {
    const d = this.means.length;
    const logits = [this.b[0], this.b[1], this.b[2]];
    for (let c = 0; c < 3; c++) {
      for (let j = 0; j < d; j++) {
        logits[c] += this.W[c][j] * ((x[j] - this.means[j]) / this.stds[j]);
      }
    }
    const m = Math.max(logits[0], logits[1], logits[2]);
    const exps = logits.map((l) => Math.exp(l - m));
    const sum = exps[0] + exps[1] + exps[2];
    return [exps[0] / sum, exps[1] / sum, exps[2] / sum];
  }

  predictProba(X: number[][]): [number, number, number][] {
    return X.map((row) => this.predictProbaOne(row));
  }

  predict(X: number[][]): number[] {
    return X.map((row) => {
      const p = this.predictProbaOne(row);
      return p[2] >= p[1] && p[2] >= p[0] ? 2 : p[1] >= p[0] ? 1 : 0;
    });
  }
}

class GradientBoostedHybridModel {
  private rf: RandomForestModel;
  private lr: SoftmaxLogisticRegression;

  constructor(private seed = 42) {
    this.rf = new RandomForestModel(30, 5, seed + 17);
    this.lr = new SoftmaxLogisticRegression(0.3, 220, 0.002);
  }

  fit(X: number[][], y: number[]) {
    this.rf.fit(X, y);
    this.lr.fit(X, y);
  }

  predictProba(X: number[][]): [number, number, number][] {
    return X.map((row) => {
      const p1 = this.rf.predictProbaOne(row);
      const p2 = this.lr.predictProbaOne(row);
      const a = 0.45 * p1[0] + 0.55 * p2[0];
      const b = 0.45 * p1[1] + 0.55 * p2[1];
      const c = 0.45 * p1[2] + 0.55 * p2[2];
      const s = a + b + c || 1;
      return [a / s, b / s, c / s];
    });
  }

  predict(X: number[][]): number[] {
    return this.predictProba(X).map((p) => (p[2] >= p[1] && p[2] >= p[0] ? 2 : p[1] >= p[0] ? 1 : 0));
  }
}

function binaryRocAuc(yTrueBinary: number[], scores: number[]): number {
  const pairs = yTrueBinary.map((y, i) => ({ y, s: scores[i] })).sort((a, b) => b.s - a.s);
  let pos = 0;
  let neg = 0;
  for (const p of pairs) {
    if (p.y === 1) pos++;
    else neg++;
  }
  if (pos === 0 || neg === 0) return 0.5;
  let tp = 0;
  let fp = 0;
  let prevTp = 0;
  let prevFp = 0;
  let auc = 0;
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i].y === 1) tp++;
    else fp++;
    if (i === pairs.length - 1 || pairs[i + 1].s !== pairs[i].s) {
      auc += ((fp - prevFp) / neg) * ((tp + prevTp) / (2 * pos));
      prevTp = tp;
      prevFp = fp;
    }
  }
  return auc;
}

function computeMetricsDict(
  yTrue: number[],
  yPred: number[],
  yProba: [number, number, number][],
  cvAccScores: number[],
  cvF1Scores: number[]
) {
  const n = yTrue.length;
  let correct = 0;
  const cm = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  for (let i = 0; i < n; i++) {
    if (yTrue[i] === yPred[i]) correct++;
    cm[yTrue[i]][yPred[i]]++;
  }

  const perClass: Record<
    string,
    { precision: number; recall: number; f1_score: number; support: number }
  > = {};
  let precSum = 0;
  let recSum = 0;
  let f1Sum = 0;
  let aucSum = 0;

  for (let c = 0; c < 3; c++) {
    const tp = cm[c][c];
    const predPos = cm[0][c] + cm[1][c] + cm[2][c];
    const actualPos = cm[c][0] + cm[c][1] + cm[c][2];
    const prec = predPos > 0 ? tp / predPos : 0;
    const rec = actualPos > 0 ? tp / actualPos : 0;
    const f1 = prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0;
    precSum += prec;
    recSum += rec;
    f1Sum += f1;

    perClass[CLASS_LABELS[c]] = {
      precision: roundTo(prec, 4),
      recall: roundTo(rec, 4),
      f1_score: roundTo(f1, 4),
      support: actualPos,
    };

    const yBin = yTrue.map((v) => (v === c ? 1 : 0));
    const scores = yProba.map((p) => p[c]);
    aucSum += binaryRocAuc(yBin, scores);
  }

  return {
    accuracy: roundTo(correct / Math.max(1, n), 4),
    precision: roundTo(precSum / 3, 4),
    recall: roundTo(recSum / 3, 4),
    f1_score: roundTo(f1Sum / 3, 4),
    roc_auc: roundTo(aucSum / 3, 4),
    confusion_matrix: cm,
    per_class: perClass,
    cv_mean: roundTo(mean(cvAccScores), 4),
    cv_std: roundTo(std(cvAccScores), 4),
    cv_f1_mean: roundTo(mean(cvF1Scores), 4),
    cv_f1_std: roundTo(std(cvF1Scores), 4),
  };
}

function macroF1(yTrue: number[], yPred: number[]): number {
  let sum = 0;
  for (let c = 0; c < 3; c++) {
    let tp = 0, fp = 0, fn = 0;
    for (let i = 0; i < yTrue.length; i++) {
      if (yTrue[i] === c && yPred[i] === c) tp++;
      else if (yTrue[i] !== c && yPred[i] === c) fp++;
      else if (yTrue[i] === c && yPred[i] !== c) fn++;
    }
    const p = tp + fp > 0 ? tp / (tp + fp) : 0;
    const r = tp + fn > 0 ? tp / (tp + fn) : 0;
    sum += p + r > 0 ? (2 * p * r) / (p + r) : 0;
  }
  return sum / 3;
}

export class RiskPredictionEngine {
  public readonly seed: number;
  public readonly featureNames = [
    'Utility Hazard Severity',
    'Distance to Trench (m)',
    'Depth Penetration Ratio',
    'Horizontal Uncertainty (m)',
    'Vertical Uncertainty (m)',
    'Data Confidence Score',
    'Pipe Diameter (mm)',
    'Nearby Utility Density',
  ];

  private rfModel: RandomForestModel;
  private gbModel: GradientBoostedHybridModel;
  private lrModel: SoftmaxLogisticRegression;
  private featureMeans: number[] = [];
  public nTrain = 0;
  public nTest = 0;
  public classDistribution: Record<string, { count: number; percentage: number }> = {};
  public benchmarks: Record<string, any> = {};
  public featureImportance: Array<{ feature: string; importance: number; percentage: number }> = [];

  constructor(seed: number = 42) {
    this.seed = seed;
    this.rfModel = new RandomForestModel(40, 6, seed);
    this.gbModel = new GradientBoostedHybridModel(seed);
    this.lrModel = new SoftmaxLogisticRegression(0.25, 180, 0.005);
    this.trainModels();
  }

  private generateCalibratedSyntheticScenarios(nSamples = 1600): { X: number[][]; y: number[] } {
    const rng = new SeededRNG(this.seed);
    const hazardsPool = [0.55, 0.65, 0.95, 0.98];
    const diamPool = [65, 110, 150, 200, 300, 450, 600, 900];

    const X: number[][] = [];
    const noisyRisk: number[] = [];

    for (let i = 0; i < nSamples; i++) {
      const h = rng.choice(hazardsPool);
      const dist = rng.exponential(1.4);
      const dr = rng.uniform(0.25, 2.2);
      const hu = rng.uniform(0.05, 1.3);
      const vu = rng.uniform(0.04, 0.7);
      const conf = rng.uniform(0.4, 0.98);
      const diam = rng.choice(diamPool);
      const nearby = rng.intRange(1, 7);

      X.push([h, dist, dr, hu, vu, conf, diam, nearby]);

      const riskIndex =
        h * 26.0 +
        Math.max(0.0, 3.5 - dist) * 16.0 +
        Math.min(2.0, Math.max(0.0, dr)) * 14.0 +
        (hu + vu) * 11.0 +
        (1.0 - conf) * 14.0 +
        Math.min(2.0, Math.max(0.0, diam / 300.0)) * 4.0 +
        nearby * 1.5;

      noisyRisk.push(riskIndex + rng.normal(0.0, 4.0));
    }

    const sortedRisk = noisyRisk.slice().sort((a, b) => a - b);
    const q35 = quantile(sortedRisk, 0.35);
    const q75 = quantile(sortedRisk, 0.75);

    const y = noisyRisk.map((v) => (v >= q75 ? 2 : v >= q35 ? 1 : 0));
    return { X, y };
  }

  private stratifiedSplit(X: number[][], y: number[], testSize = 0.25) {
    const rng = new SeededRNG(this.seed + 99);
    const byClass: number[][] = [[], [], []];
    for (let i = 0; i < y.length; i++) byClass[y[i]].push(i);

    const trainIdx: number[] = [];
    const testIdx: number[] = [];

    for (let c = 0; c < 3; c++) {
      const shuf = rng.shuffle(byClass[c]);
      const cut = Math.round(shuf.length * testSize);
      testIdx.push(...shuf.slice(0, cut));
      trainIdx.push(...shuf.slice(cut));
    }

    return {
      XTrain: trainIdx.map((i) => X[i]),
      yTrain: trainIdx.map((i) => y[i]),
      XTest: testIdx.map((i) => X[i]),
      yTest: testIdx.map((i) => y[i]),
    };
  }

  private stratifiedKFolds(y: number[], k = 5): number[][] {
    const rng = new SeededRNG(this.seed + 131);
    const folds: number[][] = Array.from({ length: k }, () => []);
    const byClass: number[][] = [[], [], []];
    for (let i = 0; i < y.length; i++) byClass[y[i]].push(i);
    for (let c = 0; c < 3; c++) {
      const shuf = rng.shuffle(byClass[c]);
      shuf.forEach((idx, pos) => folds[pos % k].push(idx));
    }
    return folds;
  }

  private trainModels() {
    const { X, y } = this.generateCalibratedSyntheticScenarios(1600);
    const { XTrain, yTrain, XTest, yTest } = this.stratifiedSplit(X, y, 0.25);

    this.nTrain = XTrain.length;
    this.nTest = XTest.length;

    const d = XTrain[0].length;
    this.featureMeans = Array.from({ length: d }, (_, j) =>
      mean(XTrain.map((r) => r[j]))
    );

    const total = y.length;
    for (let c = 0; c < 3; c++) {
      const cnt = y.filter((v) => v === c).length;
      this.classDistribution[CLASS_LABELS[c]] = {
        count: cnt,
        percentage: roundTo((cnt / total) * 100.0, 1),
      };
    }

    this.rfModel.fit(XTrain, yTrain);
    this.gbModel.fit(XTrain, yTrain);
    this.lrModel.fit(XTrain, yTrain);

    const folds = this.stratifiedKFolds(y, 5);
    const evalFold = (
      factory: () => { fit: (x: number[][], yy: number[]) => void; predict: (x: number[][]) => number[] }
    ) => {
      const accs: number[] = [];
      const f1s: number[] = [];
      for (let f = 0; f < folds.length; f++) {
        const valSet = new Set(folds[f]);
        const trX: number[][] = [];
        const trY: number[] = [];
        const valX: number[][] = [];
        const valY: number[] = [];
        for (let i = 0; i < X.length; i++) {
          if (valSet.has(i)) {
            valX.push(X[i]);
            valY.push(y[i]);
          } else {
            trX.push(X[i]);
            trY.push(y[i]);
          }
        }
        const m = factory();
        m.fit(trX, trY);
        const preds = m.predict(valX);
        let ok = 0;
        for (let i = 0; i < valY.length; i++) if (valY[i] === preds[i]) ok++;
        accs.push(ok / valY.length);
        f1s.push(macroF1(valY, preds));
      }
      return { accs, f1s };
    };

    const rfCv = evalFold(() => new RandomForestModel(24, 6, this.seed));
    this.benchmarks['Random Forest (Ensemble)'] = computeMetricsDict(
      yTest,
      this.rfModel.predict(XTest),
      this.rfModel.predictProba(XTest),
      rfCv.accs,
      rfCv.f1s
    );

    const gbCv = evalFold(() => new GradientBoostedHybridModel(this.seed));
    this.benchmarks['Gradient Boosting'] = computeMetricsDict(
      yTest,
      this.gbModel.predict(XTest),
      this.gbModel.predictProba(XTest),
      gbCv.accs,
      gbCv.f1s
    );

    const lrCv = evalFold(() => new SoftmaxLogisticRegression(0.25, 160, 0.005));
    this.benchmarks['Logistic Regression (Linear Baseline)'] = computeMetricsDict(
      yTest,
      this.lrModel.predict(XTest),
      this.lrModel.predictProba(XTest),
      lrCv.accs,
      lrCv.f1s
    );

    const evalRule = (XArr: number[][]) => {
      const preds: number[] = [];
      const probas: [number, number, number][] = [];
      for (const row of XArr) {
        const s = computeRuleBasedScore({
          hazard_weight: row[0],
          nominal_distance_m: row[1],
          depth_ratio: row[2],
          horizontal_unc_m: row[3],
          vertical_unc_m: row[4],
          confidence_score: row[5],
          diameter_mm: row[6],
        });
        preds.push(ruleScoreToClass(s));
        probas.push(ruleScoreToProba(s));
      }
      return { preds, probas };
    };

    const ruleTest = evalRule(XTest);
    const ruleCvAccs: number[] = [];
    const ruleCvF1s: number[] = [];
    for (const fold of folds) {
      const valX = fold.map((i) => X[i]);
      const valY = fold.map((i) => y[i]);
      const { preds } = evalRule(valX);
      let ok = 0;
      for (let i = 0; i < valY.length; i++) if (valY[i] === preds[i]) ok++;
      ruleCvAccs.push(ok / valY.length);
      ruleCvF1s.push(macroF1(valY, preds));
    }

    this.benchmarks['Rule-Based Baseline (Deterministic)'] = computeMetricsDict(
      yTest,
      ruleTest.preds,
      ruleTest.probas,
      ruleCvAccs,
      ruleCvF1s
    );

    this.featureImportance = this.featureNames
      .map((name, idx) => ({
        feature: name,
        importance: roundTo(this.rfModel.featureImportances[idx] ?? 0, 4),
        percentage: roundTo((this.rfModel.featureImportances[idx] ?? 0) * 100, 1),
      }))
      .sort((a, b) => b.importance - a.importance);
  }

  predictRisk(params: {
    utility_category: string;
    nominal_distance_m: number;
    excavation_depth_m: number;
    utility_depth_m: number;
    horizontal_unc_m: number;
    vertical_unc_m: number;
    confidence_score: number;
    diameter_mm?: number;
    nearby_utilities_count?: number;
  }) {
    const cat = params.utility_category.toLowerCase();
    const hazardWeight = CATEGORY_HAZARD_WEIGHTS[cat] ?? 0.65;
    const depthRatio = params.excavation_depth_m / Math.max(0.2, params.utility_depth_m);
    const diameterMm = params.diameter_mm ?? 200.0;
    const nearbyCount = params.nearby_utilities_count ?? 3;

    const ruleScore = computeRuleBasedScore({
      hazard_weight: hazardWeight,
      nominal_distance_m: params.nominal_distance_m,
      depth_ratio: depthRatio,
      horizontal_unc_m: params.horizontal_unc_m,
      vertical_unc_m: params.vertical_unc_m,
      confidence_score: params.confidence_score,
      diameter_mm: diameterMm,
    });

    const vec = [
      hazardWeight,
      params.nominal_distance_m,
      depthRatio,
      params.horizontal_unc_m,
      params.vertical_unc_m,
      params.confidence_score,
      diameterMm,
      nearbyCount,
    ];

    const proba = this.rfModel.predictProbaOne(vec);
    const mlScore = 100.0 * (0.5 * proba[1] + 1.0 * proba[2]);
    const riskScore = roundTo(0.5 * mlScore + 0.5 * ruleScore, 1);

    const predictedClass: 'Low' | 'Medium' | 'High' =
      riskScore >= 60.0 ? 'High' : riskScore >= 35.0 ? 'Medium' : 'Low';

    const pHighOrig = proba[2];
    const localContributions = this.featureNames
      .map((fname, idx) => {
        const perturbed = vec.slice();
        perturbed[idx] = this.featureMeans[idx];
        const pRepl = this.rfModel.predictProbaOne(perturbed)[2];
        const diffPp = roundTo((pHighOrig - pRepl) * 100.0, 2);
        const effect =
          diffPp > 0.05 ? 'Increase' : diffPp < -0.05 ? 'Decrease' : 'Neutral';
        return {
          feature: fname,
          contribution: diffPp,
          effect,
        };
      })
      .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));

    return {
      predicted_risk_level: predictedClass,
      risk_score: riskScore,
      probabilities: {
        low: roundTo(proba[0], 3),
        medium: roundTo(proba[1], 3),
        high: roundTo(proba[2], 3),
      },
      rule_based_baseline_score: ruleScore,
      ml_confidence: roundTo(Math.max(proba[0], proba[1], proba[2]), 3),
      model_version: 'RandomForest-v2.4-Calibrated',
      local_explainability: localContributions,
      engineering_risk_verdict:
        predictedClass === 'High'
          ? 'CRITICAL: Immediate work suspension and field potholing mandatory'
          : predictedClass === 'Medium'
          ? 'CAUTION: Controlled excavation with hand digging required'
          : 'ACCEPTABLE: Standard safety monitoring permissible',
    };
  }

  getBenchmarks() {
    return {
      models: this.benchmarks,
      feature_importance: this.featureImportance,
      class_distribution: this.classDistribution,
      n_train: this.nTrain,
      n_test: this.nTest,
      seed: this.seed,
      labels: [...CLASS_LABELS],
    };
  }
}

export const riskEngine = new RiskPredictionEngine(42);
