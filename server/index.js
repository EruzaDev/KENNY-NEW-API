import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const API_TOKEN = (process.env.KENNY_API_TOKEN || '').trim();
const ALLOW_SIMULATION = (process.env.ALLOW_SIMULATION || 'true').toLowerCase() !== 'false';
const ROBOT_ONLINE_TTL_MS = Number(process.env.ROBOT_ONLINE_TTL_MS) || 15000;
const MAP_CACHE_FILE = process.env.MAP_CACHE_FILE || path.resolve(process.cwd(), 'data', 'autosaved-map.json');

app.use(cors());
app.use(express.json({ limit: '15mb' }));

// ============================================================================
// Optional Bearer Token Auth (enabled only when KENNY_API_TOKEN env var is set)
// ============================================================================
function requireAuth(req, res, next) {
  if (!API_TOKEN) return next();
  if (req.path === '/health') return next();
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const headerToken = (req.headers['x-kenny-token'] || '').toString().trim();
  const queryToken = (req.query.token || '').toString().trim();
  const provided = bearer || headerToken || queryToken;
  if (provided !== API_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing API token' });
  }
  return next();
}

app.use('/api', requireAuth);

// ============================================================================
// Kenny's Saved / Synced Room-Like Map
// ============================================================================
let savedMap = {
  id: 'kenny-home-slam-v2',
  name: 'Kenny_Home_Floor1.yaml',
  resolution: 0.05,
  widthMeters: 16,
  heightMeters: 12,
  origin: [0, 0, 0],
  coordinateFrame: 'screen',
  updatedAt: new Date().toISOString(),
  imageDataUrl: null,
  rooms: [
    { id: 'living', name: 'Living Room', x: 0.4, y: 0.4, w: 7.4, h: 6.2 },
    { id: 'kitchen', name: 'Kitchen', x: 8.1, y: 0.4, w: 7.5, h: 5.2 },
    { id: 'hall', name: 'Corridor', x: 0.4, y: 6.9, w: 15.2, h: 1.8 },
    { id: 'studio', name: 'Kenny Lab', x: 0.4, y: 9.0, w: 7.4, h: 2.6 },
    { id: 'bedroom', name: 'Bedroom', x: 8.1, y: 9.0, w: 7.5, h: 2.6 },
  ],
  walls: [
    { x: 0, y: 0, w: 16, h: 0.35 },
    { x: 0, y: 11.65, w: 16, h: 0.35 },
    { x: 0, y: 0, w: 0.35, h: 12 },
    { x: 15.65, y: 0, w: 0.35, h: 12 },
    { x: 7.8, y: 0.35, w: 0.3, h: 3.05 },
    { x: 7.8, y: 5.2, w: 0.3, h: 1.7 },
    { x: 0.35, y: 6.6, w: 2.85, h: 0.3 },
    { x: 5.0, y: 6.6, w: 3.1, h: 0.3 },
    { x: 8.1, y: 5.6, w: 2.7, h: 0.3 },
    { x: 12.8, y: 5.6, w: 2.85, h: 0.3 },
    { x: 0.35, y: 8.7, w: 1.85, h: 0.3 },
    { x: 3.8, y: 8.7, w: 6.8, h: 0.3 },
    { x: 12.2, y: 8.7, w: 3.45, h: 0.3 },
    { x: 7.8, y: 9.0, w: 0.3, h: 2.65 },
  ],
  wallSegments: [],
  obstacles: [
    { x: 1.4, y: 1.4, w: 2.6, h: 1.2, label: 'Sofa' },
    { x: 2.2, y: 3.6, w: 1.8, h: 1.0, label: 'Coffee Table' },
    { x: 10.4, y: 1.6, w: 3.0, h: 1.3, label: 'Island' },
    { x: 1.2, y: 10.1, w: 2.2, h: 1.1, label: 'Workbench' },
    { x: 12.6, y: 9.6, w: 2.3, h: 1.6, label: 'Bed' },
  ],
};

// ============================================================================
// Live Robot State, Command Queue & Sync Log
// ============================================================================
let robotLastSeenMs = 0;
let lastBroadcastRobotConnected = false;
let pendingCommands = [];
let customDock = null;

function isRobotConnected() {
  return robotLastSeenMs > 0 && Date.now() - robotLastSeenMs <= ROBOT_ONLINE_TTL_MS;
}

function markRobotSeen() {
  const wasConnected = isRobotConnected();
  robotLastSeenMs = Date.now();
  lastBroadcastRobotConnected = true;
  return wasConnected;
}

let state = {
  robotName: 'Kenny-01',
  online: true,
  robotConnected: false,
  armed: false,
  roaming: false,
  roamPausedForRequest: false,
  navState: 'IDLE',
  navDetail: '',
  missingSensors: [],
  sensorHealth: {},
  hardwareFault: null,
  hardwareRecovery: null,
  walkingPeople: [],
  lanUrls: [],
  battery: 88,
  status: 'idle',
  pose: { x: 1.6, y: 7.8, yaw: 0 },
  userPose: { x: 5.6, y: 4.3, yaw: -Math.PI / 4 },
  activeGoal: null,
  plannedPath: [],
  progress: 0,
  remainingMeters: 0,
  waypoints: [
    { id: 'wp-dock', name: 'Charging Dock', x: 1.5, y: 7.8, yaw: 0, category: 'dock' },
    { id: 'wp-living', name: 'Living Center', x: 5.4, y: 4.2, yaw: -0.5, category: 'room' },
    { id: 'wp-kitchen', name: 'Kitchen Pass', x: 11.8, y: 4.2, yaw: 1.57, category: 'room' },
    { id: 'wp-lab', name: 'Kenny Lab', x: 5.2, y: 10.3, yaw: 3.14, category: 'room' },
    { id: 'wp-bedroom', name: 'Bedroom Entry', x: 10.6, y: 10.2, yaw: 0, category: 'room' },
  ],
  syncLog: [
    {
      id: 'init-1',
      timestamp: new Date().toISOString(),
      direction: 'inbound',
      title: 'Sync API ready',
      detail: 'Waiting for Kenny Pi5 bridge or demo goal',
      status: 'info',
    },
  ],
  lastUpdatedAt: new Date().toISOString(),
};

