// Seeded PRNG and statistical helper utilities (replaces numpy.random / scipy.stats)

export class SeededRNG {
  private state: number;
  private spareNormal: number | null = null;

  constructor(seed: number = 42) {
    this.state = (seed >>> 0) || 1;
  }

  /** Uniform random float in [0, 1) using Mulberry32 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform random float in [min, max) */
  uniform(min: number = 0, max: number = 1): number {
    return min + this.next() * (max - min);
  }

  /** Gaussian N(mean, std^2) via Box-Muller */
  normal(mean: number = 0, std: number = 1): number {
    if (this.spareNormal !== null) {
      const val = this.spareNormal;
      this.spareNormal = null;
      return mean + val * std;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = this.next();
    v = this.next();
    const mag = Math.sqrt(-2.0 * Math.log(u));
    const z0 = mag * Math.cos(2.0 * Math.PI * v);
    const z1 = mag * Math.sin(2.0 * Math.PI * v);
    this.spareNormal = z1;
    return mean + z0 * std;
  }

  /** Exponential distribution with scale parameter */
  exponential(scale: number = 1): number {
    let u = this.next();
    while (u <= 1e-12) u = this.next();
    return -scale * Math.log(u);
  }

  /** Random integer in [low, high) */
  intRange(low: number, high: number): number {
    return low + Math.floor(this.next() * (high - low));
  }

  /** Choose random element from array */
  choice<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.next() * arr.length)];
  }

  /** Fisher-Yates shuffle returning a new array */
  shuffle<T>(arr: readonly T[]): T[] {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }
}

export function roundTo(val: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round((val + Number.EPSILON) * factor) / factor;
}

export function quantile(sortedArr: number[], q: number): number {
  if (sortedArr.length === 0) return 0;
  const pos = (sortedArr.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sortedArr[base + 1] !== undefined) {
    return sortedArr[base] + rest * (sortedArr[base + 1] - sortedArr[base]);
  }
  return sortedArr[base];
}

export function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

export function std(arr: number[]): number {
  if (arr.length === 0) return 0;
  const m = mean(arr);
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    s += d * d;
  }
  return Math.sqrt(s / arr.length);
}

/** Exact chi-squared PPF lookup table for df=1,2,3 at standard confidence levels */
export function chi2Ppf(p: number, df: 1 | 2 | 3): number {
  const table: Record<number, Record<string, number>> = {
    1: {
      '0.5': 0.454936,
      '0.68': 0.988946,
      '0.8': 1.642374,
      '0.9': 2.705543,
      '0.95': 3.841459,
      '0.99': 6.634897,
    },
    2: {
      '0.5': 1.386294,
      '0.68': 2.278869,
      '0.8': 3.218876,
      '0.9': 4.60517,
      '0.95': 5.991465,
      '0.99': 9.21034,
    },
    3: {
      '0.5': 2.365974,
      '0.68': 3.50588,
      '0.8': 4.641628,
      '0.9': 6.251389,
      '0.95': 7.814728,
      '0.99': 11.344867,
    },
  };
  const key = String(p);
  if (table[df]?.[key] !== undefined) return table[df][key];
  // Wilson-Hilferty approximation fallback
  const z = p >= 0.95 ? 1.6449 : 0;
  const term = 1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df));
  return df * Math.pow(term, 3);
}
