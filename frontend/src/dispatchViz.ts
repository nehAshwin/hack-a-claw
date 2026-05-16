type Point = { x: number; z: number };

const DEFAULT_CENTER = { lat: 36.9741, lng: -122.0308 };
const GEO_CACHE_MS = 14 * 24 * 60 * 60 * 1000;
const SCENE_CACHE_MS = 24 * 60 * 60 * 1000;
const ROUTE_CACHE_MS = 6 * 60 * 60 * 1000;
const SCENE_RADIUS_M = 1800;
const SCENE_SCALE = 0.46;
const SCENE_CACHE_VERSION = "v4";

let canvas: HTMLCanvasElement | null = null;
let statusEl: HTMLElement | null = null;
let addressEl: HTMLElement | null = null;
let unitsEl: HTMLElement | null = null;
let demoDecisionEl: HTMLElement | null = null;
let demoNarrationEl: HTMLElement | null = null;
let demoPolicyEl: HTMLElement | null = null;
let demoIncidentEl: HTMLElement | null = null;
let demoPhaseEl: HTMLElement | null = null;
let demoDestinationEl: HTMLElement | null = null;
let demoUnitsEl: HTMLElement | null = null;
let demoSignalEl: HTMLElement | null = null;
let demoUptimeEl: HTMLElement | null = null;
let demoLogEl: HTMLElement | null = null;
let demoMetricCards: HTMLElement[] = [];
let animId: number | null = null;

let center = { ...DEFAULT_CENTER };
let destination: Point = { x: 130, z: -40 };
let units: Point[] = [];
let unitsTargetCount = 0;
let active = false;
let progress = 0;
let lastFrameTs = 0;
let arrivalAnnounced = false;
let arrivalBannerUntil = 0;
let camX = 0;
let camZ = 0;
let camZoom = 0.5;
let osmRoads: Point[][] = [];
let osmBuildings: Array<{ x: number; z: number; w: number; d: number; h: number }> = [];
let unitRoutes: Point[][] = [];
let routeCacheHit = false;
let sceneFocus: Point = { x: 0, z: 0 };
let sceneRadius = 420;
let canvasMin = 900;
const trafficPulse = { value: 0 };
let routeDashOffset = 0;
let typewriterTimer: number | null = null;
let uptimeStartedAt = Date.now();
let signalTimer: number | null = null;
let uptimeTimer: number | null = null;
let missionCycleTimer: number | null = null;
let logFeedTimer: number | null = null;
let missionStep = 0;

/** Last destination we've fully applied to the scene (prevents duplicate async completions from snapping units back). */
let settledDestinationNorm = "";
/** Incremented on each new destination request and on viz reset so stale awaits never re-apply. */
let destinationLockSeq = 0;

function normalizeDispatchAddress(address: string): string {
  return address.trim().toLowerCase().replace(/\s+/g, " ");
}

function isOperatorDashboard(): boolean {
  return !document.body.classList.contains("demo-mode");
}

function getCache(key: string, maxAgeMs: number): unknown {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ts?: number; value?: unknown };
    if (!parsed?.ts || Date.now() - parsed.ts > maxAgeMs) return null;
    return parsed.value;
  } catch {
    return null;
  }
}

function setCache(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify({ ts: Date.now(), value }));
  } catch {
    // Ignore storage failures.
  }
}

function llToLocal(lng: number, lat: number): Point {
  const metersPerDegLng = Math.cos((center.lat * Math.PI) / 180) * 111_320;
  return {
    x: (lng - center.lng) * metersPerDegLng,
    z: -(lat - center.lat) * 111_320,
  };
}

