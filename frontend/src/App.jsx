import React, { useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls, PerspectiveCamera } from "@react-three/drei";
import * as THREE from "three";

const DEFAULT_CITY = "Santa Cruz, CA";
const DEFAULT_CENTER = { lat: 36.9741, lng: -122.0308 };
const DISPATCH_API_BASE = import.meta.env.VITE_DISPATCH_API_URL || "http://localhost:8000";
const METERS_PER_DEG_LAT = 111_320;
const BUILDING_CACHE_MS = 24 * 60 * 60 * 1000;
const GEO_CACHE_MS = 14 * 24 * 60 * 60 * 1000;
const ROUTE_CACHE_MS = 6 * 60 * 60 * 1000;
const POLICY_CACHE_MS = 24 * 60 * 60 * 1000;

function getCache(key, maxAgeMs) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.ts || Date.now() - parsed.ts > maxAgeMs) return null;
    return parsed.value;
  } catch {
    return null;
  }
}

function setCache(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), value }));
  } catch {
    // no-op: storage unavailable
  }
}

function llToLocal(lng, lat, center) {
  const metersPerDegLng = Math.cos((center.lat * Math.PI) / 180) * 111_320;
  return {
    x: (lng - center.lng) * metersPerDegLng,
    z: -(lat - center.lat) * METERS_PER_DEG_LAT,
  };
}

function polygonArea2D(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const q = points[(i + 1) % points.length];
    area += p.x * q.z - q.x * p.z;
  }
  return Math.abs(area) / 2;
}

function parseOverpassGeometry(data, center) {
  const elements = data?.elements || [];
  const nodeMap = new Map();
  const buildings = [];
  const roads = [];

  for (const el of elements) {
    if (el.type === "node") nodeMap.set(el.id, { lng: el.lon, lat: el.lat });
  }

  for (const el of elements) {
    if (el.type !== "way" || !el.tags?.building || !Array.isArray(el.nodes)) continue;
    const coords = el.nodes.map((nid) => nodeMap.get(nid)).filter(Boolean);
    if (coords.length < 4) continue;

    const local = coords.map((c) => llToLocal(c.lng, c.lat, center));
    const xs = local.map((p) => p.x);
    const zs = local.map((p) => p.z);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minZ = Math.min(...zs);
    const maxZ = Math.max(...zs);

    const rawWidth = Math.max(5, maxX - minX);
    const rawDepth = Math.max(5, maxZ - minZ);
    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;
    const bboxArea = rawWidth * rawDepth;
    const polyArea = polygonArea2D(local);
    const fillRatio = Math.max(0.14, Math.min(1, bboxArea > 0 ? polyArea / bboxArea : 0.2));
    const shrink = Math.max(0.42, Math.min(0.84, Math.sqrt(fillRatio) * 0.82));
    const width = Math.max(3.8, rawWidth * shrink);
    const depth = Math.max(3.8, rawDepth * shrink);

    const rawHeight = parseFloat(String(el.tags.height || "").replace(/[^\d.]/g, ""));
    const levels = parseFloat(el.tags["building:levels"] || "0");
    const meters = Number.isFinite(rawHeight)
      ? rawHeight
      : Number.isFinite(levels) && levels > 0
        ? levels * 3.8
        : 18;
    const boostedHeight = Math.min(180, Math.max(14, meters * 2.1));

    buildings.push({
      centerX,
      centerZ,
      width,
      depth,
      height: boostedHeight,
      kind: el.tags.building || "building",
      area: polyArea,
    });
  }

  for (const el of elements) {
    if (el.type !== "way" || !el.tags?.highway || !Array.isArray(el.nodes)) continue;
    const coords = el.nodes.map((nid) => nodeMap.get(nid)).filter(Boolean);
    if (coords.length < 2) continue;
    const points = coords.map((c) => {
      const p = llToLocal(c.lng, c.lat, center);
      return new THREE.Vector3(p.x, 0.08, p.z);
    });
    const validPoints = points.filter(
      (p) => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
    );
    if (validPoints.length < 2) continue;

    // Drop degenerate segments that can break typed array allocation in line geometry.
    const first = validPoints[0];
    const last = validPoints[validPoints.length - 1];
    const dx = last.x - first.x;
    const dz = last.z - first.z;
    const span = Math.hypot(dx, dz);
    if (!Number.isFinite(span) || span < 1.0) continue;

    roads.push({
      points: validPoints,
      kind: el.tags.highway,
    });
  }

  // Keep scene responsive and prevent dense building overlap.
  const dedupByCell = new Map();
  for (const b of buildings) {
    const cx = Math.round(b.centerX / 20);
    const cz = Math.round(b.centerZ / 20);
    const key = `${cx}:${cz}`;
    const current = dedupByCell.get(key);
    if (!current || b.height > current.height) dedupByCell.set(key, b);
  }
  const spacedBuildings = [];
  const sortedBuildings = Array.from(dedupByCell.values()).sort((a, b) => (b.area || 0) - (a.area || 0));
  for (const b of sortedBuildings) {
    const minX = b.centerX - b.width / 2 - 6;
    const maxX = b.centerX + b.width / 2 + 6;
    const minZ = b.centerZ - b.depth / 2 - 6;
    const maxZ = b.centerZ + b.depth / 2 + 6;
    const collides = spacedBuildings.some((s) => {
      const sMinX = s.centerX - s.width / 2 - 6;
      const sMaxX = s.centerX + s.width / 2 + 6;
      const sMinZ = s.centerZ - s.depth / 2 - 6;
      const sMaxZ = s.centerZ + s.depth / 2 + 6;
      return !(maxX < sMinX || minX > sMaxX || maxZ < sMinZ || minZ > sMaxZ);
    });
    if (!collides) spacedBuildings.push(b);
  }
  spacedBuildings.sort((a, b) => (a.centerX ** 2 + a.centerZ ** 2) - (b.centerX ** 2 + b.centerZ ** 2));
  roads.sort((a, b) => {
    const pa = a.points[0];
    const pb = b.points[0];
    return pa.x ** 2 + pa.z ** 2 - (pb.x ** 2 + pb.z ** 2);
  });

  return {
    buildings: spacedBuildings.slice(0, 650),
    roads: roads.slice(0, 550),
  };
}

