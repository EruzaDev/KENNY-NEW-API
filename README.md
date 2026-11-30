# KENNY-NEW-API

Standalone Render-ready Sync API & goal relay connecting **KENNY (Autonomous Waste Collection Robot — Raspberry Pi 5)** and **[Kenny-NEW-App](https://github.com/EruzaDev/Kenny-NEW-App)**.

## How Online / Offline Detection Works

The mobile app shows **KENNY Online** only when **both** conditions are true:
1. **App has internet access** and can reach `GET /api/health` (`Cache-Control: no-store`).
2. **KENNY robot is powered on and active**, confirmed by a recent robot ping (`robotConnected: true`).

If the app has no internet, it displays **Offline • No Internet**.
If the app has internet but KENNY is powered off or stops sending heartbeats for more than **`ROBOT_ONLINE_TTL_MS`** (default `15000` ms / 15 seconds), the server watchdog automatically marks `robotConnected: false`, broadcasts an SSE `state` event to all connected apps, and the app immediately displays **KENNY Offline**.

---

## Guide for KENNY (Raspberry Pi 5 Robot Bridge)

To keep KENNY showing as **Online** when powered on and **Offline** as soon as it shuts down, update the robot bridge script on the Pi 5 with the two changes below.

### 1. Send a Heartbeat Every 3–5 Seconds

Any call to `POST /api/robot/heartbeat`, `POST /api/robot/state`, `POST /api/robot/map`, or `GET /api/robot/commands` refreshes KENNY's online timer (`ROBOT_ONLINE_TTL_MS = 15s`).

If your bridge is idle and not already posting `/api/robot/state` at least every 5 seconds, send a lightweight heartbeat to `POST /api/robot/heartbeat`:

```http
POST https://kenny-new-api.onrender.com/api/robot/heartbeat
Content-Type: application/json
Authorization: Bearer <KENNY_API_TOKEN>   # only if KENNY_API_TOKEN is set

{
  "robotName": "KENNY-01",
  "battery": 88,
  "armed": true
}
```

**Response:**
```json
{
  "ok": true,
  "robotConnected": true,
  "ttlMs": 15000,
  "needsMap": false,
  "mapId": "kenny-slam-...",
  "commands": []
}
```

### 2. Notify Offline Immediately on Clean Shutdown (Recommended)

When KENNY shuts down cleanly (`SIGINT`, `SIGTERM`, or `systemd` stop), call `POST /api/robot/offline` so the mobile app switches to **KENNY Offline** instantly instead of waiting 15 seconds for the heartbeat TTL to expire:

```http
POST https://kenny-new-api.onrender.com/api/robot/offline
Content-Type: application/json
Authorization: Bearer <KENNY_API_TOKEN>   # only if KENNY_API_TOKEN is set

{
  "reason": "Pi5 bridge shutting down"
}
```

If KENNY loses power or Wi-Fi unexpectedly (hard power-off), the API's built-in 2-second watchdog automatically detects the missed heartbeat after 15 seconds and broadcasts **KENNY Offline** to all apps.

### Example Python Snippet for Pi 5 Bridge

```python
import atexit
import os
import signal
import threading
import time
import requests

API_BASE = os.getenv("KENNY_API_BASE", "https://kenny-new-api.onrender.com/api").rstrip("/")
API_TOKEN = os.getenv("KENNY_API_TOKEN", "").strip()
HEARTBEAT_INTERVAL_S = 5.0

HEADERS = {"Content-Type": "application/json"}
if API_TOKEN:
    HEADERS["Authorization"] = f"Bearer {API_TOKEN}"

_stop_event = threading.Event()


def send_heartbeat(battery=None, armed=False):
    payload = {"robotName": "KENNY-01", "armed": armed}
    if battery is not None:
        payload["battery"] = battery
    try:
        r = requests.post(
            f"{API_BASE}/robot/heartbeat",
            json=payload,
            headers=HEADERS,
            timeout=5,
        )
        return r.json() if r.ok else None
    except Exception:
        return None


def notify_offline(reason="KENNY powered off"):
    try:
        requests.post(
            f"{API_BASE}/robot/offline",
            json={"reason": reason},
            headers=HEADERS,
            timeout=3,
        )
    except Exception:
        pass


def start_heartbeat_thread(get_battery=lambda: None, get_armed=lambda: False):
    def _loop():
        while not _stop_event.is_set():
            send_heartbeat(battery=get_battery(), armed=get_armed())
            _stop_event.wait(HEARTBEAT_INTERVAL_S)

    t = threading.Thread(target=_loop, daemon=True)
    t.start()

    def _shutdown(*_args):
        _stop_event.set()
        notify_offline("Pi5 bridge stopped")

    atexit.register(_shutdown)
    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
```

### Quick Verification (`curl`)

```bash
# 1. Check health (robotConnected should be false when KENNY is off)
curl -s https://kenny-new-api.onrender.com/api/health

# 2. Simulate KENNY turning on
curl -s -X POST https://kenny-new-api.onrender.com/api/robot/heartbeat \
  -H "Content-Type: application/json" \
  -d '{"robotName":"KENNY-01","battery":90}'

# 3. Verify robotConnected is now true
curl -s https://kenny-new-api.onrender.com/api/health

# 4. Simulate KENNY turning off
curl -s -X POST https://kenny-new-api.onrender.com/api/robot/offline \
  -H "Content-Type: application/json" \
  -d '{"reason":"Manual shutdown test"}'
```

---

## Deploy on Render

1. Create a new **Web Service** (or **Blueprint**) on Render pointing to `EruzaDev/KENNY-NEW-API`.
2. Build command: `npm install`
3. Start command: `npm start`
4. Health check path: `/api/health`
5. Optional env vars:
   - `KENNY_API_TOKEN` — Bearer token to protect API & robot endpoints
   - `ROBOT_ONLINE_TTL_MS` — Heartbeat timeout in milliseconds (default: `15000`)

## Endpoints

### App Endpoints
- `GET /api/health` — uncached service health, `robotConnected`, `robotLastSeenAt`, `robotOnlineTtlMs`, connected SSE clients
- `GET /api/map` — fetch KENNY's synced room-like architectural floorplan
- `GET /api/state` — uncached live pose, `online` / `robotConnected`, active goal, A* path, waypoints, and sync log
- `POST /api/goal` — send a navigation goal (`{ x, y, yaw, label, returnToBase }`) to KENNY
- `DELETE /api/goal` — Emergency Stop (cancels active goal and disarms KENNY)
- `POST /api/dock` — update Base Dock position
- `GET /api/events` — real-time Server-Sent Events (SSE) stream

### Pi 5 Robot Bridge Endpoints
- `POST /api/robot/heartbeat` — lightweight keepalive ping to mark KENNY online and receive queued commands
- `POST /api/robot/offline` — immediately mark KENNY offline on clean shutdown and notify connected apps
- `POST /api/robot/map` — upload vectorized room-like floorplan (`rooms`, `wallSegments`, `obstacles`, `origin`, `coordinateFrame: "ros"`)
- `POST /api/robot/state` — stream live pose/path/navigation status and receive queued commands
- `GET /api/robot/commands` — poll queued commands
- `POST /api/robot/commands/:id/ack` — acknowledge command execution or report errors
