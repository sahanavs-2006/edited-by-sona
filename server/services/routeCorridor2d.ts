import fs from 'fs';
import path from 'path';
import { dbStore, UtilityRecord, UtilityType } from '../store';
import { SeededRNG, roundTo } from './rng';
import { generate3DUncertaintyEnvelope, calculateConfidenceScore } from './uncertainty';
import { riskEngine } from './riskEngine';

export interface PlaceSuggestion {
  name: string;
  lat: number;
  lon: number;
}

export interface ManholeJunction {
  id: string;
  label: string;
  type: 'manhole' | 'junction' | 'valve_chamber';
  category: UtilityType;
  x: number;
  y: number;
  depth_m: number;
  radius_m: number;
  lat: number;
  lon: number;
}

export interface RoadProfile {
  road_width_m: number;
  sidewalk_width_m: number;
  lane_count: number;
  has_median: boolean;
  soil_type: string;
  corridor_length_m: number;
  road_centerline: Array<{ x: number; y: number }>;
  area_type: 'arterial' | 'commercial' | 'residential' | 'tech_corridor' | 'ring_road';
}

export interface Dynamic3DLocationResponse {
  route_length_m: number;
  total_pipes_found: number;
  counts: { water: number; drainage: number; electrical: number; gas: number };
  utilities_3d: UtilityRecord[];
  manholes: ManholeJunction[];
  road_profile: RoadProfile;
  data_status: 'actual' | 'hybrid' | 'simulated';
  actual_count: number;
  simulated_count: number;
  location_seed: string;
  center_lat: number;
  center_lon: number;
  geojson: {
    type: 'FeatureCollection';
    features: Array<Record<string, any>>;
  };
  window_center: { lat: number; lon: number; s_m: number } | null;
}

export const BENGALURU_PLACES: PlaceSuggestion[] = [
  { name: 'RV College of Engineering (RVCE), Mysore Road', lat: 12.9238, lon: 77.4988 },
  { name: 'MG Road Metro Station, Bengaluru', lat: 12.9756, lon: 77.6066 },
  { name: 'Majestic / Kempegowda Bus Station', lat: 12.9767, lon: 77.5713 },
  { name: 'Koramangala 4th Block (Sony World Junction)', lat: 12.9352, lon: 77.6245 },
  { name: 'Indiranagar 100 Feet Road', lat: 12.9784, lon: 77.6408 },
  { name: 'Whitefield / ITPL Main Road', lat: 12.9855, lon: 77.7365 },
  { name: 'Silk Board Junction', lat: 12.9177, lon: 77.6238 },
  { name: 'Electronic City Phase 1', lat: 12.8452, lon: 77.6602 },
  { name: 'Hebbal Flyover', lat: 13.0358, lon: 77.5970 },
  { name: 'Yeshwanthpur Railway Station', lat: 13.0238, lon: 77.5529 },
  { name: 'Jayanagar 4th Block', lat: 12.9279, lon: 77.5838 },
  { name: 'JP Nagar 6th Phase', lat: 12.9063, lon: 77.5857 },
  { name: 'BTM Layout 2nd Stage', lat: 12.9166, lon: 77.6101 },
  { name: 'HSR Layout Sector 2', lat: 12.9116, lon: 77.6474 },
  { name: 'Marathahalli Bridge', lat: 12.9569, lon: 77.7011 },
  { name: 'Bellandur / Outer Ring Road', lat: 12.9279, lon: 77.6762 },
  { name: 'KR Puram Hanging Bridge', lat: 13.0012, lon: 77.6852 },
  { name: 'Yelahanka New Town', lat: 13.1007, lon: 77.5963 },
  { name: 'Malleshwaram 8th Cross', lat: 13.0031, lon: 77.5643 },
  { name: 'Rajajinagar Navrang Circle', lat: 12.9982, lon: 77.5530 },
  { name: 'Banashankari Bus Stand', lat: 12.9154, lon: 77.5736 },
  { name: 'Kengeri Bus Terminal, Mysore Road', lat: 12.9141, lon: 77.4857 },
  { name: 'Nayandahalli Junction, Mysore Road', lat: 12.9429, lon: 77.5227 },
  { name: 'RR Nagar Arch, Mysore Road', lat: 12.9279, lon: 77.5190 },
  { name: 'Cubbon Park / Vidhana Soudha', lat: 12.9791, lon: 77.5913 },
  { name: 'Shivajinagar Bus Stand', lat: 12.9857, lon: 77.6057 },
  { name: 'Ulsoor Lake', lat: 12.9817, lon: 77.6203 },
  { name: 'Brigade Road', lat: 12.9718, lon: 77.6074 },
  { name: 'Commercial Street', lat: 12.9822, lon: 77.6083 },
  { name: 'Lalbagh Main Gate', lat: 12.9507, lon: 77.5848 },
  { name: 'Bannerghatta Road / IIM Bangalore', lat: 12.8959, lon: 77.6020 },
  { name: 'Vijayanagar Metro Station', lat: 12.9708, lon: 77.5374 },
  { name: 'Peenya Industrial Area', lat: 13.0329, lon: 77.5273 },
  { name: 'Sarjapur Road / Wipro Gate', lat: 12.9102, lon: 77.6845 },
  { name: 'KR Market (City Market)', lat: 12.9634, lon: 77.5762 },
  { name: 'Kempegowda International Airport (BLR)', lat: 13.1986, lon: 77.7066 },
];

const METERS_PER_DEG_LAT = 111320.0;
const BLR_BOUNDS = { latMin: 12.70, latMax: 13.30, lonMin: 77.30, lonMax: 77.90 };

interface BenchmarkGeoFeature {
  id: string;
  category: UtilityType;
  department: string;
  diameter_mm: number;
  depth_m: number;
  material: string;
  asce_ql: 'QL-A' | 'QL-B' | 'QL-C' | 'QL-D';
  source_name: string;
  coordinates: Array<[number, number]>; // [lon, lat]
  centroid: [number, number]; // [lon, lat]
  bbox: [number, number, number, number]; // minLon, minLat, maxLon, maxLat
}

let cachedBenchmarkFeatures: BenchmarkGeoFeature[] | null = null;

function metersPerDegLon(lat: number): number {
  return METERS_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
}

function haversineDistanceM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const mLon = metersPerDegLon((lat1 + lat2) / 2);
  const dx = (lon2 - lon1) * mLon;
  const dy = (lat2 - lat1) * METERS_PER_DEG_LAT;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Deterministic 32-bit FNV-1a coordinate hash so identical locations yield identical 3D layouts
 * and different locations yield genuinely different layouts.
 */