function BuildingMesh({ centerX, centerZ, width, depth, height, kind }) {
  const color = useMemo(() => {
    if (kind.includes("commercial") || height > 90) return "#7ea6c7";
    if (kind.includes("industrial")) return "#607d98";
    return "#5d7f9f";
  }, [kind, height]);
  return (
    <mesh position={[centerX, height / 2, centerZ]}>
      <boxGeometry args={[width, height, depth]} />
      <meshStandardMaterial color={color} metalness={0.14} roughness={0.68} />
    </mesh>
  );
}

function DistressMarker({ position }) {
  const ref = useRef(null);
  useFrame(({ clock }) => {
    if (!ref.current) return;
    const s = 1 + Math.sin(clock.getElapsedTime() * 4) * 0.18;
    ref.current.scale.setScalar(s);
  });
  return (
    <group position={[position.x, 3.5, position.z]}>
      <mesh ref={ref}>
        <sphereGeometry args={[2.2, 20, 20]} />
        <meshStandardMaterial emissive="#ff3d3d" color="#ff4f4f" emissiveIntensity={1.6} />
      </mesh>
      <pointLight color="#ff4d4d" intensity={28} distance={46} />
    </group>
  );
}

function quadPoint(a, b, c, t) {
  const u = 1 - t;
  return new THREE.Vector3(
    u * u * a.x + 2 * u * t * b.x + t * t * c.x,
    1.2,
    u * u * a.z + 2 * u * t * b.z + t * t * c.z
  );
}

function sampleRoute(start, control, end, n = 50) {
  const pts = [];
  for (let i = 0; i <= n; i++) pts.push(quadPoint(start, control, end, i / n));
  return pts;
}

