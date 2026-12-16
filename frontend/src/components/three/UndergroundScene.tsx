import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  UtilityRecord,
  UTILITY_CATEGORIES,
  ManholeJunction,
  RoadProfile,
} from '../../types/infrastructure';

export type CameraViewPreset = '3d' | 'top' | 'cross' | 'side' | 'depth';

export interface ExcavationBoxProps {
  center_x: number;
  center_y: number;
  length_m: number;
  width_m: number;
  depth_m: number;
  rotation_deg: number;
}

interface UndergroundSceneProps {
  utilities: UtilityRecord[];
  selectedUtilityId?: string | null;
  onSelectUtility?: (u: UtilityRecord) => void;
  showSurface?: boolean;
  roadTransparent?: boolean;
  showWater?: boolean;
  showDrainage?: boolean;
  showElectrical?: boolean;
  showGas?: boolean;
  showManholes?: boolean;
  showUncertaintyEnvelopes?: boolean;
  showFlowAnimation?: boolean;
  viewPreset?: CameraViewPreset;
  xrayMode?: boolean;
  depthCutoffM?: number;
  excavation?: ExcavationBoxProps | null;
  hasConflicts?: boolean;
  manholes?: ManholeJunction[];
  roadProfile?: RoadProfile | null;
  locationSeed?: string | null;
  resetCameraTrigger?: number;
  zoomCommand?: { id: number; delta: number } | null;
  flyAlongRoute?: boolean;
  onFlyAlongRouteEnd?: () => void;
}

const PIPE_VISUALS: Record<
  string,
  { core: number; glow: number; emissive: number; flow: number; flowSpeed: number }
> = {
  water: { core: 0x0ea5e9, glow: 0x38bdf8, emissive: 0x0369a1, flow: 0x7dd3fc, flowSpeed: 0.14 },
  electrical: { core: 0xef4444, glow: 0xf87171, emissive: 0xb91c1c, flow: 0xfef08a, flowSpeed: 0.34 },
  gas: { core: 0xf59e0b, glow: 0xfbbf24, emissive: 0xb45309, flow: 0xfde68a, flowSpeed: 0.22 },
  drainage: { core: 0x10b981, glow: 0x34d399, emissive: 0x047857, flow: 0x6ee7b7, flowSpeed: 0.08 },
};

/**
 * Generates a procedural canvas asphalt + blueprint texture for the road surface.
 */
function createAsphaltTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#1b2438';
    ctx.fillRect(0, 0, 512, 512);
    // Subtle mineral grain
    for (let i = 0; i < 6000; i++) {
      const x = (i * 197) % 512;
      const y = (i * 353) % 512;
      const shade = 24 + ((i * 29) % 24);
      ctx.fillStyle = `rgb(${shade}, ${shade + 8}, ${shade + 22})`;
      ctx.fillRect(x, y, 2, 2);
    }
    // Subtle CAD technical grid lines
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.12)';
    ctx.lineWidth = 1;
    for (let g = 0; g <= 512; g += 64) {
      ctx.beginPath();
      ctx.moveTo(g, 0);
      ctx.lineTo(g, 512);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, g);
      ctx.lineTo(512, g);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 2);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Builds a ribbon strip BufferGeometry following a 2D centerline between lateral offsets [offA, offB] at height yPos.
 */
function buildRibbonGeometry(
  centerline: Array<{ x: number; y: number }>,
  offA: number,
  offB: number,
  yPos: number
): THREE.BufferGeometry {
  const n = centerline.length;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Compute smoothed perpendicular normals in Three.js XZ plane (where local x -> X, local y -> -Z)
  let accLen = 0;
  for (let i = 0; i < n; i++) {
    const prev = centerline[Math.max(0, i - 1)];
    const curr = centerline[i];
    const next = centerline[Math.min(n - 1, i + 1)];
    if (i > 0) {
      accLen += Math.hypot(curr.x - prev.x, curr.y - prev.y);
    }
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;

    const ax = curr.x + nx * offA;
    const ay = curr.y + ny * offA;
    const bx = curr.x + nx * offB;
    const by = curr.y + ny * offB;

    // Three.js mapping: X = x, Y = z (height), Z = -y
    positions.push(ax, yPos, -ay);
    positions.push(bx, yPos, -by);

    const u = accLen / 12;
    uvs.push(u, 0, u, 1);

    if (i < n - 1) {
      const base = i * 2;
      indices.push(base, base + 1, base + 2);
      indices.push(base + 1, base + 3, base + 2);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function disposeObject3D(obj: THREE.Object3D) {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      mat.forEach((m) => m.dispose());
    } else if (mat) {
      mat.dispose();
    }
  });
}

interface FlowTrack {
  curve: THREE.CatmullRomCurve3;
  category: string;
  speed: number;
  particles: Array<{ mesh: THREE.Mesh; phase: number }>;
}

interface HighlightTrack {
  utilityId: string;
  haloMesh: THREE.Mesh;
  baseOpacity: number;
}

