import express, { Request, Response } from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { dbStore } from './server/store';
import {
  ASCE_QL_SPECS,
  CONFIDENCE_THRESHOLDS,
  CONFIDENCE_WEIGHTS,
  explainConfidence,
  generate3DUncertaintyEnvelope,
  monteCarloStrikeProbability,
} from './server/services/uncertainty';
import { riskEngine } from './server/services/riskEngine';
import { runSimulation, buildDecisionSupport } from './server/services/decisionSupport';
import { ingestGeospatialFile } from './server/services/ingestion';
import { getExperiment } from './server/services/validationExperiments';
import {
  geocodeBengaluru,
  reverseGeocodeBengaluru,
  getBlrAssetsInBbox,
  generateLocation3DNetwork,
} from './server/services/routeCorridor2d';
import { buildZipBuffer, ZipEntryInput } from './server/services/zipBuilder';
import { mean, roundTo } from './server/services/rng';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

function collectDirectoryZipEntries(
  baseDir: string,
  zipPrefix: string,
  ignoreNames: Set<string> = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.DS_Store'])
): ZipEntryInput[] {
  const entries: ZipEntryInput[] = [];
  if (!fs.existsSync(baseDir)) return entries;

  const walk = (currDir: string, relPrefix: string) => {
    const items = fs.readdirSync(currDir, { withFileTypes: true });
    for (const item of items) {
      if (ignoreNames.has(item.name)) continue;
      if (item.name.endsWith('.pyc') || item.name.endsWith('.db') || item.name.endsWith('.sqlite')) continue;
      const fullPath = path.join(currDir, item.name);
      const entryName = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        walk(fullPath, entryName);
      } else if (item.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size <= 15 * 1024 * 1024) {
            entries.push({ name: entryName, data: fs.readFileSync(fullPath) });
          }
        } catch {
          // skip unreadable file
        }
      }
    }
  };

  walk(baseDir, zipPrefix);
  return entries;
}

