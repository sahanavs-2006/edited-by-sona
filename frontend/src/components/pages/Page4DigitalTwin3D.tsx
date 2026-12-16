import React, { useMemo, useRef, useState, useEffect } from 'react';
import {
  Layers,
  Eye,
  EyeOff,
  Box,
  ArrowLeft,
  ArrowRight,
  Activity,
  Maximize2,
  Minimize2,
  RotateCcw,
  ZoomIn,
  ZoomOut,
  Play,
  Square,
  Sliders,
  ChevronDown,
  ChevronUp,
  MapPin,
  ShieldCheck,
  AlertTriangle,
  Cpu,
  X,
  Wind,
  CircleDot,
} from 'lucide-react';
import {
  UtilityRecord,
  UTILITY_CATEGORIES,
  Dynamic3DContext,
  ManholeJunction,
} from '../../types/infrastructure';
import { UndergroundScene, CameraViewPreset } from '../three/UndergroundScene';

interface Page4DigitalTwin3DProps {
  utilities: UtilityRecord[];
  selectedUtility: UtilityRecord | null;
  onSelectUtility: (u: UtilityRecord) => void;
  selectedCorridorName: string;
  dynamicContext?: Dynamic3DContext | null;
  onReturnToMap?: () => void;
  onNavigateToConflict: () => void;
  onNavigateToUncertainty: () => void;
}