export const UndergroundScene: React.FC<UndergroundSceneProps> = ({
  utilities,
  selectedUtilityId,
  onSelectUtility,
  showSurface = true,
  roadTransparent = true,
  showWater = true,
  showDrainage = true,
  showElectrical = true,
  showGas = true,
  showManholes = true,
  showUncertaintyEnvelopes = true,
  showFlowAnimation = true,
  viewPreset = '3d',
  xrayMode = false,
  depthCutoffM = 5.0,
  excavation = null,
  hasConflicts = false,
  manholes = [],
  roadProfile = null,
  locationSeed = null,
  resetCameraTrigger = 0,
  zoomCommand = null,
  flyAlongRoute = false,
  onFlyAlongRouteEnd,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [hoverInfo, setHoverInfo] = useState<{
    x: number;
    y: number;
    utility: UtilityRecord;
  } | null>(null);

  // Refs for persistent Three.js core objects
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const dynamicGroupRef = useRef<THREE.Group | null>(null);
  const surfaceGroupRef = useRef<THREE.Group | null>(null);
  const excavationGroupRef = useRef<THREE.Group | null>(null);
  const asphaltTexRef = useRef<THREE.CanvasTexture | null>(null);

  // Interactive & animation refs (avoid re-initializing renderer on state toggles)
  const clickableMeshesRef = useRef<THREE.Mesh[]>([]);
  const flowTracksRef = useRef<FlowTrack[]>([]);
  const highlightTracksRef = useRef<HighlightTrack[]>([]);
  const roadMatRefs = useRef<Array<{ mat: THREE.MeshStandardMaterial; targetOpaque: number; targetTrans: number }>>([]);
  const routeCurveRef = useRef<THREE.CatmullRomCurve3 | null>(null);

  const onSelectRef = useRef(onSelectUtility);
  onSelectRef.current = onSelectUtility;
  const onFlyEndRef = useRef(onFlyAlongRouteEnd);
  onFlyEndRef.current = onFlyAlongRouteEnd;

  // Camera transition & cutaway reveal animation state
  const camGoalPosRef = useRef<THREE.Vector3 | null>(null);
  const camGoalTargetRef = useRef<THREE.Vector3 | null>(null);
  const cutawayProgressRef = useRef<number>(0); // 0 = opaque road, 1 = transparent cutaway revealed
  const roadTransparentRef = useRef<boolean>(roadTransparent);
  roadTransparentRef.current = roadTransparent;
  const showFlowRef = useRef<boolean>(showFlowAnimation);
  showFlowRef.current = showFlowAnimation;
  const selectedIdRef = useRef<string | null | undefined>(selectedUtilityId);
  selectedIdRef.current = selectedUtilityId;
  const flyActiveRef = useRef<boolean>(false);
  const flyProgressRef = useRef<number>(0);

  // Reusable scratch vectors (zero per-frame allocations)
  const scratchPt = useRef(new THREE.Vector3());
  const scratchTan = useRef(new THREE.Vector3());
  const scratchLook = useRef(new THREE.Vector3());
  const scratchUp = useRef(new THREE.Vector3(0, 1, 0));
  const scratchQuat = useRef(new THREE.Quaternion());
  const scratchAxisY = useRef(new THREE.Vector3(0, 1, 0));

  // Helper to compute preset camera coordinates framed to current scene extent
  const getPresetCamera = (preset: CameraViewPreset): { pos: THREE.Vector3; target: THREE.Vector3 } => {
    const span = roadProfile?.corridor_length_m ? Math.max(46, roadProfile.corridor_length_m) : 54;
    const scale = span / 54;
    if (preset === 'top') {
      return {
        pos: new THREE.Vector3(0, 42 * scale, 0.01),
        target: new THREE.Vector3(0, -1.6, 0),
      };
    }
    if (preset === 'cross' || preset === 'depth') {
      return {
        pos: new THREE.Vector3(34 * scale, 2.2, 8.5),
        target: new THREE.Vector3(0, -1.9, 0),
      };
    }
    if (preset === 'side') {
      return {
        pos: new THREE.Vector3(0, 3.5, 36 * scale),
        target: new THREE.Vector3(0, -1.8, 0),
      };
    }
    // Hero isometric cutaway 3D view matching reference image perspective
    return {
      pos: new THREE.Vector3(28 * scale, 15.5 * scale, 26 * scale),
      target: new THREE.Vector3(0, -1.7, 0),
    };
  };

  // =========================================================================
  // 1. Initialize WebGLRenderer, Scene, RoomEnvironment PBR & OrbitControls
  // =========================================================================
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 260);

    // Detect software WebGL (SwiftShader / llvmpipe) to adapt render cost ONLY
    const probeCanvas = document.createElement('canvas');
    const probeGl =
      probeCanvas.getContext('webgl2') || probeCanvas.getContext('webgl');
    let isSoftwareGl = false;
    if (probeGl) {
      const dbg = probeGl.getExtension('WEBGL_debug_renderer_info');
      const rendererStr = dbg
        ? String(probeGl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '')
        : '';
      isSoftwareGl = /SwiftShader|llvmpipe|Software|Mesa/i.test(rendererStr);
    }

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#060c1d');
    scene.fog = new THREE.FogExp2('#060c1d', 0.0085);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.25, 450);
    camera.position.set(36, 26, 34);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isSoftwareGl ? 1 : 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    // Neutral studio IBL via RoomEnvironment
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTex;
    scene.environmentIntensity = 0.72;
    pmrem.dispose();

    // Engineering CAD Lighting Rig (Key + Cool Rim + Subsurface Uplight)
    const hemi = new THREE.HemisphereLight(0xbcd7ff, 0x0b1530, 0.85);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xeef6ff, 1.45);
    keyLight.position.set(28, 42, 24);
    if (!isSoftwareGl) {
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.near = 2;
      keyLight.shadow.camera.far = 140;
      keyLight.shadow.camera.left = -45;
      keyLight.shadow.camera.right = 45;
      keyLight.shadow.camera.top = 45;
      keyLight.shadow.camera.bottom = -45;
      keyLight.shadow.bias = -0.0005;
    }
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.65);
    rimLight.position.set(-34, 16, -26);
    scene.add(rimLight);

    const underFill = new THREE.DirectionalLight(0x1d4ed8, 0.35);
    underFill.position.set(0, -18, 12);
    scene.add(underFill);

    // Blueprint ground reference grid deep below utilities (-4.6m)
    const baseGrid = new THREE.GridHelper(96, 32, 0x1e3a8a, 0x0f1e3f);
    baseGrid.position.y = -4.6;
    scene.add(baseGrid);

    // OrbitControls — user always has priority
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.075;
    controls.maxDistance = 120;
    controls.minDistance = 5.5;
    controls.maxPolarAngle = Math.PI * 0.62; // allow looking slightly upward from beneath cutaway
    controls.target.set(0, -1.7, 0);
    controls.update();
    controlsRef.current = controls;

    // Cancel any automated camera transition or route flythrough on user interaction
    const onUserControlStart = () => {
      camGoalPosRef.current = null;
      camGoalTargetRef.current = null;
      if (flyActiveRef.current) {
        flyActiveRef.current = false;
        onFlyEndRef.current?.();
      }
    };
    controls.addEventListener('start', onUserControlStart);

    // Persistent sub-groups for clean rebuild & disposal
    const surfaceGroup = new THREE.Group();
    const dynamicGroup = new THREE.Group();
    const excavationGroup = new THREE.Group();
    scene.add(surfaceGroup, dynamicGroup, excavationGroup);
    surfaceGroupRef.current = surfaceGroup;
    dynamicGroupRef.current = dynamicGroup;
    excavationGroupRef.current = excavationGroup;

    asphaltTexRef.current = createAsphaltTexture();

    // Raycasting (click + throttled pointermove)
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let downX = 0;
    let downY = 0;
    let lastHoverTime = 0;

    const onPointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };

    const onPointerUp = (e: PointerEvent) => {
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(clickableMeshesRef.current, false);
      if (hits.length > 0 && hits[0].object.userData?.utility) {
        onSelectRef.current?.(hits[0].object.userData.utility as UtilityRecord);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - lastHoverTime < 65) return;
      lastHoverTime = now;
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hits = raycaster.intersectObjects(clickableMeshesRef.current, false);
      if (hits.length > 0 && hits[0].object.userData?.utility) {
        renderer.domElement.style.cursor = 'pointer';
        setHoverInfo({
          x: e.clientX - rect.left,
          y: e.clientY - rect.top,
          utility: hits[0].object.userData.utility as UtilityRecord,
        });
      } else {
        renderer.domElement.style.cursor = 'grab';
        setHoverInfo(null);
      }
    };

    const onPointerLeave = () => setHoverInfo(null);

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerleave', onPointerLeave);

    // ResizeObserver for crisp resizing & fullscreen transitions
    const resizeObserver = new ResizeObserver(() => {
      if (!container || !rendererRef.current || !cameraRef.current) return;
      const w = Math.max(container.clientWidth, 100);
      const h = Math.max(container.clientHeight, 100);
      cameraRef.current.aspect = w / h;
      cameraRef.current.updateProjectionMatrix();
      rendererRef.current.setSize(w, h);
    });
    resizeObserver.observe(container);

    // Animation Loop (paced gently on software GL, 60fps on hardware GPU)
    let rafId = 0;
    let timerId = 0;
    let disposed = false;
    let lastTime = performance.now();
    let elapsed = 0;

    const tick = (now: number) => {
      if (disposed) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      elapsed += dt;

      // 1. Animated road cutaway transparency transition
      const targetReveal = roadTransparentRef.current ? 1 : 0;
      cutawayProgressRef.current = THREE.MathUtils.damp(cutawayProgressRef.current, targetReveal, 3.2, dt);
      const rev = cutawayProgressRef.current;
      for (const item of roadMatRefs.current) {
        item.mat.opacity = THREE.MathUtils.lerp(item.targetOpaque, item.targetTrans, rev);
      }

      // 2. Smooth Fly-Along-Route camera tour
      if (flyActiveRef.current && routeCurveRef.current) {
        flyProgressRef.current += dt * 0.095;
        if (flyProgressRef.current >= 1.0) {
          flyActiveRef.current = false;
          flyProgressRef.current = 0;
          onFlyEndRef.current?.();
        } else {
          const t = flyProgressRef.current;
          routeCurveRef.current.getPointAt(t, scratchPt.current);
          routeCurveRef.current.getTangentAt(t, scratchTan.current);
          const lookT = Math.min(1, t + 0.14);
          routeCurveRef.current.getPointAt(lookT, scratchLook.current);

          // Offset camera slightly above & to the right of centerline looking into the subsurface pipes
          const camX = scratchPt.current.x - scratchTan.current.z * 7.5;
          const camY = 5.4;
          const camZ = scratchPt.current.z + scratchTan.current.x * 7.5;

          camera.position.x = THREE.MathUtils.damp(camera.position.x, camX, 4.0, dt);
          camera.position.y = THREE.MathUtils.damp(camera.position.y, camY, 4.0, dt);
          camera.position.z = THREE.MathUtils.damp(camera.position.z, camZ, 4.0, dt);

          controls.target.x = THREE.MathUtils.damp(controls.target.x, scratchLook.current.x, 4.5, dt);
          controls.target.y = THREE.MathUtils.damp(controls.target.y, -1.85, 4.5, dt);
          controls.target.z = THREE.MathUtils.damp(controls.target.z, scratchLook.current.z, 4.5, dt);
        }
      } else if (camGoalPosRef.current && camGoalTargetRef.current) {
        // 3. Smooth damped camera preset / entry transition
        camera.position.x = THREE.MathUtils.damp(camera.position.x, camGoalPosRef.current.x, 5.2, dt);
        camera.position.y = THREE.MathUtils.damp(camera.position.y, camGoalPosRef.current.y, 5.2, dt);
        camera.position.z = THREE.MathUtils.damp(camera.position.z, camGoalPosRef.current.z, 5.2, dt);

        controls.target.x = THREE.MathUtils.damp(controls.target.x, camGoalTargetRef.current.x, 5.2, dt);
        controls.target.y = THREE.MathUtils.damp(controls.target.y, camGoalTargetRef.current.y, 5.2, dt);
        controls.target.z = THREE.MathUtils.damp(controls.target.z, camGoalTargetRef.current.z, 5.2, dt);

        if (
          camera.position.distanceTo(camGoalPosRef.current) < 0.08 &&
          controls.target.distanceTo(camGoalTargetRef.current) < 0.05
        ) {
          camGoalPosRef.current = null;
          camGoalTargetRef.current = null;
        }
      }

      controls.update();

      // 4. Optional animated flow indicators along continuous curves
      const flowOn = showFlowRef.current;
      for (const track of flowTracksRef.current) {
        for (const p of track.particles) {
          p.mesh.visible = flowOn;
          if (!flowOn) continue;
          const u = (p.phase + elapsed * track.speed) % 1.0;
          track.curve.getPointAt(u, scratchPt.current);
          track.curve.getTangentAt(u, scratchTan.current);
          p.mesh.position.copy(scratchPt.current);
          scratchQuat.current.setFromUnitVectors(scratchAxisY.current, scratchTan.current.normalize());
          p.mesh.quaternion.copy(scratchQuat.current);
        }
      }

      // 5. Animated highlighting of selected utility network
      const pulse = 0.5 + 0.5 * Math.sin(elapsed * 4.2);
      const selId = selectedIdRef.current;
      for (const h of highlightTracksRef.current) {
        const mat = h.haloMesh.material as THREE.MeshBasicMaterial;
        if (h.utilityId === selId) {
          mat.opacity = 0.28 + pulse * 0.28;
          h.haloMesh.visible = true;
        } else {
          mat.opacity = h.baseOpacity;
          h.haloMesh.visible = h.baseOpacity > 0.01;
        }
      }

      renderer.render(scene, camera);

      if (isSoftwareGl) {
        timerId = window.setTimeout(() => {
          rafId = requestAnimationFrame(tick);
        }, 48);
      } else {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      clearTimeout(timerId);
      resizeObserver.disconnect();
      controls.removeEventListener('start', onUserControlStart);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerleave', onPointerLeave);
      controls.dispose();
      disposeObject3D(surfaceGroup);
      disposeObject3D(dynamicGroup);
      disposeObject3D(excavationGroup);
      asphaltTexRef.current?.dispose();
      envTex.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === container) {
        container.removeChild(renderer.domElement);
      }
    };
  }, []);

  // =========================================================================
  // 2. Build Dynamic Road Surface & Cutaway Architectural Deck
  // =========================================================================
  useEffect(() => {
    const group = surfaceGroupRef.current;
    if (!group) return;

    disposeObject3D(group);
    group.clear();
    roadMatRefs.current = [];
    routeCurveRef.current = null;

    if (!showSurface) return;

    const centerline: Array<{ x: number; y: number }> =
      roadProfile?.road_centerline && roadProfile.road_centerline.length >= 2
        ? roadProfile.road_centerline
        : [
            { x: -30, y: 0 },
            { x: -15, y: 0 },
            { x: 0, y: 0 },
            { x: 15, y: 0 },
            { x: 30, y: 0 },
          ];

    // Store smooth 3D centerline curve for Fly-Along-Route tour
    routeCurveRef.current = new THREE.CatmullRomCurve3(
      centerline.map((pt) => new THREE.Vector3(pt.x, 0, -pt.y))
    );

    const roadW = roadProfile?.road_width_m ?? 14.0;
    const swW = roadProfile?.sidewalk_width_m ?? 3.0;
    const halfRoad = roadW / 2;
    const outerHalf = halfRoad + swW;
    const soilWing = outerHalf + 5.5;

    // Main asphalt road deck
    const roadGeo = buildRibbonGeometry(centerline, -halfRoad, halfRoad, 0.02);
    const roadMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      map: asphaltTexRef.current || undefined,
      roughness: 0.78,
      metalness: 0.14,
      transparent: true,
      opacity: roadTransparent ? 0.36 : 0.92,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const roadMesh = new THREE.Mesh(roadGeo, roadMat);
    roadMesh.receiveShadow = true;
    group.add(roadMesh);
    roadMatRefs.current.push({ mat: roadMat, targetOpaque: 0.92, targetTrans: 0.34 });

    // Subtle CAD wireframe grid over the road deck (matches reference image look)
    const roadWireGeo = new THREE.WireframeGeometry(roadGeo);
    const roadWireMat = new THREE.LineBasicMaterial({
      color: 0x60a5fa,
      transparent: true,
      opacity: 0.16,
    });
    group.add(new THREE.LineSegments(roadWireGeo, roadWireMat));

    // Left & Right Elevated Sidewalk / Utility Berm Decks (translucent blueprint glass look)
    for (const side of [-1, 1]) {
      const swA = side < 0 ? -outerHalf : halfRoad;
      const swB = side < 0 ? -halfRoad : outerHalf;
      const swGeo = buildRibbonGeometry(centerline, swA, swB, 0.16);
      const swMat = new THREE.MeshStandardMaterial({
        color: 0x475569,
        roughness: 0.5,
        metalness: 0.25,
        transparent: true,
        opacity: roadTransparent ? 0.22 : 0.76,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      group.add(new THREE.Mesh(swGeo, swMat));
      roadMatRefs.current.push({ mat: swMat, targetOpaque: 0.76, targetTrans: 0.22 });

      const swWire = new THREE.LineSegments(
        new THREE.WireframeGeometry(swGeo),
        new THREE.LineBasicMaterial({ color: 0x93c5fd, transparent: true, opacity: 0.24 })
      );
      group.add(swWire);

      // Outer surrounding ground shoulder wing (very translucent architectural apron)
      const wingA = side < 0 ? -soilWing : outerHalf;
      const wingB = side < 0 ? -outerHalf : soilWing;
      const wingGeo = buildRibbonGeometry(centerline, wingA, wingB, 0.12);
      const wingMat = new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        roughness: 0.9,
        metalness: 0.05,
        transparent: true,
        opacity: roadTransparent ? 0.12 : 0.48,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      group.add(new THREE.Mesh(wingGeo, wingMat));
      roadMatRefs.current.push({ mat: wingMat, targetOpaque: 0.48, targetTrans: 0.12 });

      // Crisp bright curb edge lines
      const curbPts = centerline.map((pt, idx) => {
        const prev = centerline[Math.max(0, idx - 1)];
        const next = centerline[Math.min(centerline.length - 1, idx + 1)];
        const dx = next.x - prev.x;
        const dy = next.y - prev.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        return new THREE.Vector3(pt.x + nx * (side * halfRoad), 0.18, -(pt.y + ny * (side * halfRoad)));
      });
      const curbLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(curbPts),
        new THREE.LineBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.65 })
      );
      group.add(curbLine);
    }

    // Centerline lane markings (dashed white/cyan stripes or median strip)
    if (roadProfile?.has_median) {
      const medGeo = buildRibbonGeometry(centerline, -0.45, 0.45, 0.14);
      const medMat = new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0284c7,
        emissiveIntensity: 0.25,
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
      });
      group.add(new THREE.Mesh(medGeo, medMat));
    } else {
      for (let i = 0; i < centerline.length - 1; i += 2) {
        const seg = [centerline[i], centerline[i + 1]];
        const dashGeo = buildRibbonGeometry(seg, -0.14, 0.14, 0.06);
        const dashMat = new THREE.MeshBasicMaterial({
          color: 0xe2e8f0,
          transparent: true,
          opacity: 0.62,
          depthWrite: false,
        });
        group.add(new THREE.Mesh(dashGeo, dashMat));
      }
    }

    // Cross-section subsurface cutaway vertical corner depth guides (-0m to -4.2m)
    const endIndices = [0, centerline.length - 1];
    for (const idx of endIndices) {
      const pt = centerline[idx];
      const prev = centerline[Math.max(0, idx - 1)];
      const next = centerline[Math.min(centerline.length - 1, idx + 1)];
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;

      for (const side of [-1, 1]) {
        const px = pt.x + nx * (side * outerHalf);
        const pz = -(pt.y + ny * (side * outerHalf));
        const vertPts = [
          new THREE.Vector3(px, 0.14, pz),
          new THREE.Vector3(px, -4.2, pz),
        ];
        group.add(
          new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(vertPts),
            new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.3 })
          )
        );
      }

      // Cross-section horizon frame at -4.2m
      const botPts = [
        new THREE.Vector3(pt.x - nx * outerHalf, -4.2, -(pt.y - ny * outerHalf)),
        new THREE.Vector3(pt.x + nx * outerHalf, -4.2, -(pt.y + ny * outerHalf)),
      ];
      group.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(botPts),
          new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.25 })
        )
      );
    }
  }, [showSurface, roadProfile, locationSeed]);

  // Trigger animated cutaway reveal & smooth entry glide whenever location/seed changes!
  useEffect(() => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    if (!cam || !ctrl) return;

    // Start from high street-level overview & opaque road, then glide down + fade road into cutaway!
    cutawayProgressRef.current = 0;
    const hero = getPresetCamera(viewPreset);
    cam.position.set(hero.pos.x * 1.25, hero.pos.y * 1.55, hero.pos.z * 1.25);
    ctrl.target.set(0, 0, 0);
    ctrl.update();

    camGoalPosRef.current = hero.pos.clone();
    camGoalTargetRef.current = hero.target.clone();
  }, [locationSeed]);

  // =========================================================================
  // 3. Build Continuous Smooth 3D Pipelines, Manholes, Uncertainty Envelopes & Flow Particles
  // =========================================================================
  useEffect(() => {
    const group = dynamicGroupRef.current;
    if (!group) return;

    disposeObject3D(group);
    group.clear();
    clickableMeshesRef.current = [];
    flowTracksRef.current = [];
    highlightTracksRef.current = [];

    const visibleUtils = utilities.filter((u) => {
      if (u.category === 'water' && !showWater) return false;
      if (u.category === 'drainage' && !showDrainage) return false;
      if (u.category === 'electrical' && !showElectrical) return false;
      if (u.category === 'gas' && !showGas) return false;
      if (u.nominal_depth_m > depthCutoffM) return false;
      return true;
    });

    for (const u of visibleUtils) {
      if (!u.path_3d || u.path_3d.length < 2) continue;

      const pts = u.path_3d.map((p) => new THREE.Vector3(p.x, p.z, -p.y));
      // Filter duplicate consecutive points so CatmullRomCurve3 never generates NaN tangents
      const cleanPts: THREE.Vector3[] = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        if (pts[i].distanceTo(cleanPts[cleanPts.length - 1]) > 0.05) {
          cleanPts.push(pts[i]);
        }
      }
      if (cleanPts.length < 2) continue;

      const curve = new THREE.CatmullRomCurve3(cleanPts, false, 'catmullrom', 0.45);
      const vis = PIPE_VISUALS[u.category] || PIPE_VISUALS.water;
      const pipeRadius = Math.max(0.14, Math.min(0.62, (u.diameter_mm / 1000) * 0.72));
      const tubularSegments = Math.min(96, Math.max(28, cleanPts.length * 5));

      // 1. Continuous Core 3D Cylindrical Pipeline (TubeGeometry)
      const coreGeo = new THREE.TubeGeometry(curve, tubularSegments, pipeRadius, 18, false);
      const coreMat = new THREE.MeshPhysicalMaterial({
        color: vis.core,
        emissive: vis.emissive,
        emissiveIntensity: u.id === selectedUtilityId ? 0.85 : 0.35,
        roughness: 0.24,
        metalness: 0.48,
        clearcoat: 0.45,
        clearcoatRoughness: 0.2,
        transparent: xrayMode,
        opacity: xrayMode ? 0.65 : 1.0,
      });
      const coreMesh = new THREE.Mesh(coreGeo, coreMat);
      coreMesh.castShadow = true;
      coreMesh.userData = { utility: u };
      group.add(coreMesh);
      clickableMeshesRef.current.push(coreMesh);

      // 2. Glowing CAD Outer Sheath / Selection Highlight Sleeve (matches luminous reference pipes)
      const haloGeo = new THREE.TubeGeometry(curve, tubularSegments, pipeRadius * 1.38, 14, false);
      const baseHaloOpacity = u.id === selectedUtilityId ? 0.34 : 0.14;
      const haloMat = new THREE.MeshBasicMaterial({
        color: vis.glow,
        transparent: true,
        opacity: baseHaloOpacity,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const haloMesh = new THREE.Mesh(haloGeo, haloMat);
      group.add(haloMesh);
      highlightTracksRef.current.push({
        utilityId: u.id,
        haloMesh,
        baseOpacity: 0.13,
      });

      // 3. Clean Rounded End Caps & Flanged Pipe End Rings (reference image detail!)
      const endEndpoints = [
        { pt: curve.getPointAt(0), tan: curve.getTangentAt(0) },
        { pt: curve.getPointAt(1), tan: curve.getTangentAt(1) },
      ];
      for (const ep of endEndpoints) {
        const ringGeo = new THREE.TorusGeometry(pipeRadius * 1.08, Math.max(0.035, pipeRadius * 0.14), 10, 20);
        const ringMat = new THREE.MeshStandardMaterial({
          color: vis.glow,
          emissive: vis.glow,
          emissiveIntensity: 0.7,
          roughness: 0.2,
          metalness: 0.6,
        });
        const ringMesh = new THREE.Mesh(ringGeo, ringMat);
        ringMesh.position.copy(ep.pt);
        const q = new THREE.Quaternion().setFromUnitVectors(
          new THREE.Vector3(0, 0, 1),
          ep.tan.clone().normalize()
        );
        ringMesh.quaternion.copy(q);
        group.add(ringMesh);

        // Rounded inner plug cap
        const capGeo = new THREE.SphereGeometry(pipeRadius * 0.96, 12, 10);
        const capMat = new THREE.MeshStandardMaterial({
          color: vis.core,
          emissive: vis.emissive,
          emissiveIntensity: 0.45,
          roughness: 0.25,
          metalness: 0.5,
        });
        const capMesh = new THREE.Mesh(capGeo, capMat);
        capMesh.position.copy(ep.pt);
        group.add(capMesh);
      }

      // 4. Pipe Coupler Rings spaced smoothly along long trunks
      const couplerCount = u.is_branch ? 1 : 3;
      for (let c = 1; c <= couplerCount; c++) {
        const t = c / (couplerCount + 1);
        const pt = curve.getPointAt(t);
        const tan = curve.getTangentAt(t);
        const collarGeo = new THREE.CylinderGeometry(pipeRadius * 1.18, pipeRadius * 1.18, 0.28, 16);
        const collarMat = new THREE.MeshStandardMaterial({
          color: 0xcbd5e1,
          emissive: vis.emissive,
          emissiveIntensity: 0.2,
          roughness: 0.35,
          metalness: 0.72,
        });
        const collar = new THREE.Mesh(collarGeo, collarMat);
        collar.position.copy(pt);
        collar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tan.clone().normalize());
        group.add(collar);
      }

      // 5. 95% ASCE Uncertainty Envelope Tube
      if (showUncertaintyEnvelopes) {
        const uncRadius = pipeRadius + Math.min(0.85, Math.max(0.18, u.horizontal_uncertainty_m * 0.42));
        const envGeo = new THREE.TubeGeometry(curve, Math.max(20, Math.floor(tubularSegments * 0.5)), uncRadius, 12, false);
        const envMat = new THREE.MeshBasicMaterial({
          color: 0x6366f1,
          transparent: true,
          opacity: u.id === selectedUtilityId ? 0.22 : 0.08,
          wireframe: true,
          depthWrite: false,
        });
        group.add(new THREE.Mesh(envGeo, envMat));
      }

      // 6. Animated Flow Indicator Capsules inside / along pipe
      const particleCount = u.is_branch ? 3 : 6;
      const particles: Array<{ mesh: THREE.Mesh; phase: number }> = [];
      const pulseGeo = new THREE.CapsuleGeometry(
        Math.max(0.06, pipeRadius * 0.42),
        Math.max(0.45, pipeRadius * 2.2),
        6,
        10
      );
      const pulseMat = new THREE.MeshBasicMaterial({
        color: vis.flow,
        transparent: true,
        opacity: 0.92,
      });

      for (let p = 0; p < particleCount; p++) {
        const pMesh = new THREE.Mesh(pulseGeo, pulseMat);
        pMesh.visible = showFlowAnimation;
        group.add(pMesh);
        particles.push({ mesh: pMesh, phase: p / particleCount });
      }
      flowTracksRef.current.push({
        curve,
        category: u.category,
        speed: vis.flowSpeed,
        particles,
      });
    }

    // =========================================================================
    // Composite Manholes, Inspection Chambers & Valve Junctions (Reference Image Style!)
    // =========================================================================
    if (showManholes && manholes.length > 0) {
      for (const mh of manholes) {
        if (mh.depth_m > depthCutoffM + 0.6) continue;
        if (mh.category === 'water' && !showWater) continue;
        if (mh.category === 'drainage' && !showDrainage) continue;
        if (mh.category === 'electrical' && !showElectrical) continue;
        if (mh.category === 'gas' && !showGas) continue;

        const mhGroup = new THREE.Group();
        const vis = PIPE_VISUALS[mh.category] || PIPE_VISUALS.drainage;
        const shaftH = Math.max(0.9, mh.depth_m);
        const radius = mh.radius_m || 0.85;
        const worldX = mh.x;
        const worldZ = -mh.y;

        // Translucent vertical cylindrical inspection vault
        const shaftGeo = new THREE.CylinderGeometry(radius * 0.85, radius, shaftH, 20, 4, true);
        const shaftMat = new THREE.MeshStandardMaterial({
          color: 0x94a3b8,
          emissive: vis.emissive,
          emissiveIntensity: 0.15,
          roughness: 0.6,
          metalness: 0.25,
          transparent: true,
          opacity: 0.24,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const shaftMesh = new THREE.Mesh(shaftGeo, shaftMat);
        shaftMesh.position.set(worldX, -shaftH / 2 + 0.14, worldZ);
        mhGroup.add(shaftMesh);

        // Crisp blueprint wireframe rings along shaft (iconic detail from reference image!)
        const shaftWire = new THREE.LineSegments(
          new THREE.WireframeGeometry(shaftGeo),
          new THREE.LineBasicMaterial({
            color: 0x93c5fd,
            transparent: true,
            opacity: 0.42,
          })
        );
        shaftWire.position.copy(shaftMesh.position);
        mhGroup.add(shaftWire);

        // Cast-iron manhole rim & lid flush with road surface
        const rimGeo = new THREE.TorusGeometry(radius * 0.86, 0.08, 10, 24);
        const rimMat = new THREE.MeshStandardMaterial({
          color: 0xcbd5e1,
          roughness: 0.35,
          metalness: 0.82,
        });
        const rimMesh = new THREE.Mesh(rimGeo, rimMat);
        rimMesh.rotation.x = Math.PI / 2;
        rimMesh.position.set(worldX, 0.17, worldZ);
        mhGroup.add(rimMesh);

        const lidGeo = new THREE.CylinderGeometry(radius * 0.82, radius * 0.82, 0.08, 22);
        const lidMat = new THREE.MeshStandardMaterial({
          color: 0x334155,
          roughness: 0.45,
          metalness: 0.72,
        });
        const lidMesh = new THREE.Mesh(lidGeo, lidMat);
        lidMesh.position.set(worldX, 0.15, worldZ);
        mhGroup.add(lidMesh);

        // Luminous bottom junction chamber ring connecting cleanly into the conduit
        const baseRingGeo = new THREE.TorusGeometry(radius * 1.02, 0.07, 10, 24);
        const baseRingMat = new THREE.MeshBasicMaterial({
          color: vis.glow,
          transparent: true,
          opacity: 0.85,
        });
        const baseRing = new THREE.Mesh(baseRingGeo, baseRingMat);
        baseRing.rotation.x = Math.PI / 2;
        baseRing.position.set(worldX, -shaftH + 0.18, worldZ);
        mhGroup.add(baseRing);

        group.add(mhGroup);
      }
    }
  }, [
    utilities,
    selectedUtilityId,
    showWater,
    showDrainage,
    showElectrical,
    showGas,
    showManholes,
    showUncertaintyEnvelopes,
    xrayMode,
    depthCutoffM,
    manholes,
  ]);

  // =========================================================================
  // 4. Excavation Trench Box (for Page 6 Excavation Simulator backwards compat)
  // =========================================================================
  useEffect(() => {
    const group = excavationGroupRef.current;
    if (!group) return;
    disposeObject3D(group);
    group.clear();

    if (!excavation) return;

    const { center_x, center_y, length_m, width_m, depth_m, rotation_deg } = excavation;
    const boxGeo = new THREE.BoxGeometry(length_m, depth_m, width_m);
    const boxColor = hasConflicts ? 0xef4444 : 0x38bdf8;
    const boxMat = new THREE.MeshStandardMaterial({
      color: boxColor,
      emissive: boxColor,
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
    });
    const boxMesh = new THREE.Mesh(boxGeo, boxMat);
    boxMesh.position.set(center_x, -depth_m / 2, -center_y);
    boxMesh.rotation.y = -(rotation_deg * Math.PI) / 180;
    group.add(boxMesh);

    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(boxGeo),
      new THREE.LineBasicMaterial({ color: hasConflicts ? 0xfca5a5 : 0x7dd3fc })
    );
    edges.position.copy(boxMesh.position);
    edges.rotation.copy(boxMesh.rotation);
    group.add(edges);
  }, [excavation, hasConflicts]);

  // =========================================================================
  // 5. Camera Preset Transitions, Reset, Zoom In/Out & Fly-Along-Route
  // =========================================================================
  useEffect(() => {
    const goal = getPresetCamera(viewPreset);
    camGoalPosRef.current = goal.pos;
    camGoalTargetRef.current = goal.target;
  }, [viewPreset, resetCameraTrigger]);

  useEffect(() => {
    if (!zoomCommand || !cameraRef.current || !controlsRef.current) return;
    const cam = cameraRef.current;
    const target = controlsRef.current.target;
    const dir = cam.position.clone().sub(target);
    const currentDist = dir.length();
    const nextDist = Math.max(6.5, Math.min(95, currentDist * (1 + zoomCommand.delta)));
    dir.normalize().multiplyScalar(nextDist);
    camGoalPosRef.current = target.clone().add(dir);
    camGoalTargetRef.current = target.clone();
  }, [zoomCommand]);

  useEffect(() => {
    flyActiveRef.current = Boolean(flyAlongRoute);
    if (flyAlongRoute) {
      flyProgressRef.current = 0;
      camGoalPosRef.current = null;
      camGoalTargetRef.current = null;
    }
  }, [flyAlongRoute]);

  return (
    <div ref={containerRef} className="relative w-full h-full overflow-hidden bg-[#060c1d]">
      {/* Solid-background hover tooltip (no backdrop-filter over WebGL!) */}
      {hoverInfo && (
        <div
          className="pointer-events-none absolute z-30 bg-[#0b132b] border border-cyan-500/40 rounded-lg px-3 py-2 shadow-xl text-xs text-slate-100 max-w-[240px]"
          style={{
            left: Math.min(hoverInfo.x + 14, (containerRef.current?.clientWidth || 800) - 250),
            top: Math.max(12, hoverInfo.y - 68),
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono font-bold text-white">{hoverInfo.utility.utility_code}</span>
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{
                backgroundColor:
                  UTILITY_CATEGORIES[hoverInfo.utility.category]?.hexColor || '#38bdf8',
              }}
            />
          </div>
          <div className="text-[11px] text-cyan-300 font-medium">
            {hoverInfo.utility.category_name}
          </div>
          <div className="text-[10px] text-slate-300 mt-1 flex items-center justify-between">
            <span>Depth: -{hoverInfo.utility.nominal_depth_m.toFixed(2)} m</span>
            <span>Ø {hoverInfo.utility.diameter_mm} mm</span>
          </div>
          <div className="text-[10px] text-slate-400 mt-0.5">
            {hoverInfo.utility.data_origin_type === 'actual'
              ? 'Actual Government Data'
              : 'Simulated / Illustrative'}
            {' • Click to inspect'}
          </div>
        </div>
      )}
    </div>
  );
};