function hashLocationSeed(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function loadBenchmarkGeoJsonFeatures(): BenchmarkGeoFeature[] {
  if (cachedBenchmarkFeatures) return cachedBenchmarkFeatures;
  const features: BenchmarkGeoFeature[] = [];
  const benchDir = path.resolve(process.cwd(), 'datasets', 'bengaluru_benchmarks');

  const files: Array<{
    file: string;
    category: UtilityType;
    dept: string;
    defaultDia: number;
    defaultDepth: number;
    defaultMat: string;
    ql: 'QL-A' | 'QL-B' | 'QL-C' | 'QL-D';
  }> = [
    {
      file: 'bwssb_potable_water_network.geojson',
      category: 'water',
      dept: 'BWSSB (Water Supply Division)',
      defaultDia: 450,
      defaultDepth: 1.8,
      defaultMat: 'Ductile Iron (DI K9)',
      ql: 'QL-B',
    },
    {
      file: 'bwssb_sewerage_and_drainage_network.geojson',
      category: 'drainage',
      dept: 'BWSSB (Underground Drainage)',
      defaultDia: 600,
      defaultDepth: 2.5,
      defaultMat: 'Reinforced Concrete (RCC NP3)',
      ql: 'QL-B',
    },
    {
      file: 'bescom_11kv_underground_power_cables.geojson',
      category: 'electrical',
      dept: 'BESCOM (11kV Underground Grid)',
      defaultDia: 110,
      defaultDepth: 1.15,
      defaultMat: 'XLPE Armored 11kV Cable',
      ql: 'QL-C',
    },
    {
      file: 'gail_natural_gas_pipelines.geojson',
      category: 'gas',
      dept: 'GAIL Gas Limited (CGD Bengaluru)',
      defaultDia: 125,
      defaultDepth: 1.05,
      defaultMat: 'MDPE PE100 Yellow Jacket',
      ql: 'QL-B',
    },
  ];

  for (const cfg of files) {
    const fullPath = path.join(benchDir, cfg.file);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const rawFeatures = Array.isArray(parsed.features) ? parsed.features : [];
      rawFeatures.forEach((f: any, idx: number) => {
        const geom = f.geometry;
        if (!geom) return;
        let lineCoords: Array<[number, number]> = [];
        if (geom.type === 'LineString' && Array.isArray(geom.coordinates)) {
          lineCoords = geom.coordinates.map((c: any) => [Number(c[0]), Number(c[1])]);
        } else if (geom.type === 'MultiLineString' && Array.isArray(geom.coordinates?.[0])) {
          lineCoords = geom.coordinates[0].map((c: any) => [Number(c[0]), Number(c[1])]);
        }
        if (lineCoords.length < 2) return;

        let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
        let sumLon = 0, sumLat = 0;
        for (const [lon, lat] of lineCoords) {
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
          sumLon += lon;
          sumLat += lat;
        }
        const props = f.properties || {};
        features.push({
          id: String(props.utility_code || props.id || `${cfg.category.toUpperCase()}-GOV-${idx + 1}`),
          category: cfg.category,
          department: String(props.department || props.agency || cfg.dept),
          diameter_mm: Number(props.diameter_mm || props.diameter || cfg.defaultDia),
          depth_m: Number(props.nominal_depth_m || props.depth_m || props.depth || cfg.defaultDepth),
          material: String(props.material || cfg.defaultMat),
          asce_ql: (['QL-A', 'QL-B', 'QL-C', 'QL-D'].includes(props.asce_ql) ? props.asce_ql : cfg.ql) as any,
          source_name: cfg.file,
          coordinates: lineCoords,
          centroid: [sumLon / lineCoords.length, sumLat / lineCoords.length],
          bbox: [minLon, minLat, maxLon, maxLat],
        });
      });
    } catch {
      // ignore malformed benchmark files
    }
  }

  // Also include seeded corridor utilities from dbStore as authentic benchmark references
  for (const u of dbStore.utilities) {
    if (!u.coordinates || u.coordinates.length < 2) continue;
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    let sumLon = 0, sumLat = 0;
    for (const [lon, lat] of u.coordinates) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      sumLon += lon;
      sumLat += lat;
    }
    features.push({
      id: u.utility_code,
      category: u.category,
      department: u.source_department,
      diameter_mm: u.diameter_mm,
      depth_m: u.nominal_depth_m,
      material: u.material,
      asce_ql: u.asce_quality_level,
      source_name: `${u.source_department} Corridor Record`,
      coordinates: u.coordinates,
      centroid: [sumLon / u.coordinates.length, sumLat / u.coordinates.length],
      bbox: [minLon, minLat, maxLon, maxLat],
    });
  }

  cachedBenchmarkFeatures = features;
  return features;
}

export async function geocodeBengaluru(q: string): Promise<PlaceSuggestion[]> {
  const ql = q.trim().toLowerCase();
  if (!ql) return BENGALURU_PLACES.slice(0, 10);

  const localMatches = BENGALURU_PLACES.filter((p) => p.name.toLowerCase().includes(ql));
  const results: PlaceSuggestion[] = [...localMatches];

  if (results.length < 5 && ql.length >= 3) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2500);
      const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q + ', Bengaluru, Karnataka, India')}&format=json&limit=5&bounded=1&viewbox=77.30,13.30,77.90,12.70`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'RVCE-Underground-Digital-Twin/2.0' },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const items = (await res.json()) as any[];
        for (const it of items) {
          const lat = parseFloat(it.lat);
          const lon = parseFloat(it.lon);
          if (
            lat >= BLR_BOUNDS.latMin &&
            lat <= BLR_BOUNDS.latMax &&
            lon >= BLR_BOUNDS.lonMin &&
            lon <= BLR_BOUNDS.lonMax
          ) {
            const label = String(it.display_name || '')
              .split(',')
              .slice(0, 3)
              .join(',')
              .trim();
            if (label && !results.some((r) => r.name.toLowerCase() === label.toLowerCase())) {
              results.push({ name: label, lat: roundTo(lat, 6), lon: roundTo(lon, 6) });
            }
          }
        }
      }
    } catch {
      // Offline fallback — local matches already populated
    }
  }

  return results.slice(0, 8);
}

export async function reverseGeocodeBengaluru(
  lat: number,
  lon: number
): Promise<{ name: string; lat: number; lon: number }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2200);
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&zoom=17&addressdetails=1`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'RVCE-Underground-Digital-Twin/2.0' },
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (res.ok) {
      const data = (await res.json()) as any;
      const addr = data?.address || {};
      const parts = [
        addr.road || addr.amenity || addr.building || addr.neighbourhood,
        addr.suburb || addr.city_district || addr.quarter,
      ].filter(Boolean);
      if (parts.length > 0) {
        return { name: parts.join(', '), lat: roundTo(lat, 6), lon: roundTo(lon, 6) };
      }
      if (data?.display_name) {
        const clean = String(data.display_name).split(',').slice(0, 2).join(',').trim();
        return { name: clean, lat: roundTo(lat, 6), lon: roundTo(lon, 6) };
      }
    }
  } catch {
    // Fallback to nearest landmark
  }

  let best = BENGALURU_PLACES[0];
  let bestDist = Infinity;
  for (const p of BENGALURU_PLACES) {
    const d = haversineDistanceM(lat, lon, p.lat, p.lon);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  const shortName = best.name.split(',')[0].trim();
  const distStr = bestDist < 1000 ? `${Math.round(bestDist)}m` : `${(bestDist / 1000).toFixed(1)}km`;
  return {
    name: `Near ${shortName} (${distStr})`,
    lat: roundTo(lat, 6),
    lon: roundTo(lon, 6),
  };
}