export const Page4DigitalTwin3D: React.FC<Page4DigitalTwin3DProps> = ({
  utilities,
  selectedUtility,
  onSelectUtility,
  selectedCorridorName,
  dynamicContext = null,
  onReturnToMap,
  onNavigateToConflict,
  onNavigateToUncertainty,
}) => {
  const rootRef = useRef<HTMLDivElement>(null);

  // Layer visibility toggles
  const [showSurface, setShowSurface] = useState(true);
  const [roadTransparent, setRoadTransparent] = useState(true);
  const [showWater, setShowWater] = useState(true);
  const [showDrainage, setShowDrainage] = useState(true);
  const [showElectrical, setShowElectrical] = useState(true);
  const [showGas, setShowGas] = useState(true);
  const [showManholes, setShowManholes] = useState(true);
  const [showUncertainty, setShowUncertainty] = useState(false);
  const [showFlowAnimation, setShowFlowAnimation] = useState(true);

  // 3D Camera & Navigation State
  const [viewPreset, setViewPreset] = useState<CameraViewPreset>('3d');
  const [depthCutoff, setDepthCutoff] = useState<number>(4.5);
  const [resetCameraTrigger, setResetCameraTrigger] = useState<number>(0);
  const [zoomCommand, setZoomCommand] = useState<{ id: number; delta: number } | null>(null);
  const [flyAlongRoute, setFlyAlongRoute] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  // Collapsible HUD panels so the center 3D viewport remains unobstructed
  const [controlsOpen, setControlsOpen] = useState<boolean>(true);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement && rootRef.current) {
        await rootRef.current.requestFullscreen();
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore if iframe blocks native fullscreen
    }
  };

  const activeUtil = selectedUtility || utilities[0] || null;

  const counts = useMemo(
    () => ({
      water: utilities.filter((u) => u.category === 'water').length,
      drainage: utilities.filter((u) => u.category === 'drainage').length,
      electrical: utilities.filter((u) => u.category === 'electrical').length,
      gas: utilities.filter((u) => u.category === 'gas').length,
    }),
    [utilities]
  );

  // Depth analysis stats for CAD Depth Bar Chart (inspired by reference image)
  const depthStats = useMemo(() => {
    const cats: Array<{ key: 'water' | 'electrical' | 'gas' | 'drainage'; label: string; color: string }> = [
      { key: 'water', label: 'Water', color: '#0ea5e9' },
      { key: 'electrical', label: 'Elec', color: '#ef4444' },
      { key: 'gas', label: 'Gas', color: '#f59e0b' },
      { key: 'drainage', label: 'Sewer', color: '#10b981' },
    ];
    return cats.map((c) => {
      const subset = utilities.filter((u) => u.category === c.key);
      const avg = subset.length
        ? subset.reduce((acc, u) => acc + u.nominal_depth_m, 0) / subset.length
        : 0;
      return { ...c, avgDepth: avg, count: subset.length };
    });
  }, [utilities]);

  // Derive fallback manholes when viewing one of the 5 seeded corridors directly (without map route)
  const effectiveManholes: ManholeJunction[] = useMemo(() => {
    if (dynamicContext?.manholes && dynamicContext.manholes.length > 0) {
      return dynamicContext.manholes;
    }
    const drainage = utilities.find((u) => u.category === 'drainage' && u.path_3d?.length >= 2);
    const water = utilities.find((u) => u.category === 'water' && u.path_3d?.length >= 2);
    const derived: ManholeJunction[] = [];
    if (drainage) {
      const p0 = drainage.path_3d[0];
      const pEnd = drainage.path_3d[drainage.path_3d.length - 1];
      derived.push({
        id: 'corr-mh-1',
        label: 'Sewer Inspection Manhole MH-1',
        type: 'manhole',
        category: 'drainage',
        x: (p0.x + pEnd.x) * 0.35 - 10,
        y: p0.y,
        depth_m: drainage.nominal_depth_m + 0.25,
        radius_m: 0.9,
        lat: drainage.coordinates?.[0]?.[1] || 12.9238,
        lon: drainage.coordinates?.[0]?.[0] || 77.4988,
      });
      derived.push({
        id: 'corr-mh-2',
        label: 'Sewer Inspection Manhole MH-2',
        type: 'manhole',
        category: 'drainage',
        x: (p0.x + pEnd.x) * 0.35 + 12,
        y: pEnd.y,
        depth_m: drainage.nominal_depth_m + 0.3,
        radius_m: 0.9,
        lat: drainage.coordinates?.[drainage.coordinates.length - 1]?.[1] || 12.9242,
        lon: drainage.coordinates?.[drainage.coordinates.length - 1]?.[0] || 77.4995,
      });
    }
    if (water) {
      const mid = water.path_3d[Math.floor(water.path_3d.length / 2)];
      derived.push({
        id: 'corr-vc-1',
        label: 'Water Sluice Valve Chamber',
        type: 'valve_chamber',
        category: 'water',
        x: mid.x,
        y: mid.y,
        depth_m: water.nominal_depth_m + 0.2,
        radius_m: 0.7,
        lat: water.coordinates?.[0]?.[1] || 12.9238,
        lon: water.coordinates?.[0]?.[0] || 77.4988,
      });
    }
    return derived;
  }, [dynamicContext, utilities]);

  // Data status provenance badge (Actual vs Hybrid vs Simulated / Illustrative)
  const dataStatus = useMemo(() => {
    if (dynamicContext) return dynamicContext.data_status;
    const actualCnt = utilities.filter((u) => u.data_origin_type === 'actual' || !u.is_demonstration).length;
    const simCnt = utilities.length - actualCnt;
    if (actualCnt > 0 && simCnt === 0) return 'actual' as const;
    if (actualCnt > 0 && simCnt > 0) return 'hybrid' as const;
    return 'simulated' as const;
  }, [dynamicContext, utilities]);

  const activeCoords = useMemo(() => {
    if (dynamicContext) {
      return { lat: dynamicContext.center_lat, lon: dynamicContext.center_lon };
    }
    const firstCoord = utilities[0]?.coordinates?.[0];
    if (firstCoord) return { lat: firstCoord[1], lon: firstCoord[0] };
    return { lat: 12.9238, lon: 77.4988 };
  }, [dynamicContext, utilities]);

  const selectedUtilCoord = useMemo(() => {
    if (!activeUtil?.coordinates?.length) return activeCoords;
    const mid = activeUtil.coordinates[Math.floor(activeUtil.coordinates.length / 2)];
    return { lat: mid[1], lon: mid[0] };
  }, [activeUtil, activeCoords]);

  const handleSelectUtility = (u: UtilityRecord) => {
    onSelectUtility(u);
    setInspectorOpen(true);
  };

  return (
    <div
      ref={rootRef}
      className="flex flex-col h-[calc(100vh-64px)] w-full bg-[#060c1d] text-slate-100 overflow-hidden select-none"
    >
      {/* =====================================================================
          TOP BAR: Area Title, Data Provenance Status, Camera Presets, Return to Map, Fullscreen
         ===================================================================== */}
      <div className="h-13 bg-[#091229] border-b border-slate-800 px-4 flex items-center justify-between gap-3 shrink-0 z-20">
        <div className="flex items-center gap-3 min-w-0">
          {onReturnToMap && (
            <button
              type="button"
              onClick={onReturnToMap}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-200 flex items-center gap-1.5 shrink-0 transition-colors"
              title="Return to 2D Bengaluru Map"
            >
              <ArrowLeft className="w-3.5 h-3.5 text-cyan-400" />
              <span>Return to Map</span>
            </button>
          )}

          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Box className="w-4 h-4 text-cyan-400 shrink-0" />
              <span className="text-xs font-bold text-white tracking-wide uppercase truncate">
                3D Underground Utility Digital Twin
              </span>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded border uppercase shrink-0 ${
                  dataStatus === 'actual'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-500/50'
                    : dataStatus === 'hybrid'
                    ? 'bg-sky-950 text-sky-300 border-sky-500/50'
                    : 'bg-amber-950 text-amber-300 border-amber-500/50'
                }`}
              >
                {dataStatus === 'actual'
                  ? 'Actual Government Data'
                  : dataStatus === 'hybrid'
                  ? 'Hybrid: Actual + Simulated'
                  : 'Simulated / Illustrative'}
              </span>
            </div>
            <div className="text-[11px] text-slate-400 truncate flex items-center gap-2">
              <span className="text-slate-200 font-medium truncate">{selectedCorridorName}</span>
              <span className="font-mono text-cyan-400/90 shrink-0">
                {activeCoords.lat.toFixed(4)}°N, {activeCoords.lon.toFixed(4)}°E
              </span>
            </div>
          </div>
        </div>

        {/* Camera Presets & Actions */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden xl:flex items-center bg-[#060c1d] rounded-lg p-0.5 border border-slate-800 text-[11px]">
            {(
              [
                ['3d', 'Perspective 3D'],
                ['top', 'Plan'],
                ['depth', 'Depth View'],
                ['side', 'Elevation'],
              ] as Array<[CameraViewPreset, string]>
            ).map(([preset, label]) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setFlyAlongRoute(false);
                  setViewPreset(preset);
                }}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  viewPreset === preset
                    ? 'bg-cyan-600 text-white'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setFlyAlongRoute((prev) => !prev)}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors ${
              flyAlongRoute
                ? 'bg-cyan-600 border-cyan-400 text-white'
                : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-cyan-300'
            }`}
            title="Smoothly fly camera along the underground corridor"
          >
            {flyAlongRoute ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
            <span>{flyAlongRoute ? 'Stop Tour' : 'Fly Route'}</span>
          </button>

          <div className="flex items-center bg-[#060c1d] rounded-lg border border-slate-800 p-0.5">
            <button
              type="button"
              onClick={() => setZoomCommand({ id: Date.now(), delta: -0.22 })}
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded"
              title="Zoom In"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomCommand({ id: Date.now(), delta: 0.25 })}
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded"
              title="Zoom Out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setFlyAlongRoute(false);
                setViewPreset('3d');
                setResetCameraTrigger((n) => n + 1);
              }}
              className="p-1.5 text-slate-300 hover:text-white hover:bg-slate-800 rounded"
              title="Reset Camera"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-300 hover:text-white"
            title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen 3D View'}
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            onClick={onNavigateToConflict}
            className="hidden lg:flex text-xs text-white px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 items-center gap-1.5 transition-colors font-semibold"
          >
            <span>Simulate Excavation</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* =====================================================================
          MAIN 3D VIEWPORT + UNOBSTRUCTIVE CAD OVERLAYS (NO backdrop-filter!)
         ===================================================================== */}
      <div className="relative flex-1 w-full min-h-0">
        <UndergroundScene
          utilities={utilities}
          selectedUtilityId={activeUtil?.id}
          onSelectUtility={handleSelectUtility}
          showSurface={showSurface}
          roadTransparent={roadTransparent}
          showWater={showWater}
          showDrainage={showDrainage}
          showElectrical={showElectrical}
          showGas={showGas}
          showManholes={showManholes}
          showUncertaintyEnvelopes={showUncertainty}
          showFlowAnimation={showFlowAnimation}
          viewPreset={viewPreset}
          xrayMode={false}
          depthCutoffM={depthCutoff}
          manholes={effectiveManholes}
          roadProfile={dynamicContext?.road_profile || null}
          locationSeed={dynamicContext?.location_seed || selectedCorridorName}
          resetCameraTrigger={resetCameraTrigger}
          zoomCommand={zoomCommand}
          flyAlongRoute={flyAlongRoute}
          onFlyAlongRouteEnd={() => setFlyAlongRoute(false)}
        />

        {/* CAD Blueprint Title Stamp (Top Center, pointer-events-none — matches reference image!) */}
        <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 text-center z-10 hidden md:block">
          <div className="text-sm font-bold tracking-[0.22em] text-cyan-200/90 uppercase">
            UNDERGROUND UTILITY NETWORK
          </div>
          <div className="text-[11px] font-mono tracking-[0.14em] text-slate-400 uppercase mt-0.5">
            {viewPreset === 'depth' || viewPreset === 'cross'
              ? 'CROSS-SECTION DEPTH VIEW'
              : viewPreset === 'top'
              ? 'GEOSPATIAL PLAN VIEW'
              : 'SUBSURFACE CUTAWAY DIGITAL TWIN'}{' '}
            — {selectedCorridorName.slice(0, 44)}
          </div>
        </div>

        {/* ===================================================================
            BOTTOM-LEFT CAD CONTROL & DEPTH ANALYSIS DOCK (Reference Image Inspired)
           =================================================================== */}
        <div className="absolute bottom-4 left-4 z-20 flex flex-col items-start gap-2">
          <button
            type="button"
            onClick={() => setControlsOpen((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-[#0b1530] border border-cyan-500/35 text-xs font-semibold text-cyan-200 flex items-center gap-2 shadow-lg hover:bg-[#101e42]"
          >
            <Layers className="w-3.5 h-3.5 text-cyan-400" />
            <span>Layers &amp; Depth Analysis</span>
            {controlsOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>

          {controlsOpen && (
            <div className="bg-[#091229]/95 border border-cyan-500/30 rounded-xl shadow-2xl p-3.5 flex flex-col sm:flex-row gap-4 max-w-[calc(100vw-32px)]">
              {/* Column 1: Layer Visibility Switches */}
              <div className="w-52 space-y-1.5">
                <div className="text-[10px] font-bold tracking-wider text-cyan-300 uppercase pb-1 border-b border-slate-800 flex items-center justify-between">
                  <span>Layer Visibility</span>
                  <span className="font-mono text-slate-400">{utilities.length} pipes</span>
                </div>

                {[
                  { label: `Water (${counts.water})`, on: showWater, toggle: () => setShowWater((v) => !v), dot: '#0ea5e9' },
                  { label: `Electricity (${counts.electrical})`, on: showElectrical, toggle: () => setShowElectrical((v) => !v), dot: '#ef4444' },
                  { label: `Gas (${counts.gas})`, on: showGas, toggle: () => setShowGas((v) => !v), dot: '#f59e0b' },
                  { label: `Sewer (${counts.drainage})`, on: showDrainage, toggle: () => setShowDrainage((v) => !v), dot: '#10b981' },
                ].map((row) => (
                  <button
                    key={row.label}
                    type="button"
                    onClick={row.toggle}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded-lg text-[11px] transition-colors ${
                      row.on ? 'bg-slate-800/80 text-white font-medium' : 'text-slate-500 hover:bg-slate-800/40'
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: row.dot }} />
                      <span>{row.label}</span>
                    </span>
                    {row.on ? <Eye className="w-3.5 h-3.5 text-cyan-400" /> : <EyeOff className="w-3.5 h-3.5 text-slate-600" />}
                  </button>
                ))}

                <div className="pt-1 border-t border-slate-800 space-y-1">
                  <button
                    type="button"
                    onClick={() => setShowSurface((v) => !v)}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded-lg text-[11px] ${
                      showSurface ? 'bg-slate-800/70 text-slate-200' : 'text-slate-500'
                    }`}
                  >
                    <span>Ground / Road Deck</span>
                    <span className="text-[10px] font-mono text-cyan-400">{showSurface ? 'SHOW' : 'HIDE'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRoadTransparent((v) => !v)}
                    disabled={!showSurface}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded-lg text-[11px] disabled:opacity-40 ${
                      roadTransparent ? 'bg-cyan-950/70 text-cyan-200' : 'text-slate-400 hover:bg-slate-800/50'
                    }`}
                  >
                    <span>Road Cutaway X-Ray</span>
                    <span className="text-[10px] font-mono">{roadTransparent ? 'TRANSPARENT' : 'SOLID'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowManholes((v) => !v)}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded-lg text-[11px] ${
                      showManholes ? 'bg-slate-800/70 text-slate-200' : 'text-slate-500'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <CircleDot className="w-3 h-3 text-sky-400" />
                      <span>Manholes ({effectiveManholes.length})</span>
                    </span>
                    <span className="text-[10px] font-mono">{showManholes ? 'ON' : 'OFF'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowFlowAnimation((v) => !v)}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded-lg text-[11px] ${
                      showFlowAnimation ? 'bg-slate-800/70 text-cyan-200' : 'text-slate-500'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Wind className="w-3 h-3 text-cyan-400" />
                      <span>Flow Animation</span>
                    </span>
                    <span className="text-[10px] font-mono">{showFlowAnimation ? 'ON' : 'OFF'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowUncertainty((v) => !v)}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded-lg text-[11px] ${
                      showUncertainty ? 'bg-indigo-950/80 text-indigo-300' : 'text-slate-500'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Activity className="w-3 h-3 text-indigo-400" />
                      <span>95% Uncertainty</span>
                    </span>
                    <span className="text-[10px] font-mono">{showUncertainty ? 'ON' : 'OFF'}</span>
                  </button>
                </div>
              </div>

              {/* Column 2: Depth Analysis Mini Chart + Cutaway Depth Slider (Reference Image Styled) */}
              <div className="w-48 border-t sm:border-t-0 sm:border-l border-slate-800 pt-3 sm:pt-0 sm:pl-4 flex flex-col justify-between">
                <div>
                  <div className="text-[10px] font-bold tracking-wider text-cyan-300 uppercase pb-1 border-b border-slate-800">
                    Depth Analysis (m)
                  </div>

                  {/* Live Depth Bar Chart */}
                  <div className="mt-2.5 h-24 flex items-end justify-between gap-2 px-1 border-b border-slate-800 pb-1.5">
                    {depthStats.map((d) => {
                      const pct = Math.min(100, Math.round((d.avgDepth / 3.8) * 100));
                      return (
                        <div key={d.key} className="flex-1 flex flex-col items-center gap-1 h-full justify-end">
                          <span className="text-[9px] font-mono text-slate-300">
                            {d.avgDepth > 0 ? `-${d.avgDepth.toFixed(1)}` : '—'}
                          </span>
                          <div className="w-full bg-slate-900 rounded-t h-16 flex items-end overflow-hidden border border-slate-800">
                            <div
                              className="w-full rounded-t transition-all duration-300"
                              style={{
                                height: `${Math.max(d.count > 0 ? 12 : 0, pct)}%`,
                                backgroundColor: d.color,
                              }}
                            />
                          </div>
                          <span className="text-[9px] text-slate-400">{d.label}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Cutaway Depth Cutoff Control */}
                <div className="pt-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="text-slate-300 font-medium flex items-center gap-1">
                      <Sliders className="w-3 h-3 text-cyan-400" />
                      Max Depth:
                    </span>
                    <span className="font-mono font-bold text-cyan-300">-{depthCutoff.toFixed(1)} m</span>
                  </div>
                  <input
                    type="range"
                    min="1.2"
                    max="4.5"
                    step="0.1"
                    value={depthCutoff}
                    onChange={(e) => setDepthCutoff(parseFloat(e.target.value))}
                    className="w-full accent-cyan-500 bg-slate-800 rounded cursor-pointer h-1.5"
                  />
                  <button
                    type="button"
                    onClick={onNavigateToUncertainty}
                    className="w-full mt-1 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-[10px] font-semibold text-cyan-300 border border-slate-700 transition-colors"
                  >
                    Open Uncertainty Model →
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ===================================================================
            RIGHT PANEL: Selected Utility Click Inspector (Collapsible)
           =================================================================== */}
        {activeUtil && !inspectorOpen && (
          <button
            type="button"
            onClick={() => setInspectorOpen(true)}
            className="absolute top-4 right-4 z-20 px-3 py-1.5 rounded-lg bg-[#0b1530] border border-cyan-500/40 text-xs font-semibold text-cyan-200 shadow-lg hover:bg-[#101e42]"
          >
            Inspect {activeUtil.utility_code}
          </button>
        )}

        {activeUtil && inspectorOpen && (
          <div className="absolute top-4 right-4 w-80 bg-[#091229]/95 border border-cyan-500/30 rounded-xl p-4 shadow-2xl z-20 space-y-3 max-h-[calc(100%-32px)] overflow-y-auto">
            <div className="flex items-start justify-between gap-2 pb-2.5 border-b border-slate-800">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{
                      backgroundColor: UTILITY_CATEGORIES[activeUtil.category]?.hexColor || '#38bdf8',
                    }}
                  />
                  <span className="text-xs font-mono font-bold text-white px-2 py-0.5 rounded bg-slate-800 border border-slate-700">
                    {activeUtil.utility_code}
                  </span>
                </div>
                <div className="text-xs font-semibold text-cyan-200 mt-1">
                  {activeUtil.category_name}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInspectorOpen(false)}
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-slate-800"
                title="Minimize inspector"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Explicit Provenance Badge: Actual Data vs Simulated */}
            <div
              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold flex items-center justify-between ${
                activeUtil.data_origin_type === 'actual' || !activeUtil.is_demonstration
                  ? 'bg-emerald-950/80 border-emerald-500/40 text-emerald-300'
                  : 'bg-amber-950/80 border-amber-500/40 text-amber-300'
              }`}
            >
              <span className="flex items-center gap-1.5">
                {activeUtil.data_origin_type === 'actual' || !activeUtil.is_demonstration ? (
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>
                  {activeUtil.data_origin_type === 'actual' || !activeUtil.is_demonstration
                    ? 'Actual Government Data'
                    : 'Simulated / Illustrative'}
                </span>
              </span>
              <span className="font-mono text-[10px]">{activeUtil.asce_quality_level}</span>
            </div>

            {/* Physical Metrics Grid */}
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2.5 rounded-lg bg-[#060c1d] border border-slate-800">
                <div className="text-[10px] text-slate-400">Estimated Depth</div>
                <div className="font-mono font-bold text-white text-sm mt-0.5">
                  -{activeUtil.nominal_depth_m.toFixed(2)} m
                </div>
                <div className="text-[10px] text-cyan-400 uppercase mt-0.5">
                  {activeUtil.depth_measurement_status}
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#060c1d] border border-slate-800">
                <div className="text-[10px] text-slate-400">Diameter</div>
                <div className="font-mono font-bold text-white text-sm mt-0.5">
                  {activeUtil.diameter_mm} mm
                </div>
                <div className="text-[10px] text-slate-400 truncate mt-0.5">
                  {activeUtil.material}
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#060c1d] border border-slate-800">
                <div className="text-[10px] text-slate-400">Confidence Score</div>
                <div className="font-mono font-bold text-emerald-400 text-sm mt-0.5">
                  {(activeUtil.confidence_score * 100).toFixed(0)}%
                </div>
                <div className="text-[10px] text-slate-400">{activeUtil.confidence_class} Class</div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#060c1d] border border-slate-800">
                <div className="text-[10px] text-slate-400">Location Uncertainty</div>
                <div className="font-mono font-bold text-indigo-300 text-xs mt-1">
                  H: ±{activeUtil.horizontal_uncertainty_m}m
                </div>
                <div className="font-mono font-bold text-indigo-300 text-xs">
                  V: ±{activeUtil.vertical_uncertainty_m}m
                </div>
              </div>
            </div>

            {/* ML Risk Prediction Card */}
            {activeUtil.ml_risk_prediction && (
              <div className="p-3 rounded-lg bg-[#060c1d] border border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-300 font-semibold flex items-center gap-1.5">
                    <Cpu className="w-3.5 h-3.5 text-cyan-400" />
                    ML Risk Prediction
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded font-bold text-[10px] uppercase ${
                      activeUtil.ml_risk_prediction.predicted_risk_level === 'High'
                        ? 'bg-rose-950 text-rose-300 border border-rose-500/40'
                        : activeUtil.ml_risk_prediction.predicted_risk_level === 'Medium'
                        ? 'bg-amber-950 text-amber-300 border border-amber-500/40'
                        : 'bg-emerald-950 text-emerald-300 border border-emerald-500/40'
                    }`}
                  >
                    {activeUtil.ml_risk_prediction.predicted_risk_level} (
                    {(activeUtil.ml_risk_prediction.risk_score * 100).toFixed(0)}%)
                  </span>
                </div>
                <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full ${
                      activeUtil.ml_risk_prediction.predicted_risk_level === 'High'
                        ? 'bg-rose-500'
                        : activeUtil.ml_risk_prediction.predicted_risk_level === 'Medium'
                        ? 'bg-amber-500'
                        : 'bg-emerald-500'
                    }`}
                    style={{ width: `${Math.round(activeUtil.ml_risk_prediction.risk_score * 100)}%` }}
                  />
                </div>
                <div className="text-[10px] text-slate-400 font-mono truncate">
                  {activeUtil.ml_risk_prediction.model_version}
                </div>
              </div>
            )}

            {/* Coordinates & Data Source */}
            <div className="p-2.5 rounded-lg bg-[#060c1d] border border-slate-800 text-[11px] space-y-1">
              <div className="flex items-center justify-between text-slate-300">
                <span className="flex items-center gap-1 text-slate-400">
                  <MapPin className="w-3 h-3 text-cyan-400" />
                  Coordinates:
                </span>
                <span className="font-mono text-cyan-300">
                  {selectedUtilCoord.lat.toFixed(5)}°, {selectedUtilCoord.lon.toFixed(5)}°
                </span>
              </div>
              <div className="text-slate-400 leading-snug pt-1 border-t border-slate-800/70">
                <span className="text-slate-300 font-medium">Data Source: </span>
                {activeUtil.source_department}
              </div>
              <div className="text-[10px] text-slate-500 leading-snug">
                {activeUtil.depth_estimation_source}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* =====================================================================
          BOTTOM STATUS BAR: Mode, Coordinates, Road Profile, Data Provenance
         ===================================================================== */}
      <div className="h-8 bg-[#091229] border-t border-slate-800 px-4 flex items-center justify-between text-[11px] text-slate-400 shrink-0 z-20">
        <div className="flex items-center gap-4 truncate">
          <span>
            Mode:{' '}
            <strong className="text-cyan-300">
              {flyAlongRoute
                ? 'Fly-Along Route Tour'
                : viewPreset === '3d'
                ? '3D Cutaway Perspective'
                : viewPreset === 'top'
                ? 'Geospatial Plan'
                : viewPreset === 'depth' || viewPreset === 'cross'
                ? 'Utility Depth View'
                : 'Longitudinal Elevation'}
            </strong>
          </span>
          <span className="hidden sm:inline font-mono">
            Coords: {activeCoords.lat.toFixed(5)}°N, {activeCoords.lon.toFixed(5)}°E
          </span>
          {dynamicContext?.road_profile && (
            <span className="hidden md:inline">
              Corridor: {dynamicContext.road_profile.lane_count}-Lane ({dynamicContext.road_profile.road_width_m}m) •{' '}
              {dynamicContext.road_profile.soil_type}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0 font-mono">
          {dynamicContext?.location_seed && (
            <span className="text-slate-500 hidden sm:inline">
              Seed #{dynamicContext.location_seed}
            </span>
          )}
          <span
            className={
              dataStatus === 'actual'
                ? 'text-emerald-400 font-semibold'
                : dataStatus === 'hybrid'
                ? 'text-sky-400 font-semibold'
                : 'text-amber-400 font-semibold'
            }
          >
            {dataStatus === 'actual'
              ? 'STATUS: ACTUAL DATA'
              : dataStatus === 'hybrid'
              ? `STATUS: HYBRID (${dynamicContext?.actual_count ?? 0} ACTUAL / ${dynamicContext?.simulated_count ?? 0} SIM)`
              : 'STATUS: SIMULATED / ILLUSTRATIVE'}
          </span>
        </div>
      </div>
    </div>
  );
};
