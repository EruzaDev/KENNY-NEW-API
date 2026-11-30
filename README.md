# KENNY-NEW-API

Standalone Render-ready Sync API & goal relay connecting **Kenny (Raspberry Pi 5)** and **[Kenny-NEW-App](https://github.com/EruzaDev/Kenny-NEW-App)**.

## Deploy on Render

1. Create a new **Web Service** (or **Blueprint**) on Render pointing to `EruzaDev/KENNY-NEW-API`.
2. Build command: `npm install`
3. Start command: `npm start`
4. Health check path: `/api/health`
5. Optional env var: `KENNY_API_TOKEN` (Bearer token to protect API & robot endpoints).

## Endpoints

### App Endpoints
- `GET /api/health` — service health, robot online status, connected SSE clients
- `GET /api/map` — fetch Kenny's synced room-like architectural floorplan
- `GET /api/state` — fetch Kenny's live pose, active goal, A* path, waypoints, and sync log
- `POST /api/goal` — send a navigation goal (`{ x, y, yaw, label, returnToBase }`) to Kenny
- `DELETE /api/goal` — Emergency Stop (cancels active goal and disarms Kenny)
- `GET /api/events` — real-time Server-Sent Events (SSE) stream

### Pi5 Robot Bridge Endpoints
- `POST /api/robot/map` — upload vectorized room-like floorplan (`rooms`, `wallSegments`, `obstacles`, `origin`, `coordinateFrame: "ros"`)
- `POST /api/robot/state` — stream live pose/path/navigation status and receive queued commands
- `GET /api/robot/commands` — poll queued commands
- `POST /api/robot/commands/:id/ack` — acknowledge command execution or report errors