function buildRoadGraph(roads) {
  const nodeIndex = new Map();
  const nodes = [];
  const adj = [];
  const q = (v) => Math.round(v / 5); // 5m quantization
  const keyOf = (p) => `${q(p.x)}:${q(p.z)}`;

  function ensureNode(p) {
    const key = keyOf(p);
    let idx = nodeIndex.get(key);
    if (idx !== undefined) return idx;
    idx = nodes.length;
    nodeIndex.set(key, idx);
    nodes.push({ x: p.x, z: p.z });
    adj.push([]);
    return idx;
  }

  for (const road of roads) {
    const pts = road.points || [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const ai = ensureNode(a);
      const bi = ensureNode(b);
      if (ai === bi) continue;
      const w = Math.hypot(b.x - a.x, b.z - a.z);
      if (!Number.isFinite(w) || w < 0.5) continue;
      adj[ai].push({ to: bi, w });
      adj[bi].push({ to: ai, w });
    }
  }
  return { nodes, adj };
}

function nearestGraphNode(graph, p) {
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < graph.nodes.length; i++) {
    const n = graph.nodes[i];
    const d = (n.x - p.x) ** 2 + (n.z - p.z) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function shortestPath(graph, src, dst) {
  if (src < 0 || dst < 0 || src === dst) return src >= 0 ? [src] : [];
  const n = graph.nodes.length;
  const dist = new Float64Array(n);
  const prev = new Int32Array(n);
  const seen = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    dist[i] = Infinity;
    prev[i] = -1;
  }
  dist[src] = 0;

  for (let iter = 0; iter < n; iter++) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      if (!seen[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u < 0 || u === dst) break;
    seen[u] = 1;
    for (const e of graph.adj[u]) {
      const nd = dist[u] + e.w;
      if (nd < dist[e.to]) {
        dist[e.to] = nd;
        prev[e.to] = u;
      }
    }
  }

  if (!Number.isFinite(dist[dst])) return [];
  const path = [];
  let cur = dst;
  while (cur >= 0) {
    path.push(cur);
    cur = prev[cur];
  }
  path.reverse();
  return path;
}

function nodesToRoute(graph, path, fallbackStart, fallbackEnd) {
  if (!Array.isArray(path) || path.length < 2) {
    return [new THREE.Vector3(fallbackStart.x, 0.14, fallbackStart.z), new THREE.Vector3(fallbackEnd.x, 0.14, fallbackEnd.z)];
  }
  return path.map((idx) => {
    const n = graph.nodes[idx];
    return new THREE.Vector3(n.x, 0.14, n.z);
  });
}

function routeLength(route) {
  if (!Array.isArray(route) || route.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < route.length; i++) total += route[i].distanceTo(route[i - 1]);
  return total;
}

function graphSignature(roads) {
  const sample = roads
    .slice(0, 12)
    .map((r) => {
      const p0 = r.points?.[0];
      const pN = r.points?.[r.points.length - 1];
      if (!p0 || !pN) return "x";
      return `${Math.round(p0.x)}:${Math.round(p0.z)}-${Math.round(pN.x)}:${Math.round(pN.z)}`;
    })
    .join("|");
  return `${roads.length}:${sample}`;
}

function pointKey(p) {
  return `${Math.round(p.x / 5)}:${Math.round(p.z / 5)}`;
}

function evaluateDispatchPolicy(alphaRoute, bravoRoute) {
  const alphaMeters = Math.round(routeLength(alphaRoute));
  const bravoMeters = Math.round(routeLength(bravoRoute));
  const prompt = `dispatch:alpha=${alphaMeters};bravo=${bravoMeters};objective=min-eta`;
  const key = `policy:${prompt}`;
  const cached = getCache(key, POLICY_CACHE_MS);
  if (cached) return { ...cached, fromCache: true };
  const chosen = alphaMeters <= bravoMeters ? "ALPHA-2" : "BRAVO-3";
  const etaSec = Math.max(30, Math.round((Math.min(alphaMeters, bravoMeters) / 14) * 3.6));
  const output = {
    prompt,
    chosen,
    etaSec,
    alphaMeters,
    bravoMeters,
    rationale: `${chosen} has the shortest road path to the hazard.`,
  };
  setCache(key, output);
  return { ...output, fromCache: false };
}