/**
 * Returns real GeoJSON benchmark features inside bbox (plus deterministic local preview lines if none).
 */
export function getBlrAssetsInBbox(bboxStr?: string, utilityFilter?: string) {
  const all = loadBenchmarkGeoJsonFeatures();
  let minLon = 77.45, minLat = 12.88, maxLon = 77.70, maxLat = 13.02;
  if (bboxStr) {
    const parts = bboxStr.split(',').map(Number);
    if (parts.length === 4 && parts.every((n) => !Number.isNaN(n))) {
      [minLon, minLat, maxLon, maxLat] = parts;
    }
  }

  const matched = all.filter((f) => {
    if (utilityFilter) {
      const u = utilityFilter.toLowerCase();
      if (u === 'electric' && f.category !== 'electrical') return false;
      if (u === 'sewer' && f.category !== 'drainage') return false;
      if (['water', 'drainage', 'electrical', 'gas'].includes(u) && f.category !== u) return false;
    }
    return !(f.bbox[2] < minLon || f.bbox[0] > maxLon || f.bbox[3] < minLat || f.bbox[1] > maxLat);
  });

  const features = matched.slice(0, 300).map((f) => ({
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: f.coordinates },
    properties: {
      id: f.id,
      utility: f.category === 'electrical' ? 'electric' : f.category === 'drainage' ? 'sewer' : f.category,
      diameter: f.diameter_mm,
      depth_mu: f.depth_m,
      depth_sigma: f.asce_ql === 'QL-A' ? 0.08 : f.asce_ql === 'QL-B' ? 0.25 : 0.45,
      source: f.department,
      data_origin_type: 'actual',
    },
  }));

  return { type: 'FeatureCollection', features };
}

/**
 * Smoothly resamples a 2D polyline to N evenly spaced points along arc length.
 */
function resamplePolyline2D(pts: Array<{ x: number; y: number }>, count: number): Array<{ x: number; y: number }> {
  if (pts.length < 2) return pts;
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x;
    const dy = pts[i].y - pts[i - 1].y;
    cum.push(cum[i - 1] + Math.sqrt(dx * dx + dy * dy));
  }
  const total = cum[cum.length - 1];
  if (total < 1e-6) return pts;

  const out: Array<{ x: number; y: number }> = [];
  for (let k = 0; k < count; k++) {
    const target = (k / (count - 1)) * total;
    let seg = 0;
    while (seg < cum.length - 2 && cum[seg + 1] < target) seg++;
    const segLen = Math.max(1e-6, cum[seg + 1] - cum[seg]);
    const t = Math.max(0, Math.min(1, (target - cum[seg]) / segLen));
    out.push({
      x: pts[seg].x + t * (pts[seg + 1].x - pts[seg].x),
      y: pts[seg].y + t * (pts[seg + 1].y - pts[seg].y),
    });
  }
  return out;
}

/**
 * Computes smoothed tangents & perpendicular normals along a 2D centerline.
 */
function computeNormals(pts: Array<{ x: number; y: number }>): Array<{ nx: number; ny: number; tx: number; ty: number }> {
  return pts.map((_, i) => {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    const tx = dx / len;
    const ty = dy / len;
    return { tx, ty, nx: -ty, ny: tx };
  });
}

/**
 * Dynamic, Location-Based 3D Underground Utility Digital Twin Generator.
 *
 * 1. Inspects real government datasets (`/datasets/bengaluru_benchmarks/*.geojson` & corridor records).
 * 2. Deterministically seeds procedural variation from the selected geographical coordinates / route.
 * 3. Builds continuous, connected multi-point 3D tube networks (mains + curved branches + crossing trunks)
 *    with realistic vertical depth separation, manholes, inspection chambers, and road profile geometry.
 * 4. Runs the trained ML risk prediction engine and ASCE 38-22 uncertainty quantification on every utility.
 */
