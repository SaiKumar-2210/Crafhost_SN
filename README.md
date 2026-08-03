# CraftHost Single-Node

All-in-one Minecraft server hosting panel. One Docker container = web panel (frontend + backend) + Java 21 runtime. Deploy and manage Minecraft servers on a single VM — no MongoDB, no Redis, no AWS provisioning.

## What's inside

- **Frontend**: React + Vite (built into static files, served by the backend)
- **Backend**: Node.js + Express + Socket.IO — auth (JWT, JSON-file users), server lifecycle (start/stop/restart via local Java processes), live console, file manager, player management (RCON), settings (`server.properties`), access sharing
- **Minecraft**: Paper 1.21.11 on Java 21 (auto-downloaded on first start)
- **Data**: everything under `/app/data` (users, permissions, server files, jars)

## Run locally (dev, no Docker)

Requirements: Node.js 20+, Java 21.

```bash
cd backend && npm install
cd ../frontend && npm install && npm run build
cd ../backend && npm start
```

Panel: http://localhost:8080

(For frontend dev with HMR: `npm run dev` in `frontend/` — Vite proxies `/api` and `/socket.io` to `localhost:3000`, so run backend with `PORT=3000`.)

## Run with Docker

```bash
docker build -t crafthost-single .
docker run -d --name crafthost \
  -p 8080:8080 \
  -p 25565-25570:25565-25570 \
  -v crafthost-data:/app/data \
  crafthost-single
```

Panel: **http://localhost:8080**

## Deploy on AWS EC2

1. Launch instance: Ubuntu 22.04, **t3.medium or larger** (Minecraft needs ~1 GB RAM per server + OS + panel).
2. Security group inbound rules:
   - TCP `8080` (web panel) — restrict to your IP if possible
   - TCP `25565-25570` (Minecraft) from anywhere
   - TCP `22` (SSH) from your IP
3. Install Docker and run:

```bash
sudo apt-get update && sudo apt-get install -y docker.io git
sudo usermod -aG docker $USER && newgrp docker

git clone <this-repo> crafthost-single && cd crafthost-single
docker build -t crafthost-single .
docker run -d --name crafthost --restart unless-stopped \
  -p 8080:8080 \
  -p 25565-25570:25565-25570 \
  -v crafthost-data:/app/data \
  crafthost-single
```

4. Open **http://\<EC2-PUBLIC-IP\>:8080**, sign up, deploy a server, connect with Minecraft to `<EC2-PUBLIC-IP>:25565`.

> The panel auto-detects the host public IP. If it shows wrong, set it manually: `-e PUBLIC_IP=<your-ip>`.

## Configuration (env vars)

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Web panel port |
| `DATA_DIR` | `/app/data` (docker) / `backend/data` (local) | All persistent data |
| `JWT_SECRET` | dev value | **Set in production!** `-e JWT_SECRET=...` |
| `MC_XMX` / `MC_XMS` | `1024M` / `512M` | RAM per Minecraft server |
| `MAX_SERVERS_PER_USER` | `5` | Server limit per account |
| `PUBLIC_IP` | auto-detect | Advertised server address |

## Notes

- Old versions (1.16.5/1.20.4/1.21.4) are forced to Paper 1.21.11 — Java 21 compatibility.
- Ports auto-allocate from 25565 (game) and 25575 (RCON) upward per server. Publish the matching Docker port range for however many servers you plan to run.
- `docker stop` gracefully stops running Minecraft servers.