function routePosition(route, t) {
  if (!route.length) return new THREE.Vector3(0, 1.1, 0);
  if (route.length === 1) return new THREE.Vector3(route[0].x, 1.1, route[0].z);
  const segLens = [];
  let total = 0;
  for (let i = 1; i < route.length; i++) {
    const l = route[i].distanceTo(route[i - 1]);
    segLens.push(l);
    total += l;
  }
  if (total < 0.001) return new THREE.Vector3(route[0].x, 1.1, route[0].z);
  const target = Math.max(0, Math.min(1, t)) * total;
  let acc = 0;
  for (let i = 0; i < segLens.length; i++) {
    const next = acc + segLens[i];
    if (target <= next) {
      const localT = segLens[i] > 0 ? (target - acc) / segLens[i] : 0;
      return route[i].clone().lerp(route[i + 1], localT).setY(1.1);
    }
    acc = next;
  }
  return route[route.length - 1].clone().setY(1.1);
}

function RoutePath({ points, color }) {
  const geometry = useMemo(() => {
    const g = new THREE.BufferGeometry();
    g.setFromPoints(points.map((p) => new THREE.Vector3(p.x, 0.22, p.z)));
    return g;
  }, [points]);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <line geometry={geometry}>
      <lineBasicMaterial color={color} transparent opacity={0.9} />
    </line>
  );
}

function RoadLine({ points, kind }) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const width = kind === "motorway" ? 4.2 : kind === "primary" ? 3.2 : 2.0;
  const color = kind === "motorway" ? "#aab4c3" : "#8f9db2";
  const meshes = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (!a || !b) continue;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (!Number.isFinite(len) || len < 1.2) continue;
    const cx = (a.x + b.x) / 2;
    const cz = (a.z + b.z) / 2;
    const yaw = Math.atan2(dx, dz);
    meshes.push(
      <mesh key={`${i}-${cx}-${cz}`} position={[cx, 0.06, cz]} rotation={[0, yaw, 0]}>
        <boxGeometry args={[width, 0.12, len]} />
        <meshStandardMaterial color={color} roughness={0.95} metalness={0.02} />
      </mesh>
    );
  }
  return <>{meshes}</>;
}

class SceneErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, message: String(error) };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: 16, color: "#ffd7d7", fontFamily: "monospace", background: "#1b0f12" }}>
          3D scene failed to render: {this.state.message}
        </div>
      );
    }
    return this.props.children;
  }
}

function hasWebGLSupport() {
  try {
    const c = document.createElement("canvas");
    return !!(window.WebGLRenderingContext && (c.getContext("webgl") || c.getContext("experimental-webgl")));
  } catch {
    return false;
  }
}