export function generateLocation3DNetwork(params: {
  route: Array<[number, number]>; // [[lon, lat], ...] — supports 1 point (area mode) or 2+ points (route mode)
  corridor_half_width_m?: number;
  from_label?: string;
  to_label?: string;
}): Dynamic3DLocationResponse {
  const rawRoute = params.route || [];
  if (rawRoute.length === 0) {
    throw new Error('At least one coordinate [lon, lat] is required.');
  }

  const isSingleArea = rawRoute.length === 1;
  const fromLabel = params.from_label || 'Selected Bengaluru Area';
  const toLabel = params.to_label || fromLabel;

  // Compute route centroid, total real-world length, and deterministic coordinate seed
  let totalRouteLenM = 0;
  let midLon = rawRoute[0][0];
  let midLat = rawRoute[0][1];

  if (!isSingleArea) {
    const segLengths: number[] = [];
    for (let i = 1; i < rawRoute.length; i++) {
      const d = haversineDistanceM(rawRoute[i - 1][1], rawRoute[i - 1][0], rawRoute[i][1], rawRoute[i][0]);
      segLengths.push(d);
      totalRouteLenM += d;
    }
    // Find midpoint along route arc length
    let acc = 0;
    const half = totalRouteLenM / 2;
    for (let i = 0; i < segLengths.length; i++) {
      if (acc + segLengths[i] >= half || i === segLengths.length - 1) {
        const frac = segLengths[i] > 1e-6 ? (half - acc) / segLengths[i] : 0.5;
        midLon = rawRoute[i][0] + frac * (rawRoute[i + 1][0] - rawRoute[i][0]);
        midLat = rawRoute[i][1] + frac * (rawRoute[i + 1][1] - rawRoute[i][1]);
        break;
      }
      acc += segLengths[i];
    }
  }

  const seedKey = isSingleArea
    ? `AREA:${midLat.toFixed(4)}:${midLon.toFixed(4)}`
    : `ROUTE:${rawRoute[0][1].toFixed(4)},${rawRoute[0][0].toFixed(4)}->${rawRoute[rawRoute.length - 1][1].toFixed(4)},${rawRoute[rawRoute.length - 1][0].toFixed(4)}:${Math.round(totalRouteLenM / 25)}`;
  const numericSeed = hashLocationSeed(seedKey);
  const locationSeedHex = numericSeed.toString(16).toUpperCase().padStart(8, '0');
  const rng = new SeededRNG(numericSeed);

  // Check real government dataset coverage near the selected route/area
  const benchmarkFeatures = loadBenchmarkGeoJsonFeatures();
  const halfWidthM = Math.max(45, params.corridor_half_width_m || 60);
  const searchRadiusM = isSingleArea ? 260 : Math.min(450, Math.max(160, halfWidthM * 3));

  const matchedBenchmarks: BenchmarkGeoFeature[] = [];
  for (const feat of benchmarkFeatures) {
    let minD = haversineDistanceM(midLat, midLon, feat.centroid[1], feat.centroid[0]);
    if (!isSingleArea) {
      const stride = Math.max(1, Math.floor(rawRoute.length / 12));
      for (let i = 0; i < rawRoute.length; i += stride) {
        const d = haversineDistanceM(rawRoute[i][1], rawRoute[i][0], feat.centroid[1], feat.centroid[0]);
        if (d < minD) minD = d;
      }
    }
    if (minD <= searchRadiusM) {
      matchedBenchmarks.push(feat);
    }
  }

  // Group matched government benchmarks by utility category
  const realByCategory: Record<UtilityType, BenchmarkGeoFeature[]> = {
    water: [],
    drainage: [],
    electrical: [],
    gas: [],
  };
  for (const f of matchedBenchmarks) {
    if (realByCategory[f.category].length < 3) {
      realByCategory[f.category].push(f);
    }
  }

  // Determine road & urban profile deterministically from location coordinates
  const areaTypes: RoadProfile['area_type'][] = ['arterial', 'commercial', 'residential', 'tech_corridor', 'ring_road'];
  const areaType = areaTypes[Math.floor(rng.next() * areaTypes.length)];
  const laneOptions = areaType === 'ring_road' || areaType === 'arterial' ? [4, 6] : areaType === 'residential' ? [2, 4] : [4];
  const laneCount = laneOptions[Math.floor(rng.next() * laneOptions.length)];
  const roadWidthM = laneCount === 6 ? roundTo(rng.uniform(18.0, 22.0), 1) : laneCount === 4 ? roundTo(rng.uniform(13.0, 16.5), 1) : roundTo(rng.uniform(9.5, 11.8), 1);
  const sidewalkWidthM = roundTo(rng.uniform(2.2, 3.6), 1);
  const hasMedian = laneCount >= 4 && rng.next() > 0.35;
  const soilOptions = ['Red Loamy Clay', 'Weathered Peninsular Gneiss', 'Sandy Silt / Urban Fill', 'Lateritic Gravel Subgrade'];
  const soilType = soilOptions[Math.floor(rng.next() * soilOptions.length)];

  // Build local 3D road centerline spanning ~[-30m, +30m] along local corridor axis,
  // preserving true route curvature when a multi-point route is provided, or generating a
  // location-unique street curvature for single-point area selections.
  const corridorSpanM = roundTo(rng.uniform(54, 68), 1);
  const halfSpan = corridorSpanM / 2;
  const sampleCount = 18;
  let roadCenterline: Array<{ x: number; y: number }> = [];

  if (!isSingleArea && rawRoute.length >= 3) {
    // Extract a ~160m local window around the route midpoint and normalize its orientation to X-axis
    const mLon = metersPerDegLon(midLat);
    const localRaw: Array<{ x: number; y: number }> = [];
    for (const [lon, lat] of rawRoute) {
      const lx = (lon - midLon) * mLon;
      const ly = (lat - midLat) * METERS_PER_DEG_LAT;
      if (Math.sqrt(lx * lx + ly * ly) <= Math.max(95, totalRouteLenM * 0.55)) {
        localRaw.push({ x: lx, y: ly });
      }
    }
    const ptsToUse = localRaw.length >= 3 ? localRaw : rawRoute.map(([lon, lat]) => ({
      x: (lon - midLon) * mLon,
      y: (lat - midLat) * METERS_PER_DEG_LAT,
    }));

    // Rotate so start->end aligns along +X, then scale cleanly into [-halfSpan, +halfSpan]
    const pStart = ptsToUse[0];
    const pEnd = ptsToUse[ptsToUse.length - 1];
    const angle = Math.atan2(pEnd.y - pStart.y, pEnd.x - pStart.x);
    const cosA = Math.cos(-angle);
    const sinA = Math.sin(-angle);
    const rotated = ptsToUse.map((p) => ({
      x: p.x * cosA - p.y * sinA,
      y: p.x * sinA + p.y * cosA,
    }));
    const minX = Math.min(...rotated.map((p) => p.x));
    const maxX = Math.max(...rotated.map((p) => p.x));
    const spanX = Math.max(10, maxX - minX);
    const scale = corridorSpanM / spanX;
    const midX = (minX + maxX) / 2;
    const meanY = rotated.reduce((acc, p) => acc + p.y, 0) / rotated.length;
    const scaled = rotated.map((p) => ({
      x: (p.x - midX) * scale,
      y: Math.max(-7.5, Math.min(7.5, (p.y - meanY) * Math.min(scale, 0.35))),
    }));
    roadCenterline = resamplePolyline2D(scaled, sampleCount);
  } else {
    // Location-seeded realistic street alignment (gentle S-curve, sweeping bend, or straight arterial)
    const curveStyle = Math.floor(rng.next() * 3); // 0: gentle sweep, 1: S-bend, 2: straight-with-slight-cant
    const amp = curveStyle === 2 ? rng.uniform(0.4, 1.4) : rng.uniform(2.2, 5.2);
    const phase = rng.uniform(0, Math.PI * 2);
    const sign = rng.next() > 0.5 ? 1 : -1;
    for (let i = 0; i < sampleCount; i++) {
      const t = i / (sampleCount - 1);
      const x = -halfSpan + t * corridorSpanM;
      let y = 0;
      if (curveStyle === 0) {
        y = sign * amp * Math.sin(t * Math.PI);
      } else if (curveStyle === 1) {
        y = sign * amp * Math.sin(t * Math.PI * 2 - Math.PI) * 0.72;
      } else {
        y = sign * amp * Math.sin(t * Math.PI + phase * 0.25);
      }
      roadCenterline.push({ x: roundTo(x, 3), y: roundTo(y, 3) });
    }
  }

  const normals = computeNormals(roadCenterline);
  const mLonMid = metersPerDegLon(midLat);
  const localToLonLat = (x: number, y: number): [number, number] => [
    roundTo(midLon + x / mLonMid, 6),
    roundTo(midLat + y / METERS_PER_DEG_LAT, 6),
  ];

  // Deterministic lane layout permutation so every area arranges water/elec/gas/sewer differently!
  // We allocate non-overlapping horizontal lateral slots across [-roadWidth/2 - 1.5, +roadWidth/2 + 1.5]
  const usableHalf = roadWidthM / 2 + sidewalkWidthM * 0.45;
  const flipSides = rng.next() > 0.5 ? 1 : -1;

  const utilities3D: UtilityRecord[] = [];
  const manholes: ManholeJunction[] = [];
  const geoFeatures: Array<Record<string, any>> = [];
  let actualCount = 0;
  let simulatedCount = 0;
  let pipeSeq = 1;

  // Helper to build a continuous curved utility record + ML risk score + uncertainty envelope
  const createUtilityRecord = (opts: {
    category: UtilityType;
    subLabel: string;
    department: string;
    path3d: Array<{ x: number; y: number; z: number }>;
    depthM: number;
    diameterMm: number;
    material: string;
    asceQl: 'QL-A' | 'QL-B' | 'QL-C' | 'QL-D';
    isActual: boolean;
    sourceDetail: string;
    isBranch?: boolean;
    codePrefix: string;
  }) => {
    const coords = opts.path3d.map((p) => localToLonLat(p.x, p.y));
    const hUnc = opts.asceQl === 'QL-A' ? 0.08 : opts.asceQl === 'QL-B' ? roundTo(rng.uniform(0.22, 0.35), 2) : opts.asceQl === 'QL-C' ? roundTo(rng.uniform(0.45, 0.75), 2) : roundTo(rng.uniform(0.85, 1.35), 2);
    const vUnc = opts.asceQl === 'QL-A' ? 0.05 : opts.asceQl === 'QL-B' ? roundTo(rng.uniform(0.18, 0.30), 2) : opts.asceQl === 'QL-C' ? roundTo(rng.uniform(0.35, 0.55), 2) : roundTo(rng.uniform(0.60, 0.90), 2);
    const installYear = Math.floor(rng.uniform(2001, 2024));
    const sourceRel = opts.isActual ? (opts.asceQl === 'QL-A' ? 0.95 : 0.85) : 0.62;
    const depthStatus: 'measured' | 'inferred' =
      opts.isActual && (opts.asceQl === 'QL-A' || opts.asceQl === 'QL-B') ? 'measured' : 'inferred';
    const conf = calculateConfidenceScore({
      asce_ql: opts.asceQl,
      source_reliability: sourceRel,
      depth_status: depthStatus,
      has_diameter: opts.diameterMm > 0,
      has_material: Boolean(opts.material),
      installation_year: installYear,
      horizontal_unc_m: hUnc,
      vertical_unc_m: vUnc,
    });

    const hazardMap: Record<UtilityType, number> = {
      water: 0.65,
      drainage: 0.55,
      electrical: 0.95,
      gas: 0.98,
    };
    const catNames: Record<UtilityType, string> = {
      water: 'Water Supply Network',
      drainage: 'Stormwater & Wastewater',
      electrical: 'Power Distribution Network',
      gas: 'Natural Gas Distribution',
    };

    // Run trained ML Risk Prediction model for standard 2.0m reference excavation proximity
    const mlPred = riskEngine.predictRisk({
      utility_category: opts.category,
      nominal_distance_m: roundTo(Math.max(0.25, Math.abs(opts.depthM - 1.8) + 0.35), 2),
      excavation_depth_m: 2.2,
      utility_depth_m: opts.depthM,
      horizontal_unc_m: hUnc,
      vertical_unc_m: vUnc,
      confidence_score: conf.confidence_score,
      diameter_mm: opts.diameterMm,
      nearby_utilities_count: 4,
    });

    const id = `dyn-${locationSeedHex.toLowerCase()}-${opts.category}-${pipeSeq}`;
    const code = `${opts.codePrefix}-${locationSeedHex.slice(0, 4)}-${String(pipeSeq).padStart(2, '0')}`;
    pipeSeq++;

    if (opts.isActual) actualCount++;
    else simulatedCount++;

    const envelope = generate3DUncertaintyEnvelope(opts.path3d, hUnc, vUnc);

    const rec: UtilityRecord = {
      id,
      utility_code: code,
      category: opts.category,
      category_name: catNames[opts.category],
      source_department: opts.department,
      corridor_id: `blr-loc-${locationSeedHex.toLowerCase()}`,
      geometry_type: 'LineString',
      coordinates: coords,
      path_3d: opts.path3d,
      nominal_depth_m: roundTo(opts.depthM, 2),
      depth_measurement_status: opts.isActual && (opts.asceQl === 'QL-A' || opts.asceQl === 'QL-B') ? 'measured' : 'inferred',
      depth_estimation_source: opts.sourceDetail,
      diameter_mm: Math.round(opts.diameterMm),
      material: opts.material,
      installation_year: installYear,
      data_source_id: opts.isActual ? 'ds-gov-bengaluru' : 'ds-procedural-location-twin',
      acquisition_date: opts.isActual ? '2025-11-18' : new Date().toISOString().slice(0, 10),
      asce_quality_level: opts.asceQl,
      confidence_score: conf.confidence_score,
      confidence_class: conf.confidence_class,
      horizontal_uncertainty_m: hUnc,
      vertical_uncertainty_m: vUnc,
      verification_status: opts.isActual
        ? `Actual Government Dataset (${opts.asceQl})`
        : 'Simulated / Illustrative Procedural Model (Unverified)',
      hazard_weight: hazardMap[opts.category],
      soil_type: soilType,
      nearest_road: isSingleArea ? fromLabel : `${fromLabel} → ${toLabel}`,
      is_demonstration: !opts.isActual,
      uncertainty_envelope: envelope,
      data_origin_type: opts.isActual ? 'actual' : 'simulated',
      is_branch: Boolean(opts.isBranch),
      location_seed: locationSeedHex,
      ml_risk_prediction: {
        predicted_risk_level: mlPred.predicted_risk_level,
        risk_score: mlPred.risk_score,
        probabilities: mlPred.probabilities,
        model_version: mlPred.model_version,
      },
    };

    utilities3D.push(rec);

    geoFeatures.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: {
        id: code,
        utility: opts.category === 'electrical' ? 'electric' : opts.category === 'drainage' ? 'sewer' : opts.category,
        diameter: rec.diameter_mm,
        depth_mu: rec.nominal_depth_m,
        depth_sigma: vUnc,
        source: opts.department,
        data_origin_type: rec.data_origin_type,
      },
    });

    return rec;
  };

  // Helper to generate a smooth parallel path offset from roadCenterline with realistic gentle organic drift
  const buildParallelPath = (
    lateralOffsetM: number,
    baseDepthM: number,
    slopeM = 0,
    wiggleAmp = 0.25,
    startIdx = 0,
    endIdx = sampleCount - 1
  ): Array<{ x: number; y: number; z: number }> => {
    const pts: Array<{ x: number; y: number; z: number }> = [];
    const phase = rng.uniform(0, Math.PI * 2);
    const span = Math.max(1, endIdx - startIdx);
    for (let i = startIdx; i <= endIdx; i++) {
      const t = (i - startIdx) / span;
      const c = roadCenterline[i];
      const n = normals[i];
      const drift = wiggleAmp * Math.sin(t * Math.PI * 1.5 + phase);
      const off = lateralOffsetM + drift;
      const z = -(baseDepthM + t * slopeM);
      pts.push({
        x: roundTo(c.x + n.nx * off, 3),
        y: roundTo(c.y + n.ny * off, 3),
        z: roundTo(z, 3),
      });
    }
    return pts;
  };

  // Helper to build a smooth curved lateral branch diverging off a main pipeline point
  const buildLateralBranch = (
    anchor: { x: number; y: number; z: number },
    normal: { nx: number; ny: number; tx: number; ty: number },
    sideDir: number,
    branchLenM: number,
    depthDeltaM = 0.08
  ): Array<{ x: number; y: number; z: number }> => {
    const pts: Array<{ x: number; y: number; z: number }> = [];
    const steps = 8;
    const sweepFwd = rng.uniform(2.2, 4.8) * (rng.next() > 0.5 ? 1 : -1);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      // Smooth Bezier-like sweep from tangent into perpendicular side street
      const fwd = sweepFwd * Math.sin(t * Math.PI * 0.5) * (1 - t * 0.35);
      const lat = sideDir * branchLenM * (t * t * (3 - 2 * t));
      pts.push({
        x: roundTo(anchor.x + normal.tx * fwd + normal.nx * lat, 3),
        y: roundTo(anchor.y + normal.ty * fwd + normal.ny * lat, 3),
        z: roundTo(anchor.z - depthDeltaM * t, 3),
      });
    }
    return pts;
  };

  // =========================================================================
  // 1. WATER PIPELINES (Blue/Cyan, -1.45m to -2.15m)
  // =========================================================================
  const realWater = realByCategory.water;
  const waterMainCount = realWater.length > 0 ? Math.min(2, realWater.length) : rng.next() > 0.42 ? 2 : 1;
  const waterOffsetBase = flipSides * rng.uniform(usableHalf * 0.36, usableHalf * 0.62);
  let primaryWaterPath: Array<{ x: number; y: number; z: number }> = [];

  for (let w = 0; w < waterMainCount; w++) {
    const realRef = realWater[w];
    const isActual = Boolean(realRef);
    const depth = realRef ? Math.max(1.35, Math.min(2.35, realRef.depth_m)) : roundTo(rng.uniform(1.48, 2.08), 2);
    const dia = realRef ? realRef.diameter_mm : [250, 350, 450, 600][Math.floor(rng.next() * 4)];
    const latOff = w === 0 ? waterOffsetBase : waterOffsetBase - flipSides * rng.uniform(1.35, 2.1);
    const path3d = buildParallelPath(latOff, depth, roundTo(rng.uniform(-0.08, 0.10), 2), 0.18);
    if (w === 0) primaryWaterPath = path3d;

    createUtilityRecord({
      category: 'water',
      subLabel: w === 0 ? 'Primary Trunk' : 'Distribution Main',
      department: realRef ? realRef.department : 'BWSSB (Simulated Procedural Network)',
      path3d,
      depthM: depth,
      diameterMm: dia,
      material: realRef ? realRef.material : dia >= 400 ? 'Ductile Iron (DI K9)' : 'HDPE PN16',
      asceQl: realRef ? realRef.asce_ql : 'QL-C',
      isActual,
      sourceDetail: realRef
        ? `Actual Government GeoJSON (${realRef.source_name})`
        : 'Simulated / Illustrative — CPHEEO Water Supply Depth Standard (1.5–2.1m)',
      codePrefix: 'WTR',
    });
  }

  // Water lateral service branch + Valve Chamber
  const waterBranchIdx = Math.floor(rng.uniform(4, sampleCount - 5));
  const wbAnchor = primaryWaterPath[waterBranchIdx];
  const wbNormal = normals[waterBranchIdx];
  const waterBranchPath = buildLateralBranch(
    wbAnchor,
    wbNormal,
    flipSides,
    rng.uniform(6.5, 11.0),
    0.05
  );
  createUtilityRecord({
    category: 'water',
    subLabel: 'Lateral Feeder Branch',
    department: realWater.length > 0 ? 'BWSSB (Feeder Extension)' : 'BWSSB (Simulated Procedural Network)',
    path3d: waterBranchPath,
    depthM: Math.abs(wbAnchor.z) + 0.04,
    diameterMm: [150, 200][Math.floor(rng.next() * 2)],
    material: 'HDPE PE100 Distribution',
    asceQl: realWater.length > 0 ? 'QL-B' : 'QL-C',
    isActual: false,
    isBranch: true,
    sourceDetail: 'Simulated / Illustrative — Service Lateral Branch Connection',
    codePrefix: 'WBR',
  });
  const [wbLon, wbLat] = localToLonLat(wbAnchor.x, wbAnchor.y);
  manholes.push({
    id: `mh-wtr-${locationSeedHex}-1`,
    label: 'BWSSB Sluice Valve Chamber',
    type: 'valve_chamber',
    category: 'water',
    x: wbAnchor.x,
    y: wbAnchor.y,
    depth_m: roundTo(Math.abs(wbAnchor.z) + 0.25, 2),
    radius_m: 0.72,
    lat: wbLat,
    lon: wbLon,
  });

  // =========================================================================
  // 2. ELECTRICAL CABLES (Red, -0.85m to -1.35m)
  // =========================================================================
  const realElec = realByCategory.electrical;
  const elecCount = realElec.length > 0 ? Math.min(2, realElec.length) : rng.next() > 0.35 ? 2 : 1;
  const elecOffsetBase = flipSides * rng.uniform(usableHalf * 0.08, usableHalf * 0.26);
  let primaryElecPath: Array<{ x: number; y: number; z: number }> = [];

  for (let e = 0; e < elecCount; e++) {
    const realRef = realElec[e];
    const isActual = Boolean(realRef);
    const depth = realRef ? Math.max(0.85, Math.min(1.45, realRef.depth_m)) : roundTo(rng.uniform(0.90, 1.28), 2);
    const dia = realRef ? realRef.diameter_mm : [90, 110, 140][Math.floor(rng.next() * 3)];
    const latOff = elecOffsetBase + e * flipSides * rng.uniform(0.75, 1.25);
    const path3d = buildParallelPath(latOff, depth, roundTo(rng.uniform(-0.04, 0.04), 2), 0.14);
    if (e === 0) primaryElecPath = path3d;

    createUtilityRecord({
      category: 'electrical',
      subLabel: e === 0 ? '11kV HV Feeder' : 'LT Armored Duct Bank',
      department: realRef ? realRef.department : 'BESCOM (Simulated Procedural Network)',
      path3d,
      depthM: depth,
      diameterMm: dia,
      material: realRef ? realRef.material : e === 0 ? 'XLPE 11kV 3-Core Armored' : 'PVC Ducted LT Power Cable',
      asceQl: realRef ? realRef.asce_ql : 'QL-C',
      isActual,
      sourceDetail: realRef
        ? `Actual Government GeoJSON (${realRef.source_name})`
        : 'Simulated / Illustrative — IS 1255 Underground 11kV Cable Cover (0.9–1.3m)',
      codePrefix: 'ELC',
    });
  }

  // Electrical RMU feeder branch + Junction Box
  const elecBranchIdx = Math.floor(rng.uniform(5, sampleCount - 4));
  const ebAnchor = primaryElecPath[elecBranchIdx];
  const ebNormal = normals[elecBranchIdx];
  const elecBranchPath = buildLateralBranch(ebAnchor, ebNormal, -flipSides, rng.uniform(5.8, 9.5), -0.02);
  createUtilityRecord({
    category: 'electrical',
    subLabel: 'Substation Ring Main Tap',
    department: realElec.length > 0 ? 'BESCOM (RMU Feeder)' : 'BESCOM (Simulated Procedural Network)',
    path3d: elecBranchPath,
    depthM: Math.abs(ebAnchor.z),
    diameterMm: 95,
    material: 'XLPE 11kV Ring Main Feeder',
    asceQl: 'QL-C',
    isActual: false,
    isBranch: true,
    sourceDetail: 'Simulated / Illustrative — Transformer / RMU Lateral Feeder',
    codePrefix: 'EBR',
  });
  const [ebLon, ebLat] = localToLonLat(ebAnchor.x, ebAnchor.y);
  manholes.push({
    id: `mh-elc-${locationSeedHex}-1`,
    label: 'BESCOM Cable Draw Pit / Junction',
    type: 'junction',
    category: 'electrical',
    x: ebAnchor.x,
    y: ebAnchor.y,
    depth_m: roundTo(Math.abs(ebAnchor.z) + 0.2, 2),
    radius_m: 0.62,
    lat: ebLat,
    lon: ebLon,
  });

  // =========================================================================
  // 3. GAS PIPELINES (Yellow / Amber, -0.95m to -1.32m, opposite side from electrical)
  // =========================================================================
  const realGas = realByCategory.gas;
  const gasOffsetBase = -flipSides * rng.uniform(usableHalf * 0.25, usableHalf * 0.52);
  const gasRef = realGas[0];
  const gasDepth = gasRef ? Math.max(0.92, Math.min(1.42, gasRef.depth_m)) : roundTo(rng.uniform(0.98, 1.28), 2);
  const gasDia = gasRef ? gasRef.diameter_mm : [110, 125, 160, 200][Math.floor(rng.next() * 4)];
  const gasMainPath = buildParallelPath(gasOffsetBase, gasDepth, roundTo(rng.uniform(-0.03, 0.03), 2), 0.16);

  createUtilityRecord({
    category: 'gas',
    subLabel: 'City Gas Distribution Main',
    department: gasRef ? gasRef.department : 'GAIL Gas (Simulated Procedural Network)',
    path3d: gasMainPath,
    depthM: gasDepth,
    diameterMm: gasDia,
    material: gasRef ? gasRef.material : 'MDPE PE100 Yellow Jacket',
    asceQl: gasRef ? gasRef.asce_ql : 'QL-B',
    isActual: Boolean(gasRef),
    sourceDetail: gasRef
      ? `Actual Government GeoJSON (${gasRef.source_name})`
      : 'Simulated / Illustrative — PNGRB City Gas Minimum Cover (1.0–1.3m)',
    codePrefix: 'GAS',
  });

  // Optional secondary gas lateral branch
  if (rng.next() > 0.25) {
    const gasBranchIdx = Math.floor(rng.uniform(3, sampleCount - 5));
    const gbAnchor = gasMainPath[gasBranchIdx];
    const gbNormal = normals[gasBranchIdx];
    const gasBranchPath = buildLateralBranch(gbAnchor, gbNormal, -flipSides, rng.uniform(5.5, 9.2), 0.02);
    createUtilityRecord({
      category: 'gas',
      subLabel: 'CGD Service Branch',
      department: 'GAIL Gas (Simulated Procedural Network)',
      path3d: gasBranchPath,
      depthM: Math.abs(gbAnchor.z) + 0.02,
      diameterMm: 90,
      material: 'MDPE PE100 63/90mm Service',
      asceQl: 'QL-C',
      isActual: false,
      isBranch: true,
      sourceDetail: 'Simulated / Illustrative — Residential/Commercial Gas Tap',
      codePrefix: 'GBR',
    });
  }

  // =========================================================================
  // 4. SEWER & DRAINAGE PIPELINES (Emerald Green, deepest gravity lines -2.25m to -3.35m)
  // =========================================================================
  const realSewer = realByCategory.drainage;
  const sewerCount = realSewer.length > 0 ? Math.min(2, realSewer.length) : rng.next() > 0.45 ? 2 : 1;
  const sewerOffsetBase = -flipSides * rng.uniform(usableHalf * 0.56, usableHalf * 0.78);
  let primarySewerPath: Array<{ x: number; y: number; z: number }> = [];

  for (let s = 0; s < sewerCount; s++) {
    const realRef = realSewer[s];
    const isActual = Boolean(realRef);
    const depth = realRef ? Math.max(2.15, Math.min(3.45, realRef.depth_m)) : roundTo(rng.uniform(2.35, 3.15), 2);
    const dia = realRef ? realRef.diameter_mm : s === 0 ? [600, 750, 900][Math.floor(rng.next() * 3)] : [400, 450, 500][Math.floor(rng.next() * 3)];
    const latOff = s === 0 ? sewerOffsetBase : -sewerOffsetBase * 0.48;
    // Gravity sewer always has a subtle downhill grade
    const gravitySlope = roundTo(rng.uniform(0.18, 0.35), 2) * (rng.next() > 0.5 ? 1 : -1);
    const path3d = buildParallelPath(latOff, depth, gravitySlope, 0.12);
    if (s === 0) primarySewerPath = path3d;

    createUtilityRecord({
      category: 'drainage',
      subLabel: s === 0 ? 'Gravity Sanitary Trunk' : 'Stormwater Collector',
      department: realRef ? realRef.department : 'BWSSB / BBMP (Simulated Procedural Network)',
      path3d,
      depthM: depth,
      diameterMm: dia,
      material: realRef ? realRef.material : 'Reinforced Concrete (RCC NP3)',
      asceQl: realRef ? realRef.asce_ql : 'QL-C',
      isActual,
      sourceDetail: realRef
        ? `Actual Government GeoJSON (${realRef.source_name})`
        : 'Simulated / Illustrative — CPHEEO Gravity Sewer Invert Profile (2.3–3.3m)',
      codePrefix: 'SWR',
    });
  }

  // Two realistic Sewer Inspection Manholes spaced along the primary gravity trunk
  const mhIndices = [
    Math.max(2, Math.floor(sampleCount * rng.uniform(0.18, 0.30))),
    Math.min(sampleCount - 3, Math.floor(sampleCount * rng.uniform(0.68, 0.82))),
  ];
  mhIndices.forEach((idx, mIdx) => {
    const pt = primarySewerPath[idx];
    const [mLon, mLat] = localToLonLat(pt.x, pt.y);
    manholes.push({
      id: `mh-swr-${locationSeedHex}-${mIdx + 1}`,
      label: `BWSSB Inspection Manhole MH-${mIdx + 1}`,
      type: 'manhole',
      category: 'drainage',
      x: pt.x,
      y: pt.y,
      depth_m: roundTo(Math.abs(pt.z) + 0.35, 2),
      radius_m: 0.92,
      lat: mLat,
      lon: mLon,
    });
  });

  // =========================================================================
  // 5. CROSS-STREET PERPENDICULAR UTILITY INTERSECTION (Clean vertical separation)
  // =========================================================================
  const crossIdx = Math.floor(rng.uniform(Math.floor(sampleCount * 0.35), Math.floor(sampleCount * 0.65)));
  const crossCenter = roadCenterline[crossIdx];
  const crossNorm = normals[crossIdx];
  const crossCat: UtilityType = rng.next() > 0.5 ? 'water' : 'drainage';
  const crossDepth = crossCat === 'water' ? 2.28 : 3.42; // safely separated below parallel conduits!
  const crossHalfLen = usableHalf + rng.uniform(4.0, 7.0);
  const crossPts: Array<{ x: number; y: number; z: number }> = [];
  for (let k = 0; k <= 10; k++) {
    const t = k / 10;
    const dist = -crossHalfLen + t * (crossHalfLen * 2);
    const gentleSkew = Math.sin(t * Math.PI) * 1.1;
    crossPts.push({
      x: roundTo(crossCenter.x + crossNorm.nx * dist + crossNorm.tx * gentleSkew, 3),
      y: roundTo(crossCenter.y + crossNorm.ny * dist + crossNorm.ty * gentleSkew, 3),
      z: roundTo(-crossDepth - t * 0.08, 3),
    });
  }
  createUtilityRecord({
    category: crossCat,
    subLabel: 'Cross-Street Interconnecting Trunk',
    department: crossCat === 'water' ? 'BWSSB (Cross-Road Feeder)' : 'BBMP (Cross-Drain Culvert)',
    path3d: crossPts,
    depthM: crossDepth,
    diameterMm: crossCat === 'water' ? 300 : 500,
    material: crossCat === 'water' ? 'Ductile Iron (DI K9)' : 'RCC NP3 Culvert',
    asceQl: 'QL-C',
    isActual: false,
    isBranch: true,
    sourceDetail: 'Simulated / Illustrative — Cross-Street Utility Crossing (Depth Separated)',
    codePrefix: crossCat === 'water' ? 'WCR' : 'SCR',
  });

  const dataStatus: 'actual' | 'hybrid' | 'simulated' =
    actualCount > 0 && simulatedCount === 0
      ? 'actual'
      : actualCount > 0 && simulatedCount > 0
      ? 'hybrid'
      : 'simulated';

  const counts = {
    water: utilities3D.filter((u) => u.category === 'water').length,
    drainage: utilities3D.filter((u) => u.category === 'drainage').length,
    electrical: utilities3D.filter((u) => u.category === 'electrical').length,
    gas: utilities3D.filter((u) => u.category === 'gas').length,
  };

  return {
    route_length_m: roundTo(isSingleArea ? corridorSpanM : totalRouteLenM, 1),
    total_pipes_found: utilities3D.length,
    counts,
    utilities_3d: utilities3D,
    manholes,
    road_profile: {
      road_width_m: roadWidthM,
      sidewalk_width_m: sidewalkWidthM,
      lane_count: laneCount,
      has_median: hasMedian,
      soil_type: soilType,
      corridor_length_m: corridorSpanM,
      road_centerline: roadCenterline,
      area_type: areaType,
    },
    data_status: dataStatus,
    actual_count: actualCount,
    simulated_count: simulatedCount,
    location_seed: locationSeedHex,
    center_lat: roundTo(midLat, 6),
    center_lon: roundTo(midLon, 6),
    geojson: {
      type: 'FeatureCollection',
      features: geoFeatures,
    },
    window_center: {
      lat: roundTo(midLat, 6),
      lon: roundTo(midLon, 6),
      s_m: roundTo(isSingleArea ? 0 : totalRouteLenM / 2, 1),
    },
  };
}