function persistAutosavedMap() {
  try {
    fs.mkdirSync(path.dirname(MAP_CACHE_FILE), { recursive: true });
    const tmp = `${MAP_CACHE_FILE}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        { savedMap, waypoints: state.waypoints, customDock, savedAt: new Date().toISOString() },
        null,
        2
      )
    );
    fs.renameSync(tmp, MAP_CACHE_FILE);
  } catch (err) {
    console.warn('[Kenny Sync API] Failed to autosave map:', err?.message || err);
  }
}

function loadAutosavedMap() {
  try {
    if (!fs.existsSync(MAP_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(MAP_CACHE_FILE, 'utf8'));
    if (raw?.savedMap && typeof raw.savedMap.widthMeters === 'number') {
      savedMap = raw.savedMap;
      if (raw.customDock && typeof raw.customDock.x === 'number' && typeof raw.customDock.y === 'number') {
        customDock = raw.customDock;
      }
      if (Array.isArray(raw.waypoints) && raw.waypoints.length > 0) {
        state.waypoints = raw.waypoints;
      }
      console.log(`[Kenny Sync API] Loaded autosaved map "${savedMap.name}" from ${MAP_CACHE_FILE}`);
    }
  } catch (err) {
    console.warn('[Kenny Sync API] Could not load autosaved map:', err?.message || err);
  }
}

loadAutosavedMap();

function currentStatePayload() {
  const connected = isRobotConnected();
  return {
    ...state,
    online: connected,
    robotConnected: connected,
  };
}

function addLog(direction, title, detail, status = 'ok') {
  const entry = {
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    direction,
    title,
    detail,
    status,
  };
  state.syncLog = [entry, ...state.syncLog].slice(0, 30);
  return entry;
}

function enqueueRobotCommand(cmd) {
  const full = {
    id: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    ...cmd,
  };
  // Replace older unacked navigation commands so only the newest goal/cancel executes
  if (full.type === 'goal' || full.type === 'return_to_base' || full.type === 'cancel') {
    pendingCommands = pendingCommands.filter(
      (c) => c.type !== 'goal' && c.type !== 'return_to_base' && c.type !== 'cancel'
    );
  } else if (full.type === 'roam') {
    pendingCommands = pendingCommands.filter((c) => c.type !== 'roam');
  } else if (full.type === 'find_hardware') {
    pendingCommands = pendingCommands.filter((c) => c.type !== 'find_hardware');
  }
  pendingCommands.push(full);
  return full;
}

// ============================================================================
// Coordinate Bounds & Simple Grid A* Path Planner (for demo/fallback mode)
// ============================================================================
const GRID_STEP = 0.4;
const ROBOT_RADIUS = 0.28;

function clampToMap(x, y) {
  const ox = Array.isArray(savedMap.origin) ? Number(savedMap.origin[0]) || 0 : 0;
  const oy = Array.isArray(savedMap.origin) ? Number(savedMap.origin[1]) || 0 : 0;
  const margin = Math.min(0.25, savedMap.widthMeters * 0.05, savedMap.heightMeters * 0.05);
  return {
    x: Number(Math.max(ox + margin, Math.min(ox + savedMap.widthMeters - margin, x)).toFixed(3)),
    y: Number(Math.max(oy + margin, Math.min(oy + savedMap.heightMeters - margin, y)).toFixed(3)),
  };
}

function isBlocked(x, y) {
  const ox = Array.isArray(savedMap.origin) ? Number(savedMap.origin[0]) || 0 : 0;
  const oy = Array.isArray(savedMap.origin) ? Number(savedMap.origin[1]) || 0 : 0;
  if (
    x < ox + 0.3 ||
    x > ox + savedMap.widthMeters - 0.3 ||
    y < oy + 0.3 ||
    y > oy + savedMap.heightMeters - 0.3
  ) {
    return true;
  }
  const boxes = [...(savedMap.walls || []), ...(savedMap.obstacles || [])];
  for (const b of boxes) {
    if (
      x >= b.x - ROBOT_RADIUS &&
      x <= b.x + b.w + ROBOT_RADIUS &&
      y >= b.y - ROBOT_RADIUS &&
      y <= b.y + b.h + ROBOT_RADIUS
    ) {
      return true;
    }
  }
  return false;
}

function computePath(start, goal) {
  if (savedMap.coordinateFrame === 'ros') {
    // Real Pi5 computes its own obstacle-aware A* on the live OccupancyGrid
    return [
      { x: start.x, y: start.y },
      { x: goal.x, y: goal.y },
    ];
  }

  const cols = Math.ceil(savedMap.widthMeters / GRID_STEP);
  const rows = Math.ceil(savedMap.heightMeters / GRID_STEP);

  const toCell = (p) => ({
    c: Math.max(1, Math.min(cols - 2, Math.round(p.x / GRID_STEP))),
    r: Math.max(1, Math.min(rows - 2, Math.round(p.y / GRID_STEP))),
  });
  const toWorld = (c, r) => ({
    x: Number((c * GRID_STEP).toFixed(2)),
    y: Number((r * GRID_STEP).toFixed(2)),
  });

  const s = toCell(start);
  const g = toCell(goal);
  const key = (c, r) => `${c},${r}`;

  const open = [{ c: s.c, r: s.r, g: 0, f: Math.hypot(g.c - s.c, g.r - s.r) }];
  const cameFrom = new Map();
  const gScore = new Map([[key(s.c, s.r), 0]]);
  const closed = new Set();

  const dirs = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, 1.414],
    [1, -1, 1.414],
    [-1, 1, 1.414],
    [-1, -1, 1.414],
  ];

  let found = false;
  let iterations = 0;

  while (open.length > 0 && iterations < 3000) {
    iterations++;
    open.sort((a, b) => a.f - b.f);
    const current = open.shift();
    const cKey = key(current.c, current.r);
    if (closed.has(cKey)) continue;
    closed.add(cKey);

    if (current.c === g.c && current.r === g.r) {
      found = true;
      break;
    }

    for (const [dc, dr, cost] of dirs) {
      const nc = current.c + dc;
      const nr = current.r + dr;
      if (nc < 1 || nc >= cols - 1 || nr < 1 || nr >= rows - 1) continue;
      const nKey = key(nc, nr);
      if (closed.has(nKey)) continue;

      const world = toWorld(nc, nr);
      const isGoalCell = nc === g.c && nr === g.r;
      if (!isGoalCell && isBlocked(world.x, world.y)) continue;

      const tentativeG = current.g + cost;
      if (tentativeG < (gScore.get(nKey) ?? Infinity)) {
        cameFrom.set(nKey, { c: current.c, r: current.r });
        gScore.set(nKey, tentativeG);
        open.push({
          c: nc,
          r: nr,
          g: tentativeG,
          f: tentativeG + Math.hypot(g.c - nc, g.r - nr),
        });
      }
    }
  }

  if (!found) {
    return [
      { x: start.x, y: start.y },
      { x: goal.x, y: goal.y },
    ];
  }

  const raw = [];
  let curr = { c: g.c, r: g.r };
  while (curr) {
    raw.unshift(toWorld(curr.c, curr.r));
    curr = cameFrom.get(key(curr.c, curr.r));
  }
  raw[0] = { x: start.x, y: start.y };
  raw[raw.length - 1] = { x: goal.x, y: goal.y };
  return raw;
}

function pathLength(pts) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return total;
}

function pickDemoRoamGoal() {
  const ox = Array.isArray(savedMap.origin) ? Number(savedMap.origin[0]) || 0 : 0;
  const oy = Array.isArray(savedMap.origin) ? Number(savedMap.origin[1]) || 0 : 0;
  const minR = 1.0;
  const maxR = 2.8;

  for (let attempt = 0; attempt < 36; attempt++) {
    const angle = Math.random() * Math.PI * 2;
    const dist = minR + Math.random() * (maxR - minR);
    const cand = clampToMap(state.pose.x + Math.cos(angle) * dist, state.pose.y + Math.sin(angle) * dist);
    if (Math.hypot(cand.x - state.pose.x, cand.y - state.pose.y) < 0.75) continue;
    if (isBlocked(cand.x, cand.y)) continue;
    const path = computePath(state.pose, cand);
    const len = pathLength(path);
    if (path.length >= 2 && len <= dist * 2.0 + 1.0) {
      // Check intermediate points are not blocked
      let free = true;
      for (let i = 1; i < path.length - 1; i++) {
        if (isBlocked(path[i].x, path[i].y)) {
          free = false;
          break;
        }
      }
      if (free) {
        return {
          x: cand.x,
          y: cand.y,
          yaw: Number(Math.atan2(cand.y - state.pose.y, cand.x - state.pose.x).toFixed(3)),
          path,
          len,
        };
      }
    }
  }
  // Fallback: stay within bounds near center
  const fallback = clampToMap(ox + savedMap.widthMeters * 0.5, oy + savedMap.heightMeters * 0.5);
  const path = computePath(state.pose, fallback);
  return {
    x: fallback.x,
    y: fallback.y,
    yaw: 0,
    path,
    len: pathLength(path),
  };
}

let nextDemoRoamAtMs = 0;

function startNextDemoRoamGoal() {
  const pick = pickDemoRoamGoal();
  const now = new Date().toISOString();
  totalGoalDistance = pick.len;
  pathIndex = 1;
  state.activeGoal = {
    id: `roam-${Date.now()}`,
    x: pick.x,
    y: pick.y,
    yaw: pick.yaw,
    label: 'Roaming Nearby',
    sourceDevice: 'Kenny Roam',
    createdAt: now,
    syncedBackAt: now,
    status: 'navigating',
    distanceMeters: Number(pick.len.toFixed(2)),
    isRoam: true,
  };
  state.plannedPath = pick.path;
  state.status = 'navigating';
  state.navState = 'ROAMING';
  state.navDetail = `Roaming to nearby spot (${pick.x.toFixed(1)}m, ${pick.y.toFixed(1)}m)`;
  state.progress = 0;
  state.remainingMeters = Number(pick.len.toFixed(2));
  state.lastUpdatedAt = now;
  broadcast('state', currentStatePayload());
}

// ============================================================================
// Server-Sent Events (SSE) for Real-Time Sync to App Devices
// ============================================================================
const clients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

// ============================================================================
// Fallback Demo Simulator (ONLY runs when no real Pi5 robot is connected)
// ============================================================================
let pathIndex = 1;
let totalGoalDistance = 0;

setInterval(() => {
  if (!ALLOW_SIMULATION || isRobotConnected()) {
    return;
  }
  if (state.roaming && !state.roamPausedForRequest && state.status !== 'navigating') {
    if (Date.now() >= nextDemoRoamAtMs) {
      startNextDemoRoamGoal();
    }
    return;
  }
  if (state.status !== 'navigating' || !state.activeGoal || state.plannedPath.length < 2) {
    return;
  }

  const speed = 0.16;
  const target = state.plannedPath[pathIndex];
  if (!target) return;

  const dx = target.x - state.pose.x;
  const dy = target.y - state.pose.y;
  const dist = Math.hypot(dx, dy);

  if (dist <= speed) {
    state.pose.x = Number(target.x.toFixed(2));
    state.pose.y = Number(target.y.toFixed(2));
    pathIndex++;

    if (pathIndex >= state.plannedPath.length) {
      const wasRoamGoal = Boolean(state.activeGoal.isRoam);
      state.pose.yaw = state.activeGoal.yaw;
      state.status = 'reached';
      state.activeGoal.status = 'reached';
      state.progress = 1;
      state.remainingMeters = 0;
      state.lastUpdatedAt = new Date().toISOString();
      if (wasRoamGoal && state.roaming && !state.roamPausedForRequest) {
        state.navState = 'ROAM_WAIT';
        state.navDetail = 'Picking next nearby roam spot…';
        nextDemoRoamAtMs = Date.now() + 1200;
        broadcast('state', currentStatePayload());
        return;
      }
      if (state.roaming && state.roamPausedForRequest) {
        state.navState = 'WAITING_GESTURE';
        state.navDetail = 'Arrived — waiting for OK or Like gesture to resume roaming';
      }
      addLog(
        'robot',
        'Kenny reached set goal (demo)',
        `Arrived at ${state.activeGoal.label} (${state.activeGoal.x.toFixed(2)}m, ${state.activeGoal.y.toFixed(2)}m)`,
        'ok'
      );
      const snap = currentStatePayload();
      broadcast('goal_reached', snap);
      broadcast('state', snap);
      return;
    }
  } else {
    state.pose.x = Number((state.pose.x + (dx / dist) * speed).toFixed(2));
    state.pose.y = Number((state.pose.y + (dy / dist) * speed).toFixed(2));
    state.pose.yaw = Number(Math.atan2(dy, dx).toFixed(3));
  }

  const remainingPts = [{ x: state.pose.x, y: state.pose.y }, ...state.plannedPath.slice(pathIndex)];
  const rem = pathLength(remainingPts);
  state.remainingMeters = Number(rem.toFixed(2));
  state.progress =
    totalGoalDistance > 0 ? Number(Math.max(0, Math.min(0.99, 1 - rem / totalGoalDistance)).toFixed(3)) : 0;
  state.lastUpdatedAt = new Date().toISOString();
  broadcast('state', currentStatePayload());
}, 100);

// ============================================================================
// Robot Presence Watchdog (broadcasts immediately when KENNY goes offline)
// ============================================================================
setInterval(() => {
  const connected = isRobotConnected();
  if (lastBroadcastRobotConnected && !connected) {
    lastBroadcastRobotConnected = false;
    state.lastUpdatedAt = new Date().toISOString();
    addLog('robot', 'KENNY Pi5 offline', 'Heartbeat timed out — robot appears powered off or disconnected', 'warn');
    broadcast('state', currentStatePayload());
  }
}, 2000);

// ============================================================================
// REST API Endpoints (App <-> Render Cloud)
// ============================================================================
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const connected = isRobotConnected();
  res.json({
    ok: true,
    robot: state.robotName,
    robotConnected: connected,
    robotLastSeenAt: robotLastSeenMs ? new Date(robotLastSeenMs).toISOString() : null,
    robotOnlineTtlMs: ROBOT_ONLINE_TTL_MS,
    mapId: savedMap.id,
    needsMap: savedMap.coordinateFrame !== 'ros',
    connectedClients: clients.size,
    pendingCommands: pendingCommands.length,
    simulationMode: ALLOW_SIMULATION && !connected,
    authRequired: Boolean(API_TOKEN),
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/map', (_req, res) => {
  res.json(savedMap);
});

app.post('/api/map', (req, res) => {
  const body = req.body || {};
  savedMap = {
    ...savedMap,
    id: body.id || `custom-map-${Date.now()}`,
    name: body.name || 'Custom_Saved_Map.yaml',
    resolution: Number(body.resolution) || 0.05,
    widthMeters: Number(body.widthMeters) || savedMap.widthMeters,
    heightMeters: Number(body.heightMeters) || savedMap.heightMeters,
    origin: Array.isArray(body.origin) ? body.origin : savedMap.origin,
    coordinateFrame: body.coordinateFrame || savedMap.coordinateFrame || 'screen',
    imageDataUrl: body.imageDataUrl !== undefined ? body.imageDataUrl : savedMap.imageDataUrl,
    rooms: Array.isArray(body.rooms) ? body.rooms : body.imageDataUrl ? [] : savedMap.rooms,
    walls: Array.isArray(body.walls) ? body.walls : body.imageDataUrl ? [] : savedMap.walls,
    wallSegments: Array.isArray(body.wallSegments)
      ? body.wallSegments
      : body.imageDataUrl
        ? []
        : savedMap.wallSegments || [],
    obstacles: Array.isArray(body.obstacles)
      ? body.obstacles
      : body.imageDataUrl
        ? []
        : savedMap.obstacles,
    updatedAt: new Date().toISOString(),
  };
  addLog(
    'inbound',
    'Saved map updated',
    `Synced ${savedMap.name} (${savedMap.widthMeters.toFixed(1)}m × ${savedMap.heightMeters.toFixed(1)}m)`,
    'ok'
  );
  persistAutosavedMap();
  broadcast('map', savedMap);
  broadcast('state', currentStatePayload());
  res.json(savedMap);
});

app.post('/api/map/reset', (_req, res) => {
  const now = new Date().toISOString();
  const realRobot = isRobotConnected();

  savedMap = {
    id: `kenny-slam-reset-${Date.now()}`,
    name: 'Kenny SLAM Map',
    resolution: 0.05,
    widthMeters: 10,
    heightMeters: 10,
    origin: [-5, -5, 0],
    coordinateFrame: 'ros',
    imageDataUrl: null,
    rooms: [],
    walls: [],
    wallSegments: [],
    obstacles: [],
    updatedAt: now,
  };

  state.activeGoal = null;
  state.plannedPath = [];
  state.walkingPeople = [];
  state.roaming = false;
  state.roamPausedForRequest = false;
  state.status = 'idle';
  state.navState = 'IDLE';
  state.navDetail = realRobot
    ? 'Resetting SLAM map on Kenny Pi5…'
    : 'Map cleared — waiting for new SLAM scan';
  state.remainingMeters = 0;
  state.progress = 0;
  state.lastUpdatedAt = now;

  if (realRobot) {
    enqueueRobotCommand({ type: 'reset_map' });
  }

  addLog(
    'outbound',
    'Map reset requested',
    realRobot ? 'Clearing cached & live SLAM map on Kenny Pi5' : 'Cleared saved map locally',
    'warn'
  );
  persistAutosavedMap();
  const snap = currentStatePayload();
  broadcast('map', savedMap);
  broadcast('state', snap);
  res.json({
    ok: true,
    dispatchedToRobot: realRobot,
    map: savedMap,
    state: snap,
    message: state.navDetail,
  });
});

app.get('/api/state', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(currentStatePayload());
});

app.post('/api/user-pose', (req, res) => {
  const { x, y, yaw = 0 } = req.body || {};
  if (typeof x !== 'number' || typeof y !== 'number') {
    return res.status(400).json({ error: 'x and y must be numbers' });
  }
  const clamped = clampToMap(x, y);
  state.userPose = {
    x: clamped.x,
    y: clamped.y,
    yaw: Number(yaw),
  };
  state.lastUpdatedAt = new Date().toISOString();
  broadcast('state', currentStatePayload());
  return res.json(state.userPose);
});

app.post('/api/goal', (req, res) => {
  const {
    x,
    y,
    yaw = 0,
    label = 'Pinpoint Goal',
    deviceId = 'This Device',
    returnToBase = false,
  } = req.body || {};

  if (typeof x !== 'number' || typeof y !== 'number') {
    return res.status(400).json({ error: 'x and y coordinates are required' });
  }

  const dockTarget = customDock || { x: 0, y: 0, yaw: 0 };
  const clamped = returnToBase && savedMap.coordinateFrame === 'ros'
    ? { x: dockTarget.x, y: dockTarget.y }
    : clampToMap(x, y);
  const clampedYaw = Number(Number((returnToBase && customDock ? customDock.yaw : yaw) || 0).toFixed(3));
  const now = new Date().toISOString();
  const realRobot = isRobotConnected();

  const path = computePath(state.pose, clamped);
  totalGoalDistance = pathLength(path);
  pathIndex = 1;

  const goal = {
    id: `goal-${Date.now()}`,
    x: clamped.x,
    y: clamped.y,
    yaw: clampedYaw,
    label,
    sourceDevice: deviceId,
    createdAt: now,
    syncedBackAt: now,
    status: realRobot ? 'pending' : 'navigating',
    distanceMeters: Number(totalGoalDistance.toFixed(2)),
  };

  state.activeGoal = goal;
  state.plannedPath = path;
  state.status = 'navigating';
  state.progress = 0;
  state.remainingMeters = Number(totalGoalDistance.toFixed(2));
  if (state.roaming) {
    state.roamPausedForRequest = true;
  }
  state.navDetail = realRobot ? `Dispatching "${label}" to Kenny Pi5…` : `Navigating to "${label}"`;
  state.lastUpdatedAt = now;

  if (realRobot) {
    enqueueRobotCommand({
      type: returnToBase ? 'return_to_base' : 'goal',
      goalId: goal.id,
      x: clamped.x,
      y: clamped.y,
      yaw: clampedYaw,
      label,
    });
    addLog(
      'outbound',
      'Goal queued for Kenny',
      `"${label}" (${clamped.x.toFixed(2)}m, ${clamped.y.toFixed(2)}m) from ${deviceId}`,
      'info'
    );
  } else {
    addLog(
      'outbound',
      'Goal received by API',
      `Pinpoint "${label}" (${clamped.x.toFixed(2)}m, ${clamped.y.toFixed(2)}m) — ${ALLOW_SIMULATION ? 'demo mode' : 'waiting for Kenny'}`,
      ALLOW_SIMULATION ? 'info' : 'warn'
    );
  }

  const snap = currentStatePayload();
  broadcast('goal_synced', { goal, state: snap });
  broadcast('state', snap);

  return res.status(201).json({
    ok: true,
    goal,
    state: snap,
    dispatchedToRobot: realRobot,
  });
});

app.delete('/api/goal', (_req, res) => {
  if (state.activeGoal) {
    state.activeGoal.status = 'canceled';
  }
  state.roaming = false;
  state.roamPausedForRequest = false;
  state.status = 'canceled';
  state.plannedPath = [];
  state.remainingMeters = 0;
  state.navDetail = 'Stopped by user';
  state.lastUpdatedAt = new Date().toISOString();

  if (isRobotConnected()) {
    enqueueRobotCommand({ type: 'cancel' });
  }
  addLog('robot', 'Navigation goal canceled', 'Kenny stop command issued', 'warn');

  const snap = currentStatePayload();
  broadcast('state', snap);
  res.json({ ok: true, state: snap });
});

app.post('/api/roam', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const now = new Date().toISOString();
  const realRobot = isRobotConnected();

  state.roaming = enabled;
  state.roamPausedForRequest = false;
  state.lastUpdatedAt = now;

  if (enabled) {
    state.navState = 'ROAMING';
    state.navDetail = realRobot
      ? 'Starting roaming mode on Kenny Pi5…'
      : 'Roaming mode active — picking nearby free path';
    if (realRobot) {
      enqueueRobotCommand({ type: 'roam', enabled: true });
    } else if (ALLOW_SIMULATION) {
      nextDemoRoamAtMs = Date.now();
      startNextDemoRoamGoal();
    }
    addLog('outbound', 'Roaming mode enabled', 'Kenny will roam nearby free paths and prioritize requests', 'ok');
  } else {
    if (state.activeGoal?.isRoam) {
      state.activeGoal.status = 'canceled';
      state.status = 'idle';
      state.plannedPath = [];
      state.remainingMeters = 0;
    }
    state.navState = 'IDLE';
    state.navDetail = 'Roaming mode stopped';
    if (realRobot) {
      enqueueRobotCommand({ type: 'roam', enabled: false });
    }
    addLog('outbound', 'Roaming mode disabled', 'Kenny stopped roaming', 'info');
  }

  const snap = currentStatePayload();
  broadcast('state', snap);
  return res.json({ ok: true, roaming: state.roaming, state: snap, dispatchedToRobot: realRobot });
});

app.post('/api/hardware/find', (req, res) => {
  const body = req.body || {};
  const missing = Array.isArray(body.missing)
    ? body.missing.map((s) => String(s).trim()).filter(Boolean)
    : Array.isArray(state.missingSensors)
      ? state.missingSensors
      : [];
  const codes = Array.isArray(body.codes)
    ? body.codes.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
    : [];
  const now = new Date().toISOString();
  const realRobot = isRobotConnected();
  const label = codes.length > 0 ? codes.join(', ') : missing.length > 0 ? missing.join(', ') : 'Hardware';

  enqueueRobotCommand({
    type: 'find_hardware',
    missing,
    codes,
  });

  state.hardwareRecovery = {
    status: 'searching',
    target: missing,
    codes,
    message: realRobot
      ? `Finding missing ${label} on Kenny Pi5…`
      : `Queued find request for ${label} (waiting for Pi5)…`,
    updatedAt: now,
  };
  state.lastUpdatedAt = now;

  addLog('outbound', `Find missing ${label}`, state.hardwareRecovery.message, 'info');
  const snap = currentStatePayload();
  broadcast('state', snap);
  return res.json({
    ok: true,
    dispatchedToRobot: realRobot,
    recovery: state.hardwareRecovery,
    state: snap,
  });
});

app.post('/api/dock', (req, res) => {
  const { x, y, yaw = 0, name = 'Base Dock' } = req.body || {};
  if (typeof x !== 'number' || typeof y !== 'number') {
    return res.status(400).json({ error: 'x and y coordinates are required' });
  }
  const clamped = clampToMap(x, y);
  const dockWp = {
    id: 'wp-dock',
    name: String(name || 'Base Dock').trim().slice(0, 32),
    x: clamped.x,
    y: clamped.y,
    yaw: Number(Number(yaw || 0).toFixed(3)),
    category: 'dock',
  };
  customDock = { x: dockWp.x, y: dockWp.y, yaw: dockWp.yaw };
  const others = state.waypoints.filter((w) => w.category !== 'dock' && w.id !== 'wp-dock');
  state.waypoints = [dockWp, ...others];
  state.lastUpdatedAt = new Date().toISOString();
  addLog('outbound', 'Base Dock updated', `Set Base to (${dockWp.x.toFixed(2)}m, ${dockWp.y.toFixed(2)}m)`, 'ok');
  persistAutosavedMap();
  const snap = currentStatePayload();
  broadcast('state', snap);
  return res.json({ ok: true, dock: dockWp, state: snap });
});

app.post('/api/waypoints', (req, res) => {
  const { name, x, y, yaw = 0 } = req.body || {};
  if (!name || typeof x !== 'number' || typeof y !== 'number') {
    return res.status(400).json({ error: 'name, x, and y are required' });
  }
  const wp = {
    id: `wp-${Date.now()}`,
    name: String(name).trim().slice(0, 32),
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
    yaw: Number(yaw),
    category: 'custom',
  };
  state.waypoints = [...state.waypoints, wp];
  addLog('outbound', 'Waypoint saved', `Saved "${wp.name}" at (${wp.x}m, ${wp.y}m)`, 'info');
  broadcast('state', currentStatePayload());
  res.status(201).json(wp);
});

app.delete('/api/waypoints/:id', (req, res) => {
  state.waypoints = state.waypoints.filter((w) => w.id !== req.params.id);
  broadcast('state', currentStatePayload());
  res.json({ ok: true });
});

// ============================================================================
// Robot Bridge Endpoints (Kenny Pi5 <-> Render Cloud)
// ============================================================================
app.post('/api/robot/heartbeat', (req, res) => {
  const body = req.body || {};
  const wasConnected = markRobotSeen();

  if (body.robotName) state.robotName = String(body.robotName);
  if (typeof body.battery === 'number') {
    state.battery = Math.max(0, Math.min(100, Math.round(body.battery)));
  }
  if (typeof body.armed === 'boolean') state.armed = body.armed;

  if (!wasConnected) {
    state.lastUpdatedAt = new Date().toISOString();
    addLog('robot', 'KENNY Pi5 online', 'Robot heartbeat received', 'ok');
    broadcast('state', currentStatePayload());
  }

  return res.json({
    ok: true,
    robotConnected: true,
    ttlMs: ROBOT_ONLINE_TTL_MS,
    needsMap: savedMap.coordinateFrame !== 'ros',
    mapId: savedMap.id,
    commands: pendingCommands,
  });
});

app.post('/api/robot/offline', (req, res) => {
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim()
    : 'Robot shutting down';
  const wasConnected = isRobotConnected();
  robotLastSeenMs = 0;
  lastBroadcastRobotConnected = false;
  state.armed = false;
  state.lastUpdatedAt = new Date().toISOString();

  if (wasConnected) {
    addLog('robot', 'KENNY Pi5 offline', reason, 'warn');
  }
  broadcast('state', currentStatePayload());

  return res.json({ ok: true, robotConnected: false });
});

app.post('/api/robot/map', (req, res) => {
  const body = req.body || {};
  const wasConnected = markRobotSeen();

  if (
    typeof body.widthMeters !== 'number' ||
    typeof body.heightMeters !== 'number' ||
    body.widthMeters <= 0 ||
    body.heightMeters <= 0
  ) {
    return res.status(400).json({ error: 'widthMeters and heightMeters must be positive numbers' });
  }

  savedMap = {
    id: body.id || `kenny-slam-${Date.now()}`,
    name: body.name || 'Kenny_Live_Room_Map',
    resolution: Number(body.resolution) || 0.05,
    widthMeters: Number(body.widthMeters),
    heightMeters: Number(body.heightMeters),
    origin: Array.isArray(body.origin) && body.origin.length >= 2
      ? [Number(body.origin[0]), Number(body.origin[1]), Number(body.origin[2] || 0)]
      : [0, 0, 0],
    coordinateFrame: body.coordinateFrame || 'ros',
    updatedAt: new Date().toISOString(),
    imageDataUrl: null,
    rooms: Array.isArray(body.rooms) ? body.rooms : [],
    walls: Array.isArray(body.walls) ? body.walls : [],
    wallSegments: Array.isArray(body.wallSegments) ? body.wallSegments : [],
    obstacles: Array.isArray(body.obstacles) ? body.obstacles : [],
  };

  if (Array.isArray(body.waypoints) && body.waypoints.length > 0) {
    state.waypoints = body.waypoints;
  } else if (savedMap.coordinateFrame === 'ros') {
    // Ensure Base Dock is at ROS origin (0, 0, 0) plus detected room centers
    const roomWaypoints = savedMap.rooms.slice(0, 4).map((r, idx) => ({
      id: `wp-room-${r.id || idx}`,
      name: r.name || `Room ${idx + 1}`,
      x: Number((r.centerX ?? (r.x + r.w / 2)).toFixed(2)),
      y: Number((r.centerY ?? (r.y + r.h / 2)).toFixed(2)),
      yaw: 0,
      category: 'room',
    }));
    const dockWp = {
      id: 'wp-dock',
      name: 'Base Dock',
      x: customDock ? customDock.x : 0,
      y: customDock ? customDock.y : 0,
      yaw: customDock ? customDock.yaw : 0,
      category: 'dock',
    };
    state.waypoints = [dockWp, ...roomWaypoints];
  }

  state.lastUpdatedAt = savedMap.updatedAt;
  if (!wasConnected) {
    addLog('robot', 'Kenny Pi5 connected', 'Live room-map sync bridge is online', 'ok');
  }
  addLog(
    'inbound',
    'Room map synced from Kenny',
    `${savedMap.name}: ${savedMap.rooms.length} room(s), ${(savedMap.wallSegments?.length || savedMap.walls?.length || 0)} walls (${savedMap.widthMeters.toFixed(1)}m × ${savedMap.heightMeters.toFixed(1)}m)`,
    'ok'
  );

  persistAutosavedMap();
  broadcast('map', savedMap);
  broadcast('state', currentStatePayload());

  return res.json({
    ok: true,
    mapId: savedMap.id,
    autosaved: true,
    commands: pendingCommands,
  });
});

app.post('/api/robot/state', (req, res) => {
  const body = req.body || {};
  const wasConnected = markRobotSeen();

  if (body.robotName) state.robotName = String(body.robotName);
  if (typeof body.battery === 'number') state.battery = Math.max(0, Math.min(100, Math.round(body.battery)));
  if (typeof body.armed === 'boolean') state.armed = body.armed;
  if (typeof body.roaming === 'boolean') state.roaming = body.roaming;
  if (typeof body.roamPausedForRequest === 'boolean') {
    state.roamPausedForRequest = body.roamPausedForRequest;
  }
  if (typeof body.navState === 'string') state.navState = body.navState;
  if (typeof body.navDetail === 'string') state.navDetail = body.navDetail;
  if (Array.isArray(body.missingSensors)) {
    state.missingSensors = body.missingSensors.map((s) => String(s).trim()).filter(Boolean);
    if (
      state.missingSensors.length === 0 &&
      state.hardwareRecovery &&
      state.hardwareRecovery.status !== 'idle' &&
      !body.hardwareRecovery
    ) {
      state.hardwareRecovery = {
        ...state.hardwareRecovery,
        status: 'fixed',
        message: 'All sensors & controllers online',
        updatedAt: new Date().toISOString(),
      };
    }
  }
  if (body.sensorHealth && typeof body.sensorHealth === 'object' && !Array.isArray(body.sensorHealth)) {
    state.sensorHealth = body.sensorHealth;
  }
  if (typeof body.hardwareFault === 'string' || body.hardwareFault === null) {
    state.hardwareFault = body.hardwareFault;
  }
  if (body.hardwareRecovery && typeof body.hardwareRecovery === 'object' && !Array.isArray(body.hardwareRecovery)) {
    state.hardwareRecovery = {
      status: String(body.hardwareRecovery.status || 'idle'),
      target: Array.isArray(body.hardwareRecovery.target) ? body.hardwareRecovery.target : [],
      codes: Array.isArray(body.hardwareRecovery.codes) ? body.hardwareRecovery.codes : [],
      message: String(body.hardwareRecovery.message || ''),
      updatedAt: String(body.hardwareRecovery.updatedAt || new Date().toISOString()),
    };
  } else if (body.hardwareRecovery === null) {
    state.hardwareRecovery = null;
  }
  if (Array.isArray(body.walkingPeople)) {
    state.walkingPeople = body.walkingPeople
      .filter((p) => p && typeof p.x === 'number' && typeof p.y === 'number')
      .slice(0, 20)
      .map((p, idx) => ({
        id: String(p.id || `person-${idx + 1}`),
        x: Number(p.x.toFixed(3)),
        y: Number(p.y.toFixed(3)),
        vx: Number((p.vx || 0).toFixed(2)),
        vy: Number((p.vy || 0).toFixed(2)),
        speed: Number((p.speed || 0).toFixed(2)),
        distance: Number((p.distance || 0).toFixed(2)),
        width: Number((p.width || 0.3).toFixed(2)),
        confidence: Number((p.confidence ?? 0.8).toFixed(2)),
      }));
  }
  if (Array.isArray(body.lanUrls)) {
    state.lanUrls = body.lanUrls.map((u) => String(u).trim()).filter(Boolean).slice(0, 8);
  }

  if (body.roamGoal && typeof body.roamGoal.x === 'number' && typeof body.roamGoal.y === 'number') {
    const nowIso = new Date().toISOString();
    state.activeGoal = {
      id: `roam-pi5-${body.roamGoal.x.toFixed(2)}-${body.roamGoal.y.toFixed(2)}`,
      x: Number(body.roamGoal.x.toFixed(3)),
      y: Number(body.roamGoal.y.toFixed(3)),
      yaw: Number((body.roamGoal.yaw || 0).toFixed(3)),
      label: 'Roaming Nearby',
      sourceDevice: 'Kenny Roam',
      createdAt: state.activeGoal?.isRoam ? state.activeGoal.createdAt : nowIso,
      syncedBackAt: nowIso,
      status: body.status === 'navigating' ? 'navigating' : 'reached',
      isRoam: true,
    };
  }

  if (body.pose && typeof body.pose.x === 'number' && typeof body.pose.y === 'number') {
    state.pose = {
      x: Number(body.pose.x.toFixed(3)),
      y: Number(body.pose.y.toFixed(3)),
      yaw: Number((body.pose.yaw || 0).toFixed(3)),
    };
  }

  if (Array.isArray(body.plannedPath)) {
    state.plannedPath = body.plannedPath
      .filter((p) => p && typeof p.x === 'number' && typeof p.y === 'number')
      .map((p) => ({ x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)) }));
  }

  if (typeof body.remainingMeters === 'number') {
    state.remainingMeters = Number(Math.max(0, body.remainingMeters).toFixed(2));
  }
  if (typeof body.progress === 'number') {
    state.progress = Number(Math.max(0, Math.min(1, body.progress)).toFixed(3));
  }

  const prevStatus = state.status;
  if (typeof body.status === 'string' && ['idle', 'navigating', 'reached', 'canceled'].includes(body.status)) {
    state.status = body.status;
  }

  if (state.activeGoal) {
    if (state.status === 'navigating') {
      state.activeGoal.status = 'navigating';
    } else if (state.status === 'reached') {
      state.activeGoal.status = 'reached';
      state.progress = 1;
      state.remainingMeters = 0;
    } else if (state.status === 'canceled') {
      state.activeGoal.status = 'canceled';
    }
  }

  if (!wasConnected) {
    addLog('robot', 'Kenny Pi5 online', 'Live telemetry & goal relay connected', 'ok');
  }

  if (prevStatus === 'navigating' && state.status === 'reached' && state.activeGoal && !state.activeGoal.isRoam) {
    addLog(
      'robot',
      'Kenny reached set goal',
      state.navDetail || `Arrived at ${state.activeGoal.label} (${state.activeGoal.x.toFixed(2)}m, ${state.activeGoal.y.toFixed(2)}m)`,
      'ok'
    );
    state.lastUpdatedAt = new Date().toISOString();
    const snap = currentStatePayload();
    broadcast('goal_reached', snap);
    broadcast('state', snap);
  } else {
    state.lastUpdatedAt = new Date().toISOString();
    broadcast('state', currentStatePayload());
  }

  return res.json({
    ok: true,
    needsMap: savedMap.coordinateFrame !== 'ros',
    mapId: savedMap.id,
    commands: pendingCommands,
  });
});

app.get('/api/robot/commands', (_req, res) => {
  const wasConnected = markRobotSeen();
  if (!wasConnected) {
    state.lastUpdatedAt = new Date().toISOString();
    addLog('robot', 'KENNY Pi5 online', 'Command poller connected', 'ok');
    broadcast('state', currentStatePayload());
  }
  res.json({ ok: true, commands: pendingCommands });
});

app.post('/api/robot/commands/:id/ack', (req, res) => {
  markRobotSeen();
  const { id } = req.params;
  const { ok = true, message = '' } = req.body || {};
  const cmd = pendingCommands.find((c) => c.id === id);
  pendingCommands = pendingCommands.filter((c) => c.id !== id);

  if (cmd) {
    if (ok) {
      if (cmd.type === 'goal' || cmd.type === 'return_to_base') {
        if (state.activeGoal && state.activeGoal.id === cmd.goalId) {
          state.activeGoal.status = 'navigating';
        }
        state.status = 'navigating';
        state.navDetail = message || `Kenny navigating to ${cmd.label}`;
        addLog(
          'robot',
          'Kenny accepted goal',
          message || `Driving to "${cmd.label}" (${cmd.x.toFixed(2)}m, ${cmd.y.toFixed(2)}m)`,
          'ok'
        );
      } else if (cmd.type === 'cancel') {
        state.roaming = false;
        state.roamPausedForRequest = false;
        state.status = 'canceled';
        state.navDetail = message || 'Stopped on Pi5';
        addLog('robot', 'Kenny halted', message || 'Drive bridge disarmed', 'warn');
      } else if (cmd.type === 'roam') {
        state.roaming = Boolean(cmd.enabled);
        state.roamPausedForRequest = false;
        state.navDetail = message || (cmd.enabled ? 'Roaming mode active on Pi5' : 'Roaming mode stopped on Pi5');
        addLog(
          'robot',
          cmd.enabled ? 'Kenny roaming started' : 'Kenny roaming stopped',
          state.navDetail,
          'ok'
        );
      } else if (cmd.type === 'find_hardware') {
        const recoveryStatus = req.body?.recoveryStatus || 'fixed';
        state.hardwareRecovery = {
          status: recoveryStatus,
          target: cmd.missing || [],
          codes: cmd.codes || [],
          message: message || 'Hardware check complete on Pi5',
          updatedAt: new Date().toISOString(),
        };
        addLog(
          'robot',
          recoveryStatus === 'autofix_triggered' ? 'Auto-fix prompt opened' : 'Hardware check complete',
          state.hardwareRecovery.message,
          recoveryStatus === 'fixed' ? 'ok' : 'warn'
        );
      }
    } else if (cmd.type === 'find_hardware') {
      const recoveryStatus = req.body?.recoveryStatus || 'error';
      state.hardwareRecovery = {
        status: recoveryStatus,
        target: cmd.missing || [],
        codes: cmd.codes || [],
        message: message || 'Hardware discovery failed on Pi5',
        updatedAt: new Date().toISOString(),
      };
      addLog('robot', 'Hardware recovery issue', state.hardwareRecovery.message, 'warn');
    } else {
      state.status = 'canceled';
      if (state.activeGoal && state.activeGoal.id === cmd.goalId) {
        state.activeGoal.status = 'canceled';
      }
      state.navDetail = message || 'Robot rejected goal';
      addLog('robot', 'Goal could not start', message || 'Check Pi5 drive bridge / sensors', 'warn');
    }
    state.lastUpdatedAt = new Date().toISOString();
    broadcast('state', currentStatePayload());
  }

  res.json({ ok: true, remaining: pendingCommands.length });
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  clients.add(res);
  res.write(
    `event: connected\ndata: ${JSON.stringify({ map: savedMap, state: currentStatePayload() })}\n\n`
  );

  const keepAlive = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(keepAlive);
      clients.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAlive);
    clients.delete(res);
  });
});

// ============================================================================
// Root Status Endpoint (API-only Render Service)
// ============================================================================
app.get('/', (_req, res) => {
  res.json({
    service: 'kenny-new-api',
    ok: true,
    robot: state.robotName,
    robotConnected: isRobotConnected(),
    mapId: savedMap.id,
    endpoints: {
      health: '/api/health',
      map: '/api/map',
      state: '/api/state',
      goal: '/api/goal',
      roam: '/api/roam',
      events: '/api/events',
      robotMap: '/api/robot/map',
      robotState: '/api/robot/state',
      robotHeartbeat: '/api/robot/heartbeat',
      robotOffline: '/api/robot/offline',
    },
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Kenny Sync API] Listening on http://0.0.0.0:${PORT}`);
  if (API_TOKEN) {
    console.log('[Kenny Sync API] Bearer token auth ENABLED');
  } else {
    console.log('[Kenny Sync API] Bearer token auth disabled (set KENNY_API_TOKEN to enable)');
  }
});