function DispatchCars({ active, distress, roads, leadRef, onPolicyComputed }) {
  const alphaRef = useRef(null);
  const bravoRef = useRef(null);
  const alphaT = useRef(0);
  const bravoT = useRef(0);

  const alphaStart = useMemo(() => ({ x: distress.x - 760, z: distress.z + 460 }), [distress.x, distress.z]);
  const bravoStart = useMemo(() => ({ x: distress.x + 700, z: distress.z + 520 }), [distress.x, distress.z]);

  const roadGraph = useMemo(() => buildRoadGraph(roads), [roads]);
  const graphSig = useMemo(() => graphSignature(roads), [roads]);

  function computeCachedRoute(start, end, tag) {
    if (!roadGraph.nodes.length) return nodesToRoute(roadGraph, [], start, end);
    const sKey = pointKey(start);
    const eKey = pointKey(end);
    const cacheKey = `route:${graphSig}:${tag}:${sKey}->${eKey}`;
    const cached = getCache(cacheKey, ROUTE_CACHE_MS);
    if (Array.isArray(cached) && cached.length > 1) {
      return cached.map(([x, z]) => new THREE.Vector3(x, 0.14, z));
    }
    const s = nearestGraphNode(roadGraph, start);
    const t = nearestGraphNode(roadGraph, end);
    const path = shortestPath(roadGraph, s, t);
    const route = nodesToRoute(roadGraph, path, start, end);
    setCache(
      cacheKey,
      route.map((p) => [Number(p.x.toFixed(2)), Number(p.z.toFixed(2))])
    );
    return route;
  }

  const alphaRoute = useMemo(
    () => computeCachedRoute(alphaStart, distress, "alpha"),
    [roadGraph, graphSig, alphaStart, distress]
  );

  const bravoRoute = useMemo(
    () => computeCachedRoute(bravoStart, distress, "bravo"),
    [roadGraph, graphSig, bravoStart, distress]
  );

  useEffect(() => {
    onPolicyComputed(evaluateDispatchPolicy(alphaRoute, bravoRoute));
  }, [alphaRoute, bravoRoute, onPolicyComputed]);

  useEffect(() => {
    alphaT.current = 0;
    bravoT.current = 0;
  }, [active, distress.x, distress.z]);

  useFrame((_, dt) => {
    if (!active) return;
    alphaT.current = Math.min(1, alphaT.current + dt * 0.08);
    bravoT.current = Math.min(1, bravoT.current + dt * 0.07);

    if (alphaRef.current) {
      alphaRef.current.position.copy(routePosition(alphaRoute, alphaT.current));
    }
    if (bravoRef.current) {
      bravoRef.current.position.copy(routePosition(bravoRoute, bravoT.current));
    }
    if (leadRef?.current && alphaRef.current && bravoRef.current) {
      leadRef.current
        .copy(alphaRef.current.position)
        .lerp(bravoRef.current.position, 0.5)
        .setY(1.1);
    }
  });

  return (
    <>
      <RoutePath points={alphaRoute} color="#7dc1ff" />
      <RoutePath points={bravoRoute} color="#88d6ff" />
      <mesh ref={alphaRef} position={[alphaStart.x, 1.2, alphaStart.z]}>
        <sphereGeometry args={[3.2, 16, 16]} />
        <meshStandardMaterial color="#ff3b3b" emissive="#b01212" emissiveIntensity={0.6} />
      </mesh>
      <mesh ref={bravoRef} position={[bravoStart.x, 1.2, bravoStart.z]}>
        <sphereGeometry args={[3.2, 16, 16]} />
        <meshStandardMaterial color="#ff3b3b" emissive="#b01212" emissiveIntensity={0.6} />
      </mesh>
    </>
  );
}

function DispatchCameraRig({ trackingOn, distress, leadRef }) {
  const { camera } = useThree();
  const lookTarget = useRef(new THREE.Vector3(0, 0, 0));
  useFrame((_, dt) => {
    const lerpT = 1 - Math.exp(-dt * 2.1);
    if (!trackingOn) {
      camera.position.lerp(new THREE.Vector3(0, 680, 820), lerpT);
      lookTarget.current.lerp(new THREE.Vector3(0, 0, 0), lerpT);
      camera.lookAt(lookTarget.current);
      return;
    }
    const lead = leadRef?.current || new THREE.Vector3(distress.x, 1.1, distress.z);
    const desiredPos = new THREE.Vector3(lead.x + 260, 220, lead.z + 320);
    const desiredLook = new THREE.Vector3((lead.x + distress.x) / 2, 0, (lead.z + distress.z) / 2);
    camera.position.lerp(desiredPos, lerpT);
    lookTarget.current.lerp(desiredLook, lerpT);
    camera.lookAt(lookTarget.current);
  });
  return null;
}