function summarizeUtilityGroup(rows: typeof dbStore.utilities) {
  if (!rows.length) {
    return {
      count: 0,
      mean_horiz_unc_m: 0,
      min_horiz_unc_m: 0,
      max_horiz_unc_m: 0,
      mean_vert_unc_m: 0,
      min_vert_unc_m: 0,
      max_vert_unc_m: 0,
      mean_confidence: 0,
      min_confidence: 0,
      max_confidence: 0,
    };
  }
  const h = rows.map((r) => r.horizontal_uncertainty_m);
  const v = rows.map((r) => r.vertical_uncertainty_m);
  const c = rows.map((r) => r.confidence_score);
  return {
    count: rows.length,
    mean_horiz_unc_m: roundTo(mean(h), 3),
    min_horiz_unc_m: roundTo(Math.min(...h), 3),
    max_horiz_unc_m: roundTo(Math.max(...h), 3),
    mean_vert_unc_m: roundTo(mean(v), 3),
    min_vert_unc_m: roundTo(Math.min(...v), 3),
    max_vert_unc_m: roundTo(Math.max(...v), 3),
    mean_confidence: roundTo(mean(c), 3),
    min_confidence: roundTo(Math.min(...c), 3),
    max_confidence: roundTo(Math.max(...c), 3),
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ extended: true, limit: '15mb' }));

  // =========================================================================
  // 1. Health & Dashboard Stats
  // =========================================================================
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      runtime: 'node-express-vite',
      utilities_count: dbStore.utilities.length,
      corridors_count: dbStore.corridors.length,
      datasets_count: dbStore.datasets.length,
    });
  });

  app.get('/api/dashboard-stats', (_req: Request, res: Response) => {
    const utils = dbStore.utilities;
    const categoryDist: Record<string, number> = {};
    const qlDist: Record<string, number> = {};
    const confDist: Record<string, number> = { High: 0, Medium: 0, Low: 0 };

    for (const u of utils) {
      categoryDist[u.category] = (categoryDist[u.category] || 0) + 1;
      qlDist[u.asce_quality_level] = (qlDist[u.asce_quality_level] || 0) + 1;
      confDist[u.confidence_class] = (confDist[u.confidence_class] || 0) + 1;
    }

    res.json({
      total_utilities: utils.length,
      total_datasets: dbStore.datasets.length,
      total_corridors: dbStore.corridors.length,
      category_distribution: categoryDist,
      asce_ql_distribution: qlDist,
      confidence_distribution: confDist,
      active_pilot_corridor: 'RV College - Mysore Road Corridor (Primary Pilot)',
      institution: 'RV College of Engineering (RVCE), Bengaluru',
    });
  });

  // =========================================================================
  // 2. Corridors & Datasets
  // =========================================================================
  app.get('/api/corridors', (_req: Request, res: Response) => {
    res.json(dbStore.corridors);
  });

  app.get('/api/datasets', (_req: Request, res: Response) => {
    res.json(dbStore.datasets);
  });

  app.post('/api/datasets/upload', upload.single('file'), (req: Request, res: Response) => {
    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({ success: false, detail: 'No geospatial file provided.' });
      }
      const department = String(req.body?.department || 'Uploaded Department');
      const corridorId = String(req.body?.corridor_id || 'blr-corridor-rvce');
      const result = ingestGeospatialFile(file.originalname, file.buffer.toString('utf8'), department, corridorId);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ success: false, detail: err?.message || 'File ingestion failed.' });
    }
  });

  app.get('/api/datasets/files', (_req: Request, res: Response) => {
    const datasetsRoot = path.resolve(process.cwd(), 'datasets');
    const files: Array<{ name: string; size_bytes: number; rel_path: string }> = [];
    if (fs.existsSync(datasetsRoot)) {
      const walk = (dir: string, prefix: string) => {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, item.name);
          const rel = prefix ? `${prefix}/${item.name}` : item.name;
          if (item.isDirectory()) walk(full, rel);
          else if (item.isFile()) {
            files.push({ name: item.name, size_bytes: fs.statSync(full).size, rel_path: rel });
          }
        }
      };
      walk(datasetsRoot, '');
    }
    res.json({ count: files.length, files });
  });

  app.get('/api/datasets/download-all', (_req: Request, res: Response) => {
    try {
      const datasetsDir = path.resolve(process.cwd(), 'datasets');
      const entries = collectDirectoryZipEntries(datasetsDir, 'datasets');
      const zipBuf = buildZipBuffer(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="bengaluru_underground_datasets_bundle.zip"');
      res.setHeader('Content-Length', String(zipBuf.length));
      res.send(zipBuf);
    } catch (err: any) {
      res.status(500).json({ detail: err?.message || 'Failed to package datasets zip.' });
    }
  });

  // Download complete updated runnable project as a single ZIP file
  app.get('/api/project/download-zip', (_req: Request, res: Response) => {
    try {
      const rootDir = process.cwd();
      const entries: ZipEntryInput[] = [];
      const topFiles = [
        'package.json',
        'tsconfig.server.json',
        'server.ts',
        'metadata.json',
        '.env.example',
        '.gitignore',
        'README.md',
      ];
      for (const fname of topFiles) {
        const fpath = path.join(rootDir, fname);
        if (fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
          entries.push({ name: `underground-3d-digital-twin/${fname}`, data: fs.readFileSync(fpath) });
        }
      }
      entries.push(...collectDirectoryZipEntries(path.join(rootDir, 'server'), 'underground-3d-digital-twin/server'));
      entries.push(...collectDirectoryZipEntries(path.join(rootDir, 'frontend'), 'underground-3d-digital-twin/frontend'));
      entries.push(...collectDirectoryZipEntries(path.join(rootDir, 'datasets'), 'underground-3d-digital-twin/datasets'));

      const zipBuf = buildZipBuffer(entries);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="underground-3d-digital-twin-updated.zip"');
      res.setHeader('Content-Length', String(zipBuf.length));
      res.send(zipBuf);
    } catch (err: any) {
      res.status(500).json({ detail: err?.message || 'Failed to package project zip.' });
    }
  });

  // =========================================================================
  // 3. Utilities Endpoint (with Uncertainty Envelopes & ML Risk Prediction)
  // =========================================================================
  app.get('/api/utilities', (req: Request, res: Response) => {
    const corridorId = req.query.corridor_id ? String(req.query.corridor_id) : undefined;
    const includeDemo = req.query.include_demo !== 'false';

    let rows = dbStore.utilities;
    if (corridorId) {
      rows = rows.filter((u) => u.corridor_id === corridorId);
    }
    if (!includeDemo) {
      rows = rows.filter((u) => !u.is_demonstration);
    }

    const enriched = rows.map((u) => {
      const mlPred = riskEngine.predictRisk({
        utility_category: u.category,
        nominal_distance_m: roundTo(Math.max(0.25, Math.abs(u.nominal_depth_m - 1.8) + 0.35), 2),
        excavation_depth_m: 2.2,
        utility_depth_m: u.nominal_depth_m,
        horizontal_unc_m: u.horizontal_uncertainty_m,
        vertical_unc_m: u.vertical_uncertainty_m,
        confidence_score: u.confidence_score,
        diameter_mm: u.diameter_mm,
        nearby_utilities_count: rows.length,
      });

      return {
        ...u,
        data_origin_type: u.is_demonstration ? ('simulated' as const) : ('actual' as const),
        uncertainty_envelope: generate3DUncertaintyEnvelope(
          u.path_3d,
          u.horizontal_uncertainty_m,
          u.vertical_uncertainty_m
        ),
        ml_risk_prediction: {
          predicted_risk_level: mlPred.predicted_risk_level,
          risk_score: mlPred.risk_score,
          probabilities: mlPred.probabilities,
          model_version: mlPred.model_version,
        },
      };
    });

    res.json(enriched);
  });

  // =========================================================================
  // 4. Excavation Conflict Simulation & Decision Support
  // =========================================================================
  app.post('/api/simulate-conflict', (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const customUtils = Array.isArray(body.custom_utilities) ? body.custom_utilities : undefined;
      const result = runSimulation(
        {
          corridor_id: String(body.corridor_id || 'blr-corridor-rvce'),
          center_x: Number(body.center_x ?? 0),
          center_y: Number(body.center_y ?? 0),
          length_m: Number(body.length_m ?? 6),
          width_m: Number(body.width_m ?? 2),
          depth_m: Number(body.depth_m ?? 2.2),
          rotation_deg: Number(body.rotation_deg ?? 0),
          trench_purpose: body.trench_purpose ? String(body.trench_purpose) : undefined,
        },
        customUtils
      );
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ detail: err?.message || 'Conflict simulation failed.' });
    }
  });

  app.post('/api/decision-support', (req: Request, res: Response) => {
    try {
      const body = req.body || {};
      const result = buildDecisionSupport({
        corridor_id: String(body.corridor_id || 'blr-corridor-rvce'),
        center_x: Number(body.center_x ?? 0),
        center_y: Number(body.center_y ?? 0),
        length_m: Number(body.length_m ?? 6),
        width_m: Number(body.width_m ?? 2),
        depth_m: Number(body.depth_m ?? 2.2),
        rotation_deg: Number(body.rotation_deg ?? 0),
        trench_purpose: body.trench_purpose ? String(body.trench_purpose) : undefined,
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ detail: err?.message || 'Decision support failed.' });
    }
  });

  // =========================================================================
  // 5. ASCE 38-22 Uncertainty Analysis & Monte Carlo
  // =========================================================================
  app.get('/api/uncertainty/ql-specs', (_req: Request, res: Response) => {
    res.json({
      ql_specs: ASCE_QL_SPECS,
      confidence_thresholds: CONFIDENCE_THRESHOLDS,
      weights: CONFIDENCE_WEIGHTS,
    });
  });

  app.get('/api/uncertainty/utility/:utilityId', (req: Request, res: Response) => {
    const util = dbStore.utilities.find((u) => u.id === req.params.utilityId);
    if (!util) {
      return res.status(404).json({ detail: `Utility ${req.params.utilityId} not found.` });
    }
    const ds = dbStore.datasets.find((d) => d.id === util.data_source_id);
    const sourceRel = ds ? ds.reliability_weight : 0.78;
    const explained = explainConfidence(util, sourceRel);
    res.json({
      utility_id: util.id,
      utility_code: util.utility_code,
      asce_quality_level: util.asce_quality_level,
      asce_description: ASCE_QL_SPECS[util.asce_quality_level]?.description || 'ASCE 38-22 Quality Level',
      source_reliability_used: sourceRel,
      terms: explained.terms,
      raw_sum: explained.raw_sum,
      computed_score: explained.computed_score,
      stored_score: util.confidence_score,
      delta: roundTo(explained.computed_score - util.confidence_score, 4),
      confidence_class: explained.confidence_class,
      envelope_semi_axes_95: {
        dx: roundTo(1.96 * util.horizontal_uncertainty_m, 3),
        dy: roundTo(1.96 * util.horizontal_uncertainty_m, 3),
        dz: roundTo(1.96 * util.vertical_uncertainty_m, 3),
      },
      utility_meta: {
        category: util.category,
        category_name: util.category_name,
        nominal_depth_m: util.nominal_depth_m,
        diameter_mm: util.diameter_mm,
        horizontal_uncertainty_m: util.horizontal_uncertainty_m,
        vertical_uncertainty_m: util.vertical_uncertainty_m,
        installation_year: util.installation_year,
        depth_measurement_status: util.depth_measurement_status,
        data_source_id: util.data_source_id,
      },
    });
  });

  app.post('/api/uncertainty/monte-carlo', (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const result = monteCarloStrikeProbability({
        nominal_distance_m: Number(b.nominal_distance_m ?? 0.8),
        pipe_radius_m: Number(b.pipe_radius_m ?? 0.2),
        clearance_threshold_m: Number(b.clearance_threshold_m ?? 0.6),
        horizontal_unc_m: Number(b.horizontal_unc_m ?? 0.35),
        vertical_unc_m: Number(b.vertical_unc_m ?? 0.25),
        iterations: Math.min(20000, Math.max(100, Number(b.iterations ?? 2000))),
        seed: b.seed !== undefined ? Number(b.seed) : 42,
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ detail: err?.message || 'Monte Carlo simulation failed.' });
    }
  });

  app.get('/api/uncertainty/summary', (req: Request, res: Response) => {
    const corridorId = req.query.corridor_id ? String(req.query.corridor_id) : null;
    const rows = corridorId
      ? dbStore.utilities.filter((u) => u.corridor_id === corridorId)
      : dbStore.utilities;

    const byCategory: Record<string, ReturnType<typeof summarizeUtilityGroup>> = {};
    for (const cat of ['water', 'drainage', 'electrical', 'gas']) {
      const group = rows.filter((r) => r.category === cat);
      if (group.length) byCategory[cat] = summarizeUtilityGroup(group);
    }
    const byQl: Record<string, ReturnType<typeof summarizeUtilityGroup>> = {};
    for (const ql of ['QL-A', 'QL-B', 'QL-C', 'QL-D']) {
      const group = rows.filter((r) => r.asce_quality_level === ql);
      if (group.length) byQl[ql] = summarizeUtilityGroup(group);
    }

    res.json({
      corridor_id: corridorId,
      overall: summarizeUtilityGroup(rows),
      by_category: byCategory,
      by_ql: byQl,
    });
  });

  // =========================================================================
  // 6. AI Risk Prediction & Research Validation Benchmarks
  // =========================================================================
  app.post('/api/predict-risk', (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const result = riskEngine.predictRisk({
        utility_category: String(b.utility_category || 'water'),
        nominal_distance_m: Number(b.nominal_distance_m ?? 0.8),
        excavation_depth_m: Number(b.excavation_depth_m ?? 2.2),
        utility_depth_m: Number(b.utility_depth_m ?? 1.8),
        horizontal_unc_m: Number(b.horizontal_unc_m ?? 0.3),
        vertical_unc_m: Number(b.vertical_unc_m ?? 0.2),
        confidence_score: Number(b.confidence_score ?? 0.8),
        diameter_mm: Number(b.diameter_mm ?? 300),
        nearby_utilities_count: Number(b.nearby_utilities_count ?? 3),
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ detail: err?.message || 'Risk prediction failed.' });
    }
  });

  app.get('/api/model-benchmarks', (_req: Request, res: Response) => {
    res.json(riskEngine.getBenchmarks());
  });

  app.get('/api/experiments/all', (req: Request, res: Response) => {
    const seed = req.query.seed ? Number(req.query.seed) : undefined;
    const corridorId = req.query.corridor_id ? String(req.query.corridor_id) : 'blr-corridor-rvce';
    const experiments = [1, 2, 3, 4, 5, 6].map((id) => getExperiment(id, seed, corridorId));
    res.json({
      generated_at: new Date().toISOString(),
      corridor_id: corridorId,
      experiments,
    });
  });

  app.get('/api/experiments/:expId', (req: Request, res: Response) => {
    const expId = Number(req.params.expId);
    const seed = req.query.seed ? Number(req.query.seed) : undefined;
    const corridorId = req.query.corridor_id ? String(req.query.corridor_id) : 'blr-corridor-rvce';
    const result = getExperiment(expId, seed, corridorId);
    if (!result) {
      return res.status(404).json({ detail: `Experiment ${expId} not found.` });
    }
    res.json(result);
  });

  // =========================================================================
  // 7. Bengaluru Map Geocoding, Asset Streaming & Dynamic 3D Network Generator
  // =========================================================================
  app.get('/api/blr/geocode', async (req: Request, res: Response) => {
    const q = String(req.query.q || '');
    const results = await geocodeBengaluru(q);
    res.json({ query: q, results });
  });

  app.get('/api/blr/reverse-geocode', async (req: Request, res: Response) => {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon);
    if (Number.isNaN(lat) || Number.isNaN(lon)) {
      return res.status(400).json({ detail: 'Valid lat and lon query parameters are required.' });
    }
    const result = await reverseGeocodeBengaluru(lat, lon);
    res.json(result);
  });

  app.get('/api/blr/assets', (req: Request, res: Response) => {
    const bbox = req.query.bbox ? String(req.query.bbox) : undefined;
    const utility = req.query.utility ? String(req.query.utility) : undefined;
    res.json(getBlrAssetsInBbox(bbox, utility));
  });

  app.post('/api/blr/route-utilities', (req: Request, res: Response) => {
    try {
      const b = req.body || {};
      const route = Array.isArray(b.route) ? b.route : [];
      if (route.length === 0) {
        return res.status(400).json({ detail: 'Provide route coordinates [[lon, lat], ...].' });
      }
      const result = generateLocation3DNetwork({
        route,
        corridor_half_width_m: Number(b.corridor_half_width_m || 45),
        from_label: b.from_label ? String(b.from_label) : undefined,
        to_label: b.to_label ? String(b.to_label) : undefined,
      });
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ detail: err?.message || 'Failed to generate dynamic 3D underground layout.' });
    }
  });

  // =========================================================================
  // 8. Vite Frontend Middleware (Dev) / Static Dist (Prod)
  // =========================================================================
  if (!IS_PROD) {
    const vite = await createViteServer({
      configFile: path.resolve(process.cwd(), 'frontend', 'vite.config.ts'),
      root: path.resolve(process.cwd(), 'frontend'),
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'frontend', 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Underground Infrastructure Digital Twin running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
