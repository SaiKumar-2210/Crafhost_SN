# CraftHost Single-Node

All-in-one Minecraft server hosting panel. One Docker container = web panel (frontend + backend) + Java 21 runtime. Deploy and manage Minecraft servers on a single VM — no MongoDB, no Redis, no AWS provisioning.

## What's inside

- **Frontend**: React + Vite (built into static files, served by the backend)
- **Backend**: Node.js + Express + Socket.IO — auth (JWT, JSON-file users), server lifecycle (start/stop/restart via local Java processes), live console, file manager, player management (RCON), settings (`server.properties`), access sharing
- **Minecraft**: Paper 1.21.11 on Java 21 (auto-downloaded on first start)
- **Data**: everything under `/app/data` (users, permissions, server files, jars)
- **AWS stop button**: on EC2, dashboard shows **Stop Instance** — stops the VM so you stop paying for compute. Start again from AWS Console; panel + container resume automatically (public IP may change; panel shows the new one).

## Run locally (dev, no Docker)

Requirements: Node.js 20+, Java 21.

```bash
cd backend && npm install
cd ../frontend && npm install && npm run build
cd ../backend && npm start
```

Panel: http://localhost:8080

(For frontend dev with HMR: `npm run dev` in `frontend/` — Vite proxies `/api` and `/socket.io` to `localhost:3000`, so run backend with `PORT=3000`.)

## Run with Docker (local)

```bash
docker build -t crafthost-single .
docker run -d --name crafthost --restart unless-stopped --stop-timeout 60 \
  -p 8080:8080 \
  -p 25565-25570:25565-25570 \
  -v crafthost-data:/app/data \
  crafthost-single
```

Panel: **http://localhost:8080**

## Deploy on AWS EC2 (one command / zero commands)

### Pre-reqs on the instance

1. Launch **Ubuntu 22.04/24.04**, **t3.medium+**
2. Security group inbound:
   - TCP `8080` (panel)
   - TCP `25565-25570` (Minecraft)
   - TCP `22` (SSH, your IP)
3. **IAM role** (required for the Stop Instance button):
   - IAM → Roles → Create role → AWS service → EC2
   - Attach inline policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ec2:StopInstances"],
      "Resource": "*",
      "Condition": {
        "StringEquals": { "ec2:ResourceTag/Name": "crafthost" }
      }
    },
    {
      "Effect": "Allow",
      "Action": ["ec2:DescribeInstances"],
      "Resource": "*"
    }
  ]
}
```

   - Or simpler for a single personal box: allow `ec2:StopInstances` + `ec2:DescribeInstances` on `*`.
   - Attach the role to the instance (Launch wizard → Advanced → IAM instance profile, or Actions → Security → Modify IAM role).
   - Tag the instance `Name=crafthost` if you used the conditioned policy above.

### Zero-command (user-data at launch)

Paste under **Advanced details → User data**:

```bash
#!/bin/bash
apt-get update
apt-get install -y docker.io
systemctl enable --now docker
docker run -d --name crafthost --restart unless-stopped --stop-timeout 60 \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -p 8080:8080 \
  -p 25565-25570:25565-25570 \
  -v crafthost-data:/app/data \
  saikumar2210/crafthost-single:latest
```

Wait ~2–3 min → open `http://<EC2-PUBLIC-IP>:8080`.

### One command (SSH)

```bash
docker run -d --name crafthost --restart unless-stopped --stop-timeout 60 \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -p 8080:8080 -p 25565-25570:25565-25570 \
  -v crafthost-data:/app/data \
  saikumar2210/crafthost-single:latest
```

### Stop / start cycle (billing)

| Action | Where | What happens |
|---|---|---|
| **Stop Instance** | Panel dashboard (red button) | MC servers SIGTERM (worlds save) → EC2 stops → **no compute charges** |
| **Start instance** | AWS Console → EC2 → Instances → Start | Docker auto-starts container (`--restart unless-stopped`) → panel live again |
| **IP change** | Automatic | Public IP often changes after stop/start. Panel re-detects on boot and shows the new IP on server cards. Use an **Elastic IP** if you want a fixed address. |

Data survives stop/start (EBS volume + Docker volume `crafthost-data`). Minecraft servers show **offline** after reboot — click Start on each one.

> If the panel shows the wrong IP, override: `-e PUBLIC_IP=<your-ip>`.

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
- `docker stop` / EC2 stop gracefully stops running Minecraft servers (`--stop-timeout 60`).
- Image: `saikumar2210/crafthost-single:latest` · Source: https://github.com/SaiKumar-2210/Crafhost_SN