function CityScene({ center, buildings, roads, trackingOn, leadRef, onPolicyComputed }) {
  const distress = useMemo(() => ({ x: 180, z: -120 }), [center]);
  return (
    <>
      <color attach="background" args={["#0d1117"]} />
      <fog attach="fog" args={["#0d1117", 350, 2800]} />

      <ambientLight intensity={0.38} />
      <hemisphereLight args={["#8ec3ff", "#253243", 0.52]} />
      <directionalLight position={[260, 380, 210]} intensity={1.22} castShadow />
      <pointLight position={[0, 260, 0]} intensity={0.5} color="#75b7ff" />

      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.2, 0]} receiveShadow>
        <planeGeometry args={[3600, 3600]} />
        <meshStandardMaterial color="#202c3b" roughness={0.96} metalness={0.03} />
      </mesh>

      <gridHelper args={[3200, 60, "#2f4d70", "#1d2c3f"]} position={[0, 0.02, 0]} />

      {roads.filter((r) => Array.isArray(r.points) && r.points.length >= 2).slice(0, 220).map((r, idx) => (
        <RoadLine key={`r-${idx}`} points={r.points} kind={r.kind} />
      ))}

      {buildings.map((b, idx) => (
        <BuildingMesh
          key={idx}
          centerX={b.centerX}
          centerZ={b.centerZ}
          width={b.width}
          depth={b.depth}
          height={b.height}
          kind={b.kind}
        />
      ))}

      <DistressMarker position={distress} />
      <DispatchCars
        active={trackingOn}
        distress={distress}
        roads={roads}
        leadRef={leadRef}
        onPolicyComputed={onPolicyComputed}
      />
      <DispatchCameraRig trackingOn={trackingOn} distress={distress} leadRef={leadRef} />
    </>
  );
}