function worldToScreen(
  p: Point,
  width: number,
  height: number,
): { x: number; y: number } {
  const x = p.x - camX;
  const z = p.z - camZ;
  const s = camZoom;
  return {
    x: width * 0.5 + (x - z) * s,
    y: height * 0.58 + (x + z) * s * 0.52,
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function seededNoise(seed: number): () => number {
  let v = seed >>> 0;
  return () => {
    v = (v * 1664525 + 1013904223) >>> 0;
    return (v & 0xfffffff) / 0xfffffff;
  };
}

function buildUnitStarts(targetCount: number): Point[] {
  const out: Point[] = [];
  const count = clamp(targetCount, 1, 6);
  const ring = Math.max(220, Math.min(360, sceneRadius * 0.92));
  for (let i = 0; i < count; i++) {
    const angle = Math.PI * 0.85 + i * 0.22;
    out.push({
      x: destination.x + Math.cos(angle) * ring,
      z: destination.z + Math.sin(angle) * ring + (i % 2) * 20,
    });
  }
  return out;
}

function updateSceneBounds(): void {
  const pts: Point[] = [];
  for (const b of osmBuildings) {
    pts.push({ x: b.x - b.w / 2, z: b.z - b.d / 2 });
    pts.push({ x: b.x + b.w / 2, z: b.z + b.d / 2 });
  }
  for (const road of osmRoads.slice(0, 120)) {
    if (road[0]) pts.push(road[0]);
    if (road[road.length - 1]) pts.push(road[road.length - 1]);
  }
  pts.push(destination);
  if (!pts.length) {
    sceneFocus = { x: destination.x, z: destination.z };
    sceneRadius = 420;
    return;
  }
  const xs = pts.map((p) => p.x);
  const zs = pts.map((p) => p.z);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  sceneFocus = { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 };
  sceneRadius = Math.max(220, Math.max(maxX - minX, maxZ - minZ) * 0.62);
}

function pointKey(p: Point): string {
  return `${Math.round(p.x / 5)}:${Math.round(p.z / 5)}`;
}

function routeAtPolyline(points: Point[], t: number): Point {
  if (!points.length) return { ...destination };
  if (points.length === 1) return points[0];
  const segLens: number[] = [];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const l = Math.hypot(points[i].x - points[i - 1].x, points[i].z - points[i - 1].z);
    segLens.push(l);
    total += l;
  }
  if (total < 0.001) return points[0];
  const target = clamp(t, 0, 1) * total;
  let acc = 0;
  for (let i = 0; i < segLens.length; i++) {
    const next = acc + segLens[i];
    if (target <= next) {
      const lt = segLens[i] > 0 ? (target - acc) / segLens[i] : 0;
      return {
        x: lerp(points[i].x, points[i + 1].x, lt),
        z: lerp(points[i].z, points[i + 1].z, lt),
      };
    }
    acc = next;
  }
  return points[points.length - 1];
}

function graphSignature(roads: Point[][]): string {
  const sample = roads
    .slice(0, 12)
    .map((r) => {
      const p0 = r[0];
      const pN = r[r.length - 1];
      if (!p0 || !pN) return "x";
      return `${Math.round(p0.x)}:${Math.round(p0.z)}-${Math.round(pN.x)}:${Math.round(pN.z)}`;
    })
    .join("|");
  return `${roads.length}:${sample}`;
}

function buildRoadGraph(roads: Point[][]): { nodes: Point[]; adj: Array<Array<{ to: number; w: number }>> } {
  const nodeIndex = new Map<string, number>();
  const nodes: Point[] = [];
  const adj: Array<Array<{ to: number; w: number }>> = [];
  const q = (v: number) => Math.round(v / 5);
  const k = (p: Point) => `${q(p.x)}:${q(p.z)}`;
  const ensure = (p: Point): number => {
    const key = k(p);
    const found = nodeIndex.get(key);
    if (found != null) return found;
    const idx = nodes.length;
    nodeIndex.set(key, idx);
    nodes.push({ x: p.x, z: p.z });
    adj.push([]);
    return idx;
  };
  for (const road of roads) {
    for (let i = 1; i < road.length; i++) {
      const a = road[i - 1];
      const b = road[i];
      const ai = ensure(a);
      const bi = ensure(b);
      if (ai === bi) continue;
      const w = Math.hypot(b.x - a.x, b.z - a.z);
      if (!Number.isFinite(w) || w < 0.5) continue;
      adj[ai].push({ to: bi, w });
      adj[bi].push({ to: ai, w });
    }
  }
  return { nodes, adj };
}

function nearestNode(graph: { nodes: Point[] }, p: Point): number {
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

function shortestPath(
  graph: { nodes: Point[]; adj: Array<Array<{ to: number; w: number }>> },
  src: number,
  dst: number,
): number[] {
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
  const path: number[] = [];
  let cur = dst;
  while (cur >= 0) {
    path.push(cur);
    cur = prev[cur];
  }
  path.reverse();
  return path;
}

function computeRoutes(): void {
  routeCacheHit = false;
  if (!units.length) {
    unitRoutes = [];
    return;
  }
  if (!osmRoads.length) {
    unitRoutes = units.map((u, i) => {
      const c = routeControl(u, i);
      return Array.from({ length: 24 }, (_, s) => routeAt(u, i, s / 23)).map((p, idx) =>
        idx === 11 ? c : p,
      );
    });
    return;
  }
  const graph = buildRoadGraph(osmRoads);
  const sig = graphSignature(osmRoads);
  unitRoutes = units.map((start, idx) => {
    const key = `dispatch-viz:route:${sig}:${idx}:${pointKey(start)}->${pointKey(destination)}`;
    const cached = getCache(key, ROUTE_CACHE_MS) as Array<[number, number]> | null;
    if (cached && cached.length > 1) {
      routeCacheHit = true;
      return cached.map(([x, z]) => ({ x, z }));
    }
    const s = nearestNode(graph, start);
    const t = nearestNode(graph, destination);
    const path = shortestPath(graph, s, t);
    const route =
      path.length > 1
        ? path.map((nid) => graph.nodes[nid])
        : [start, destination];
    setCache(
      key,
      route.map((p) => [Number(p.x.toFixed(2)), Number(p.z.toFixed(2))]),
    );
    return route;
  });
}

function parseOverpassGeometry(data: unknown): void {
  const elements = ((data as { elements?: unknown[] })?.elements || []) as Array<Record<string, unknown>>;
  const nodeMap = new Map<number, { lon: number; lat: number }>();
  const roads: Point[][] = [];
  const buildingsRaw: Array<{ x: number; z: number; w: number; d: number; h: number; area: number }> = [];

  for (const el of elements) {
    if (el.type === "node" && typeof el.id === "number") {
      nodeMap.set(el.id, { lon: Number(el.lon), lat: Number(el.lat) });
    }
  }

  const worldLimit = 620;
  for (const el of elements) {
    if (el.type !== "way" || !Array.isArray(el.nodes)) continue;
    const tags = (el.tags || {}) as Record<string, string>;
    const points = el.nodes
      .map((nid) => nodeMap.get(Number(nid)))
      .filter(Boolean)
      .map((p) => llToLocal(p!.lon, p!.lat))
      .map((p) => ({ x: p.x * SCENE_SCALE, z: p.z * SCENE_SCALE }));
    const inView = points.filter((p) => Math.abs(p.x) < worldLimit && Math.abs(p.z) < worldLimit);

    if (tags.highway && inView.length >= 2) roads.push(inView);

    if (tags.building && inView.length >= 4) {
      const xs = inView.map((p) => p.x);
      const zs = inView.map((p) => p.z);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minZ = Math.min(...zs);
      const maxZ = Math.max(...zs);
      const cx = (minX + maxX) / 2;
      const cz = (minZ + maxZ) / 2;
      const radial = Math.hypot(cx, cz);
      if (radial > worldLimit * 0.92) continue;
      const w = Math.max(16, maxX - minX);
      const d = Math.max(16, maxZ - minZ);
      const levels = Number(tags["building:levels"] || "0");
      const h = clamp((levels > 0 ? levels * 7.5 : 28) + Math.random() * 34, 26, 140);
      buildingsRaw.push({
        x: cx,
        z: cz,
        w,
        d,
        h,
        area: w * d,
      });
    }
  }

  const sorted = buildingsRaw.sort((a, b) => b.area - a.area);
  const spaced: Array<{ x: number; z: number; w: number; d: number; h: number }> = [];
  for (const b of sorted) {
    const collides = spaced.some((s) => {
      return !(
        b.x + b.w / 2 + 12 < s.x - s.w / 2 ||
        b.x - b.w / 2 - 12 > s.x + s.w / 2 ||
        b.z + b.d / 2 + 12 < s.z - s.d / 2 ||
        b.z - b.d / 2 - 12 > s.z + s.d / 2
      );
    });
    if (!collides) spaced.push(b);
  }

  osmRoads = roads.slice(0, 240);
  osmBuildings = spaced.slice(0, 120);
  updateSceneBounds();
}

async function loadOsmScene(lat: number, lng: number): Promise<void> {
  const key = `dispatch-viz:osm:${SCENE_CACHE_VERSION}:${lat.toFixed(4)},${lng.toFixed(4)}:${SCENE_RADIUS_M}`;
  const cached = getCache(key, SCENE_CACHE_MS) as {
    roads?: Point[][];
    buildings?: Array<{ x: number; z: number; w: number; d: number; h: number }>;
  } | null;
  if (cached?.roads && cached?.buildings) {
    osmRoads = cached.roads;
    osmBuildings = cached.buildings;
    updateSceneBounds();
    computeRoutes();
    return;
  }
  const q = `
    [out:json][timeout:25];
    (
      way["building"](around:${SCENE_RADIUS_M},${lat},${lng});
      way["highway"](around:${SCENE_RADIUS_M},${lat},${lng});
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
    if (!res.ok) return;
    const json = await res.json();
    parseOverpassGeometry(json);
    setCache(key, { roads: osmRoads, buildings: osmBuildings });
    computeRoutes();
  } catch {
    // Keep fallback synthetic scene if OSM fails.
  }
}

function drawRoads(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  ctx.save();
  if (osmRoads.length) {
    ctx.strokeStyle = "rgba(102, 150, 198, 0.16)";
    ctx.lineWidth = 6;
    for (const road of osmRoads) {
      if (road.length < 2) continue;
      ctx.beginPath();
      for (let i = 0; i < road.length; i++) {
        const p = worldToScreen(road[i], width, height);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
    ctx.strokeStyle = "rgba(124, 163, 204, 0.55)";
    ctx.lineWidth = 1.8;
    for (const road of osmRoads) {
      if (road.length < 2) continue;
      ctx.beginPath();
      for (let i = 0; i < road.length; i++) {
        const p = worldToScreen(road[i], width, height);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
  } else {
    ctx.strokeStyle = "#41556d";
    ctx.lineWidth = 2;
    const demoMode = document.body.classList.contains("demo-mode");
    const roadCount = demoMode ? 10 : 6;
    for (let i = -2; i <= roadCount; i++) {
      const a = worldToScreen({ x: -850, z: i * 160 - 320 }, width, height);
      const b = worldToScreen({ x: 850, z: i * 160 - 320 }, width, height);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    for (let i = -2; i <= roadCount; i++) {
      const a = worldToScreen({ x: i * 180 - 360, z: -850 }, width, height);
      const b = worldToScreen({ x: i * 180 - 360, z: 850 }, width, height);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawCityPlatform(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const pad = sceneRadius + 160;
  const c = worldToScreen(sceneFocus, width, height);
  ctx.save();
  const g = ctx.createRadialGradient(c.x, c.y + 20, 16, c.x, c.y + 40, pad * 1.25);
  g.addColorStop(0, "rgba(42, 81, 126, 0.30)");
  g.addColorStop(1, "rgba(12, 22, 35, 0)");
  ctx.fillStyle = g;
  ctx.ellipse(c.x, c.y + pad * 0.1, pad * 1.15, pad * 0.68, 0, 0, Math.PI * 2);
  ctx.fill();

  // Soft contact shadow so buildings look grounded, not boxed.
  const shadow = ctx.createRadialGradient(c.x, c.y + 60, 10, c.x, c.y + 70, pad * 0.95);
  shadow.addColorStop(0, "rgba(0, 0, 0, 0.28)");
  shadow.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = shadow;
  ctx.beginPath();
  ctx.ellipse(c.x, c.y + pad * 0.15, pad * 0.9, pad * 0.5, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawAtmosphere(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const c = worldToScreen(sceneFocus, width, height);
  ctx.save();
  const halo = ctx.createRadialGradient(c.x, c.y + 20, 20, c.x, c.y + 30, sceneRadius * 1.8);
  halo.addColorStop(0, "rgba(62, 140, 229, 0.22)");
  halo.addColorStop(1, "rgba(10, 24, 40, 0)");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, width, height);

  const sweepX = ((performance.now() * 0.02) % (width + 200)) - 200;
  const beam = ctx.createLinearGradient(sweepX, 0, sweepX + 180, height);
  beam.addColorStop(0, "rgba(110, 180, 255, 0)");
  beam.addColorStop(0.5, "rgba(110, 180, 255, 0.06)");
  beam.addColorStop(1, "rgba(110, 180, 255, 0)");
  ctx.fillStyle = beam;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

function drawTrafficPulse(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  if (!osmRoads.length) return;
  trafficPulse.value = (trafficPulse.value + 0.008) % 1;
  ctx.save();
  ctx.strokeStyle = "rgba(138, 208, 255, 0.62)";
  ctx.lineWidth = 2.1;
  ctx.setLineDash([20, 42]);
  ctx.lineDashOffset = -trafficPulse.value * 180;
  const topRoads = Math.min(34, osmRoads.length);
  for (let i = 0; i < topRoads; i++) {
    const road = osmRoads[i];
    if (road.length < 3) continue;
    ctx.beginPath();
    for (let j = 0; j < road.length; j++) {
      const p = worldToScreen(road[j], width, height);
      if (j === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawBuildings(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  if (osmBuildings.length) {
    ctx.save();
    for (let idx = 0; idx < osmBuildings.length; idx++) {
      const b = osmBuildings[idx];
      const base: Point = { x: b.x, z: b.z };
      const h = b.h;
      const w = b.w;
      const d = b.d;
      const btm = worldToScreen(base, width, height);
      const right = worldToScreen({ x: base.x + w, z: base.z }, width, height);
      const front = worldToScreen({ x: base.x, z: base.z + d }, width, height);
      const top = { x: btm.x, y: btm.y - h };
      const topRight = { x: right.x, y: right.y - h };
      const topFront = { x: front.x, y: front.y - h };

      ctx.fillStyle = "rgba(39, 74, 111, 0.9)";
      ctx.beginPath();
      ctx.moveTo(btm.x, btm.y);
      ctx.lineTo(right.x, right.y);
      ctx.lineTo(topRight.x, topRight.y);
      ctx.lineTo(top.x, top.y);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "rgba(32, 57, 87, 0.92)";
      ctx.beginPath();
      ctx.moveTo(btm.x, btm.y);
      ctx.lineTo(front.x, front.y);
      ctx.lineTo(topFront.x, topFront.y);
      ctx.lineTo(top.x, top.y);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "rgba(86, 126, 174, 0.86)";
      ctx.beginPath();
      ctx.moveTo(top.x, top.y);
      ctx.lineTo(topRight.x, topRight.y);
      ctx.lineTo(topRight.x + (topFront.x - top.x), topRight.y + (topFront.y - top.y));
      ctx.lineTo(topFront.x, topFront.y);
      ctx.closePath();
      ctx.fill();

      // Rooftop edge highlight for depth readability.
      ctx.strokeStyle = "rgba(158, 194, 228, 0.45)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(top.x, top.y);
      ctx.lineTo(topRight.x, topRight.y);
      ctx.lineTo(topRight.x + (topFront.x - top.x), topRight.y + (topFront.y - top.y));
      ctx.lineTo(topFront.x, topFront.y);
      ctx.closePath();
      ctx.stroke();

      // Window flicker strips for liveliness.
      const flicker = 0.28 + 0.2 * Math.sin(performance.now() / 350 + idx * 1.3);
      const windows = Math.max(2, Math.floor(w / 18));
      ctx.strokeStyle = `rgba(140, 210, 255, ${Math.max(0.05, flicker)})`;
      ctx.lineWidth = 1;
      for (let wi = 1; wi <= windows; wi++) {
        const t = wi / (windows + 1);
        const wx = btm.x + (right.x - btm.x) * t;
        const wy = btm.y + (right.y - btm.y) * t;
        const tx = top.x + (topRight.x - top.x) * t;
        const ty = top.y + (topRight.y - top.y) * t;
        ctx.beginPath();
        ctx.moveTo(wx, wy - 3);
        ctx.lineTo(tx, ty + 3);
        ctx.stroke();
      }
    }
    ctx.restore();
    return;
  }
  const seed =
    Math.floor((center.lat + 90) * 1000) * 2654435761 ^
    Math.floor((center.lng + 180) * 1000);
  const rand = seededNoise(seed);
  const demoMode = document.body.classList.contains("demo-mode");
  const count = demoMode ? 74 : 38;
  ctx.save();
  for (let i = 0; i < count; i++) {
    const base: Point = {
      x: rand() * 1400 - 700,
      z: rand() * 900 - 420,
    };
    const h = 16 + rand() * 58;
    const w = 18 + rand() * 26;
    const d = 18 + rand() * 24;
    const btm = worldToScreen(base, width, height);
    const right = worldToScreen({ x: base.x + w, z: base.z }, width, height);
    const front = worldToScreen({ x: base.x, z: base.z + d }, width, height);
    const top = { x: btm.x, y: btm.y - h };
    const topRight = { x: right.x, y: right.y - h };
    const topFront = { x: front.x, y: front.y - h };

    ctx.fillStyle = "#344a64";
    ctx.beginPath();
    ctx.moveTo(btm.x, btm.y);
    ctx.lineTo(right.x, right.y);
    ctx.lineTo(topRight.x, topRight.y);
    ctx.lineTo(top.x, top.y);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#263b53";
    ctx.beginPath();
    ctx.moveTo(btm.x, btm.y);
    ctx.lineTo(front.x, front.y);
    ctx.lineTo(topFront.x, topFront.y);
    ctx.lineTo(top.x, top.y);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#4d6888";
    ctx.beginPath();
    ctx.moveTo(top.x, top.y);
    ctx.lineTo(topRight.x, topRight.y);
    ctx.lineTo(
      topRight.x + (topFront.x - top.x),
      topRight.y + (topFront.y - top.y),
    );
    ctx.lineTo(topFront.x, topFront.y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawDestination(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  const d = worldToScreen(destination, width, height);
  ctx.save();
  const pulse = 1 + Math.sin(performance.now() / 250) * 0.25;
  const ringPulse = 1 + Math.sin(performance.now() / 420) * 0.12;
  ctx.strokeStyle = "rgba(255, 70, 70, 0.24)";
  ctx.lineWidth = 2;
  for (let i = 1; i <= 3; i++) {
    ctx.beginPath();
    ctx.arc(d.x, d.y - 8, (28 + i * 22) * ringPulse, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = "rgba(255, 87, 87, 0.92)";
  ctx.beginPath();
  ctx.arc(d.x, d.y - 8, 8 * pulse, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "rgba(255, 110, 110, 0.6)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(d.x, d.y - 8, 17 * pulse, 0, Math.PI * 2);
  ctx.stroke();

  // Rotating radar sweep line.
  const angle = (performance.now() / 520) % (Math.PI * 2);
  const sweepLen = 68;
  ctx.strokeStyle = "rgba(255, 115, 115, 0.75)";
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(d.x, d.y - 8);
  ctx.lineTo(d.x + Math.cos(angle) * sweepLen, d.y - 8 + Math.sin(angle) * sweepLen * 0.55);
  ctx.stroke();

  const wedge = ctx.createRadialGradient(d.x, d.y - 8, 4, d.x, d.y - 8, sweepLen);
  wedge.addColorStop(0, "rgba(255, 88, 88, 0.22)");
  wedge.addColorStop(1, "rgba(255, 88, 88, 0)");
  ctx.fillStyle = wedge;
  ctx.beginPath();
  ctx.moveTo(d.x, d.y - 8);
  ctx.arc(d.x, d.y - 8, sweepLen, angle - 0.22, angle + 0.22);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function routeControl(start: Point, idx: number): Point {
  const lateral = idx % 2 === 0 ? -120 : 120;
  return {
    x: lerp(start.x, destination.x, 0.5) + lateral,
    z: lerp(start.z, destination.z, 0.5) - 90 + idx * 16,
  };
}

function routeAt(start: Point, idx: number, t: number): Point {
  const c = routeControl(start, idx);
  const u = 1 - t;
  return {
    x: u * u * start.x + 2 * u * t * c.x + t * t * destination.x,
    z: u * u * start.z + 2 * u * t * c.z + t * t * destination.z,
  };
}

function drawRoutes(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  if (!units.length || !unitRoutes.length) return;
  ctx.save();
  for (let i = 0; i < unitRoutes.length; i++) {
    const route = unitRoutes[i];
    const alpha = active ? 0.78 : 0.48;
    ctx.strokeStyle = `rgba(84, 170, 255, ${alpha * 0.36})`;
    ctx.lineWidth = 4.8;
    ctx.setLineDash([]);
    ctx.beginPath();
    for (let s = 0; s <= 40; s++) {
      const p = routeAtPolyline(route, s / 40);
      const screen = worldToScreen(p, width, height);
      if (s === 0) ctx.moveTo(screen.x, screen.y - 2);
      else ctx.lineTo(screen.x, screen.y - 2);
    }
    ctx.stroke();

    ctx.strokeStyle = `rgba(138, 206, 255, ${alpha})`;
    ctx.lineWidth = 2.1;
    ctx.setLineDash([8, 6]);
    ctx.lineDashOffset = -routeDashOffset;
    ctx.beginPath();
    for (let s = 0; s <= 40; s++) {
      const p = routeAtPolyline(route, s / 40);
      const screen = worldToScreen(p, width, height);
      if (s === 0) ctx.moveTo(screen.x, screen.y - 2);
      else ctx.lineTo(screen.x, screen.y - 2);
    }
    ctx.stroke();
  }
  routeDashOffset = (routeDashOffset + 1.6) % 140;
  ctx.restore();
}

function drawUnits(ctx: CanvasRenderingContext2D, width: number, height: number): void {
  if (!units.length || !unitRoutes.length) return;
  const t = clamp(progress, 0, 1);
  for (let i = 0; i < units.length; i++) {
    const route = unitRoutes[i] || [units[i], destination];
    const offset = i * 0.08;
    const localT = clamp(t - offset, 0, 1);
    const pos = routeAtPolyline(route, localT);
    const s = worldToScreen(pos, width, height);
    const tailPos = routeAtPolyline(route, clamp(localT - 0.07, 0, 1));
    const tail = worldToScreen(tailPos, width, height);
    const glow = 6 + Math.sin((performance.now() + i * 90) / 170) * 1.8;
    ctx.strokeStyle = "rgba(255, 95, 95, 0.46)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(tail.x, tail.y - 4);
    ctx.lineTo(s.x, s.y - 4);
    ctx.stroke();
    ctx.fillStyle = "#ff3939";
    ctx.beginPath();
    ctx.arc(s.x, s.y - 4, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 68, 68, 0.55)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(s.x, s.y - 4, glow, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function drawArrivalBanner(ctx: CanvasRenderingContext2D, width: number): void {
  if (!isOperatorDashboard()) return;
  const now = performance.now();
  if (now >= arrivalBannerUntil) return;
  const life = Math.max(0, arrivalBannerUntil - now);
  const alpha = clamp(life / 1400, 0, 1);
  const pulse = 1 + Math.sin(now / 140) * 0.04;
  const text = "UNITS ARRIVED ON SCENE";
  ctx.save();
  ctx.translate(width * 0.5, 54);
  ctx.scale(pulse, pulse);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = '700 16px "JetBrains Mono", monospace';
  ctx.shadowColor = `rgba(77, 217, 192, ${0.6 * alpha})`;
  ctx.shadowBlur = 20;
  ctx.fillStyle = `rgba(77, 217, 192, ${0.95 * alpha})`;
  ctx.fillText(text, 0, 0);
  ctx.strokeStyle = `rgba(77, 217, 192, ${0.42 * alpha})`;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(-206, -18, 412, 36);
  ctx.restore();
}

function leadUnitPoint(): Point {
  if (!units.length || !unitRoutes.length) return { ...destination };
  const t = clamp(progress, 0, 1);
  return routeAtPolyline(unitRoutes[0], t);
}

function updateCamera(dt: number): void {
  const lead = leadUnitPoint();
  const targetX = active ? lerp(lead.x, destination.x, 0.52) : sceneFocus.x;
  const targetZ = active ? lerp(lead.z, destination.z, 0.52) : sceneFocus.z;
  const fitZoom = clamp((canvasMin * 0.48) / Math.max(220, sceneRadius), 0.34, 0.86);
  const targetZoom = active ? fitZoom * 1.08 : fitZoom;
  const speed = clamp(dt * 2.8, 0.04, 0.24);
  camX = lerp(camX, targetX, speed);
  camZ = lerp(camZ, targetZ, speed);
  camZoom = lerp(camZoom, targetZoom, speed);
}

function draw(): void {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) return;
  canvas.width = Math.floor(rect.width * window.devicePixelRatio);
  canvas.height = Math.floor(rect.height * window.devicePixelRatio);

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const width = canvas.width;
  const height = canvas.height;
  ctx.scale(window.devicePixelRatio, window.devicePixelRatio);
  const cssWidth = rect.width;
  const cssHeight = rect.height;
  canvasMin = Math.max(320, Math.min(cssWidth, cssHeight));

  const grad = ctx.createLinearGradient(0, 0, 0, cssHeight);
  grad.addColorStop(0, "#071226");
  grad.addColorStop(0.52, "#0a1930");
  grad.addColorStop(1, "#081221");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, cssWidth, cssHeight);

  drawAtmosphere(ctx, cssWidth, cssHeight);
  drawCityPlatform(ctx, cssWidth, cssHeight);
  drawRoads(ctx, cssWidth, cssHeight);
  drawTrafficPulse(ctx, cssWidth, cssHeight);
  drawBuildings(ctx, cssWidth, cssHeight);
  drawRoutes(ctx, cssWidth, cssHeight);
  drawDestination(ctx, cssWidth, cssHeight);
  drawUnits(ctx, cssWidth, cssHeight);
  drawArrivalBanner(ctx, cssWidth);
}

function animate(ts: number): void {
  if (!lastFrameTs) lastFrameTs = ts;
  const dt = Math.min(0.04, (ts - lastFrameTs) / 1000);
  lastFrameTs = ts;

  if (active) {
    progress = clamp(progress + dt * 0.14, 0, 1);
    if (!arrivalAnnounced && progress >= 0.995) {
      arrivalAnnounced = true;
      arrivalBannerUntil = performance.now() + 3200;
      if (isOperatorDashboard()) {
        setStatus("Units arrived on scene");
        setDemoPhase("ON SCENE");
        setDemoDecision("Units arrived on scene");
        setDemoNarration("Responders reached destination. Incident handoff in progress.");
        appendMissionLog("Arrival confirmed at destination.");
        window.dispatchEvent(new CustomEvent("dispatch-viz-arrival"));
      }
    }
  }
  updateCamera(dt);
  draw();
  animId = window.requestAnimationFrame(animate);
}

async function geocodeAddress(address: string): Promise<{ lat: number; lng: number } | null> {
  const normalized = address.trim().toLowerCase();
  if (!normalized) return null;
  const key = `dispatch-viz:geo:${normalized}`;
  const cached = getCache(key, GEO_CACHE_MS) as { lat: number; lng: number } | null;
  if (cached?.lat && cached?.lng) return cached;

  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(address)}`,
      { headers: { Accept: "application/json" } },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as Array<{ lat: string; lon: string }>;
    if (!Array.isArray(json) || !json.length) return null;
    const p = { lat: Number(json[0].lat), lng: Number(json[0].lon) };
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return null;
    setCache(key, p);
    return p;
  } catch {
    return null;
  }
}

function setStatus(text: string): void {
  if (statusEl) statusEl.textContent = text;
}

function nowClock(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function flashMetric(el: HTMLElement | null): void {
  if (!el) return;
  el.classList.remove("flash");
  // Force restart of shimmer animation.
  void el.offsetWidth;
  el.classList.add("flash");
  window.setTimeout(() => el.classList.remove("flash"), 520);
}

function setActiveMetric(key: "incident" | "phase" | "destination" | "units"): void {
  demoMetricCards.forEach((card) => {
    if (card.getAttribute("data-metric") === key) card.classList.add("active");
    else card.classList.remove("active");
  });
}

function typewriteDecision(text: string): void {
  if (!demoDecisionEl) return;
  if (typewriterTimer != null) {
    window.clearTimeout(typewriterTimer);
    typewriterTimer = null;
  }
  demoDecisionEl.classList.add("typewriter");
  const full = String(text || "");
  let idx = 0;
  const step = () => {
    if (!demoDecisionEl) return;
    idx = Math.min(full.length, idx + Math.max(1, Math.ceil(full.length / 26)));
    demoDecisionEl.textContent = full.slice(0, idx);
    if (idx < full.length) {
      typewriterTimer = window.setTimeout(step, 34);
    } else {
      typewriterTimer = null;
    }
  };
  step();
}

function appendMissionLog(message: string): void {
  if (!demoLogEl) return;
  const empty = demoLogEl.querySelector(".demo-log-empty");
  if (empty) empty.remove();
  const row = document.createElement("div");
  row.className = "demo-log-row";
  row.textContent = `[${nowClock()}] ${message}`;
  demoLogEl.appendChild(row);
  while (demoLogEl.childElementCount > 22) {
    demoLogEl.removeChild(demoLogEl.firstElementChild as Node);
  }
  demoLogEl.scrollTop = demoLogEl.scrollHeight;
}

function setBreatheValues(): void {
  [demoIncidentEl, demoPhaseEl, demoDestinationEl, demoUnitsEl].forEach((el) => {
    if (el) el.classList.add("breathe");
  });
}

function stopVisualTimers(): void {
  if (signalTimer != null) {
    window.clearInterval(signalTimer);
    signalTimer = null;
  }
  if (uptimeTimer != null) {
    window.clearInterval(uptimeTimer);
    uptimeTimer = null;
  }
  if (missionCycleTimer != null) {
    window.clearInterval(missionCycleTimer);
    missionCycleTimer = null;
  }
  if (logFeedTimer != null) {
    window.clearInterval(logFeedTimer);
    logFeedTimer = null;
  }
}

function startSignalTicker(): void {
  if (!demoSignalEl || !demoUptimeEl) return;
  uptimeStartedAt = Date.now();
  const updateUptime = () => {
    const sec = Math.floor((Date.now() - uptimeStartedAt) / 1000);
    const mm = String(Math.floor(sec / 60)).padStart(2, "0");
    const ss = String(sec % 60).padStart(2, "0");
    demoUptimeEl!.textContent = `UPTIME ${mm}:${ss}`;
  };
  const updateSignal = () => {
    const base = 95 + Math.round(Math.sin(Date.now() / 1800) * 3 + Math.random() * 2);
    const pct = clamp(base, 91, 100);
    demoSignalEl!.textContent = `SIGNAL ${pct}%`;
  };
  updateUptime();
  updateSignal();
  uptimeTimer = window.setInterval(updateUptime, 1000);
  signalTimer = window.setInterval(updateSignal, 1400);
}

function startAmbientLogs(): void {
  if (!demoLogEl) return;
  const ambient = [
    "Telemetry uplink synchronized.",
    "Edge inference heartbeat nominal.",
    "Route cache warmed for active grid.",
    "NemoClaw policy monitor: pass.",
    "ASR confidence stream stable.",
    "GPU scheduler within thermal envelope.",
  ];
  let i = 0;
  logFeedTimer = window.setInterval(() => {
    appendMissionLog(ambient[i % ambient.length]);
    i += 1;
  }, 4200);
}

function runMissionStep(step: number): void {
  const cities = [
    { addr: "3900 Mission Blvd, San Diego, CA", units: 2 },
    { addr: "200 Market St, San Francisco, CA", units: 3 },
    { addr: "440 S Van Ness Ave, San Francisco, CA", units: 2 },
  ];
  const choice = cities[step % cities.length];
  if (step % 4 === 0) {
    setDemoIncident(`INC-${String(Date.now()).slice(-5)}`);
    setDemoPhase("RECEIVING");
    setDemoDecision("Incoming emergency uplink");
    setDemoNarration("Audio and location signals are being fused for triage.");
    setDemoPolicyState("pass", "NemoClaw: ingesting");
    setDispatchTracking(false);
    setDispatchUnits(0);
    appendMissionLog("Incident received. Starting triage graph.");
    void setDispatchDestination(choice.addr);
    return;
  }
  if (step % 4 === 1) {
    setDemoPhase("TRIAGE");
    setDemoDecision("Threat model converged");
    setDemoNarration("Priority classified. Selecting optimal route and response package.");
    setDemoPolicyState("warn", "NemoClaw: confidence gate");
    appendMissionLog("Triage confidence update: 0.89");
    return;
  }
  if (step % 4 === 2) {
    setDemoPhase("EN ROUTE");
    setDispatchUnits(choice.units);
    setDispatchTracking(true);
    setDemoDecision(`Dispatching ${choice.units} autonomous units`);
    setDemoNarration("Units moving on shortest cached paths. Monitoring ETA and policy compliance.");
    setDemoPolicyState("pass", "NemoClaw: route optimized");
    appendMissionLog(`Units dispatched toward ${choice.addr}`);
    return;
  }
  setDemoPhase("ON SCENE");
  setDemoDecision("Units on scene");
  setDemoNarration("Perimeter secured. Streaming on-scene telemetry to command.");
  setDemoPolicyState("pass", "NemoClaw: scene stable");
  appendMissionLog("Scene status: stabilized. Preparing reset.");
}

function startDemoMissionCycle(): void {
  if (!document.body.classList.contains("demo-mode")) return;
  runMissionStep(missionStep);
  missionCycleTimer = window.setInterval(() => {
    missionStep += 1;
    runMissionStep(missionStep);
  }, 5000);
}

function setStaticHomeScene(): void {
  const choice = { addr: "200 Market St, San Francisco, CA", units: 3 };
  setDemoIncident("INC-DEMO");
  setDemoPhase("EN ROUTE");
  setDemoDecision("Dispatching autonomous units");
  setDemoNarration("Autonomous dispatch in progress. Tracking live vehicle movement.");
  setDemoPolicyState("pass", "NemoClaw: policy pass");
  setDispatchUnits(choice.units);
  void setDispatchDestination(choice.addr);
  setDispatchTracking(true);
  appendMissionLog("Home scene pinned to Market Street response.");
}

function setDemoText(el: HTMLElement | null, text: string): void {
  if (el) el.textContent = text;
}

export function setDemoDecision(text: string): void {
  typewriteDecision(text);
}

export function setDemoNarration(text: string): void {
  setDemoText(demoNarrationEl, text);
}

export function setDemoPolicyState(
  mode: "pass" | "warn" | "block",
  text: string,
): void {
  if (!demoPolicyEl) return;
  demoPolicyEl.classList.remove("demo-policy-pass", "demo-policy-warn", "demo-policy-block");
  demoPolicyEl.classList.add(
    mode === "pass" ? "demo-policy-pass" : mode === "warn" ? "demo-policy-warn" : "demo-policy-block",
  );
  demoPolicyEl.textContent = text;
}

export function setDemoIncident(text: string): void {
  flashMetric(demoMetricCards.find((c) => c.getAttribute("data-metric") === "incident") || null);
  setActiveMetric("incident");
  setDemoText(demoIncidentEl, text);
}

export function setDemoPhase(text: string): void {
  flashMetric(demoMetricCards.find((c) => c.getAttribute("data-metric") === "phase") || null);
  setActiveMetric("phase");
  setDemoText(demoPhaseEl, text);
}

export function setDemoDestination(text: string): void {
  flashMetric(demoMetricCards.find((c) => c.getAttribute("data-metric") === "destination") || null);
  setActiveMetric("destination");
  setDemoText(demoDestinationEl, text);
}

export function setDemoUnits(text: string): void {
  flashMetric(demoMetricCards.find((c) => c.getAttribute("data-metric") === "units") || null);
  setActiveMetric("units");
  setDemoText(demoUnitsEl, text);
}

export function initDispatchViz(): void {
  stopVisualTimers();
  canvas = document.getElementById("dispatch-viz-canvas") as HTMLCanvasElement | null;
  statusEl = document.getElementById("dispatch-viz-status");
  addressEl = document.getElementById("dispatch-viz-address");
  unitsEl = document.getElementById("dispatch-viz-units");
  demoDecisionEl = document.getElementById("demo-decision");
  demoNarrationEl = document.getElementById("demo-narration");
  demoPolicyEl = document.getElementById("demo-policy");
  demoIncidentEl = document.getElementById("demo-incident");
  demoPhaseEl = document.getElementById("demo-phase");
  demoDestinationEl = document.getElementById("demo-destination");
  demoUnitsEl = document.getElementById("demo-units");
  demoSignalEl = document.getElementById("demo-signal-strength");
  demoUptimeEl = document.getElementById("demo-uptime");
  demoLogEl = document.getElementById("demo-live-log");
  demoMetricCards = Array.from(document.querySelectorAll(".demo-metric-card")) as HTMLElement[];

  if (!canvas) return;
  destinationLockSeq += 1;
  settledDestinationNorm = "";
  setStatus("Awaiting dispatched destination");
  if (addressEl) addressEl.textContent = "Address: —";
  if (unitsEl) unitsEl.textContent = "Units: 0";
  setDemoDecision("Awaiting incident");
  setDemoNarration("System ready. Start a call to begin cinematic mission mode.");
  setDemoPolicyState("pass", "NemoClaw: policy pass");
  setDemoIncident("STANDBY");
  setDemoPhase("WAITING");
  setDemoDestination("Awaiting location");
  setDemoUnits("0");
  setBreatheValues();
  setActiveMetric("incident");
  startSignalTicker();
  startAmbientLogs();
  appendMissionLog("Visualization core online.");
  appendMissionLog("Waiting for mission start.");
  setStaticHomeScene();

  units = buildUnitStarts(2);
  computeRoutes();
  updateSceneBounds();
  progress = 0;
  active = false;
  camX = 0;
  camZ = 0;
  camZoom = 0.5;

  if (animId == null) {
    animId = window.requestAnimationFrame(animate);
  }
  void loadOsmScene(center.lat, center.lng);
}

export function resetDispatchViz(): void {
  destinationLockSeq += 1;
  settledDestinationNorm = "";
  stopVisualTimers();
  missionStep = 0;
  active = false;
  progress = 0;
  arrivalAnnounced = false;
  arrivalBannerUntil = 0;
  unitsTargetCount = 0;
  units = buildUnitStarts(2);
  computeRoutes();
  updateSceneBounds();
  camX = 0;
  camZ = 0;
  camZoom = 0.5;
  if (addressEl) addressEl.textContent = "Address: —";
  if (unitsEl) unitsEl.textContent = "Units: 0";
  setStatus("Awaiting dispatched destination");
  setDemoDecision("Awaiting incident");
  setDemoNarration("Ready for next mission.");
  setDemoPolicyState("pass", "NemoClaw: policy pass");
  setDemoIncident("STANDBY");
  setDemoPhase("WAITING");
  setDemoDestination("Awaiting location");
  setDemoUnits("0");
  setBreatheValues();
  setActiveMetric("incident");
  if (demoLogEl) demoLogEl.innerHTML = '<div class="demo-log-empty">[00:00] Awaiting mission telemetry…</div>';
  startSignalTicker();
  startAmbientLogs();
  setStaticHomeScene();
}

export function setDispatchUnits(count: number): void {
  const nextCount = clamp(Number(count) || 0, 0, 8);
  const countChanged = nextCount !== unitsTargetCount;
  unitsTargetCount = nextCount;
  if (!countChanged) {
    if (unitsEl) unitsEl.textContent = `Units: ${unitsTargetCount}`;
    setDemoUnits(String(unitsTargetCount));
    return;
  }
  units = buildUnitStarts(Math.max(1, unitsTargetCount || 1));
  computeRoutes();
  updateSceneBounds();
  progress = 0;
  arrivalAnnounced = false;
  arrivalBannerUntil = 0;
  if (unitsEl) unitsEl.textContent = `Units: ${unitsTargetCount}`;
  setDemoUnits(String(unitsTargetCount));
  if (unitsTargetCount > 0) {
    setDemoDecision(`Dispatching ${unitsTargetCount} unit${unitsTargetCount > 1 ? "s" : ""}`);
  }
}

export function setDispatchTracking(on: boolean): void {
  active = on;
  if (!on) setStatus("Tracking paused");
  else {
    setStatus("Units en route");
    setDemoNarration("Autonomous dispatch in progress. Tracking live vehicle movement.");
    appendMissionLog("Tracking feed switched to EN ROUTE.");
  }
}

export async function setDispatchDestination(address: string): Promise<void> {
  const clean = (address || "").trim();
  if (!clean) return;
  const norm = normalizeDispatchAddress(clean);

  if (addressEl) addressEl.textContent = `Address: ${clean}`;
  setDemoDestination(clean);

  if (norm && norm === settledDestinationNorm) {
    setStatus(active ? "Units en route" : "Destination locked");
    if (active) {
      setDemoNarration("Autonomous dispatch in progress. Tracking live vehicle movement.");
    }
    return;
  }

  destinationLockSeq += 1;
  const mySeq = destinationLockSeq;

  setStatus("Resolving destination");
  setDemoNarration(`Geocoding destination: ${clean}`);
  appendMissionLog(`Destination received: ${clean}`);

  const geo = await geocodeAddress(clean);
  if (mySeq !== destinationLockSeq) return;

  if (!geo) {
    setStatus("Address text received (geocode unavailable)");
    setDemoDecision("Destination received");
    progress = 0;
    arrivalAnnounced = false;
    arrivalBannerUntil = 0;
    appendMissionLog("Geocode unavailable. Using textual destination.");
    return;
  }

  if (norm && norm === settledDestinationNorm) {
    setStatus(active ? "Units en route" : "Destination locked");
    return;
  }

  center = { lat: geo.lat, lng: geo.lng };
  const local = llToLocal(geo.lng, geo.lat);
  destination = {
    x: clamp(local.x * 0.15, -260, 260),
    z: clamp(local.z * 0.15, -170, 170),
  };
  updateSceneBounds();
  units = buildUnitStarts(Math.max(1, unitsTargetCount || 2));
  await loadOsmScene(center.lat, center.lng);
  if (mySeq !== destinationLockSeq) return;

  if (norm && norm === settledDestinationNorm) {
    setStatus(active ? "Units en route" : "Destination locked");
    return;
  }

  computeRoutes();
  progress = 0;
  arrivalAnnounced = false;
  arrivalBannerUntil = 0;
  settledDestinationNorm = norm;
  setStatus(routeCacheHit ? "Destination locked (route cache hit)" : "Destination locked (fresh route plan)");
  setDemoDecision("Destination locked");
  setDemoNarration(`Routing units to ${clean}.`);
  appendMissionLog(routeCacheHit ? "Route cache hit. Fast dispatch path locked." : "Computed fresh optimal route.");
}