export default function App() {
  const [buildings, setBuildings] = useState([]);
  const [roads, setRoads] = useState([]);
  const [center, setCenter] = useState(DEFAULT_CENTER);
  const [cityInput, setCityInput] = useState(DEFAULT_CITY);
  const [cityLabel, setCityLabel] = useState(DEFAULT_CITY);
  const [trackingOn, setTrackingOn] = useState(false);
  const [status, setStatus] = useState("Loading city geometry...");
  const [loading, setLoading] = useState(false);
  const [webglSupported] = useState(() => hasWebGLSupport());
  const [runtimeInfo, setRuntimeInfo] = useState({
    mode: "unknown",
    runtime_name: "unknown",
    adapter_loaded: false,
  });
  const [policyInfo, setPolicyInfo] = useState(null);
  const leadRef = useRef(new THREE.Vector3(0, 1.1, 0));

  async function geocodeCity(query) {
    const normalized = query.trim().toLowerCase();
    const key = `geo:${normalized}`;
    const cached = getCache(key, GEO_CACHE_MS);
    if (cached) return cached;
    const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
    });
    const json = await res.json();
    if (!Array.isArray(json) || json.length === 0) throw new Error("City not found");
    const item = json[0];
    const value = {
      lat: parseFloat(item.lat),
      lng: parseFloat(item.lon),
      label: item.display_name,
    };
    setCache(key, value);
    return value;
  }

  async function loadCity(cityName, cityCenter) {
    setLoading(true);
    setStatus(`Loading geometry for ${cityName}...`);
    const cacheKey = `osm:${cityCenter.lat.toFixed(4)},${cityCenter.lng.toFixed(4)}:1800`;
    const cached = getCache(cacheKey, BUILDING_CACHE_MS);
    if (cached?.buildings && cached?.roads) {
      setBuildings(cached.buildings);
      setRoads(cached.roads);
      setStatus(`Loaded ${cached.buildings.length} buildings + ${cached.roads.length} roads (cache)`);
      setLoading(false);
      return;
    }
    const q = `
      [out:json][timeout:25];
      (
        way["building"](around:1800,${cityCenter.lat},${cityCenter.lng});
        way["highway"](around:1800,${cityCenter.lat},${cityCenter.lng});
      );
      out body;
      >;
      out skel qt;
    `;
    try {
      const res = await fetch("https://overpass-api.de/api/interpreter", {
        method: "POST",
        body: q,
      });
      const json = await res.json();
      const parsed = parseOverpassGeometry(json, cityCenter);
      setBuildings(parsed.buildings);
      setRoads(parsed.roads);
      setCache(cacheKey, parsed);
      setStatus(`Loaded ${parsed.buildings.length} buildings + ${parsed.roads.length} roads`);
    } catch (err) {
      console.error(err);
      setStatus("OSM API unavailable. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadCity(DEFAULT_CITY, DEFAULT_CENTER);
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function refreshRuntime() {
      try {
        const res = await fetch(`${DISPATCH_API_BASE}/runtime/mode`);
        if (!res.ok) throw new Error(`status ${res.status}`);
        const data = await res.json();
        if (!cancelled) setRuntimeInfo(data);
      } catch {
        if (!cancelled) {
          setRuntimeInfo({
            mode: "unreachable",
            runtime_name: "API offline",
            adapter_loaded: false,
          });
        }
      }
    }

    refreshRuntime();
    const timer = setInterval(refreshRuntime, 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  async function onLoadCity() {
    try {
      setLoading(true);
      const place = await geocodeCity(cityInput);
      const nextCenter = { lat: place.lat, lng: place.lng };
      setCenter(nextCenter);
      setCityLabel(place.label);
      await loadCity(cityInput, nextCenter);
    } catch (err) {
      setStatus(`Failed to load city: ${String(err.message || err)}`);
      setLoading(false);
    }
  }

  function onCityInputKeyDown(e) {
    if (e.key === "Enter") onLoadCity();
  }

  return (
    <div className="layout">
      <div className="topbar">
        <div className="title-wrap">
          <div className="title">DispatchAI 3D - Live Dispatch City View</div>
          <span
            className={`runtime-badge runtime-${runtimeInfo.mode}`}
            title={`Runtime: ${runtimeInfo.runtime_name}`}
          >
            Runtime: {runtimeInfo.runtime_name}
          </span>
        </div>
        <div className="controls">
          <input
            className="city-input"
            value={cityInput}
            onChange={(e) => setCityInput(e.target.value)}
            onKeyDown={onCityInputKeyDown}
            placeholder="Type any city, e.g. San Francisco"
          />
          <button onClick={onLoadCity} disabled={loading}>{loading ? "Loading..." : "Load City"}</button>
          <button onClick={() => setTrackingOn(true)}>Start Dispatch Tracking</button>
          <button onClick={() => setTrackingOn(false)}>Pause</button>
          <span className="status">{status}</span>
        </div>
      </div>

      <div className="city-label">{cityLabel}</div>

      <div className="canvas-wrap">
        {!webglSupported ? (
          <div style={{ padding: 16, color: "#ffdddd", background: "#1a1010", fontFamily: "monospace" }}>
            WebGL not available in this browser/session. Try Chrome, or disable hardware acceleration blockers.
          </div>
        ) : (
          <SceneErrorBoundary>
            <Canvas shadows>
              <PerspectiveCamera makeDefault position={[0, 680, 820]} fov={52} />
              <OrbitControls enabled={!trackingOn} target={[0, 0, 0]} maxPolarAngle={Math.PI / 2.03} />
              <CityScene
                center={center}
                buildings={buildings}
                roads={roads}
                trackingOn={trackingOn}
                leadRef={leadRef}
                onPolicyComputed={setPolicyInfo}
              />
            </Canvas>
          </SceneErrorBoundary>
        )}
        <div className="legend">
          <div><b>Red glow:</b> distress point</div>
          <div><b>Red moving dots:</b> dispatched units (ALPHA-2, BRAVO-3)</div>
          <div><b>Blue route lines:</b> shortest cached OSM paths</div>
          <div><b>Blue towers:</b> real OSM building footprints (cached locally)</div>
          <div><b>Gray lines:</b> OSM road network</div>
          {policyInfo && (
            <div>
              <b>Dispatch policy:</b> {policyInfo.chosen} ({policyInfo.etaSec}s ETA, {policyInfo.fromCache ? "cache hit" : "fresh eval"})
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
