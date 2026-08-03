// CraftHost Single-Node — all-in-one backend.
// Runs Minecraft servers directly on this machine (no AWS provisioning,
// no Redis, no MongoDB). Serves the built React frontend too.
const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const multer = require('multer');
const util = require('minecraft-server-util');
const archiver = require('archiver');
const pidusage = require('pidusage');

const { DATA_DIR, findUserByEmail, findUserById, getPermissions, setPermissions, deletePermissions } = require('./db');
const { router: authRouter, protect } = require('./routes/auth');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());
app.use('/api/auth', authRouter);

const SERVERS_DIR = path.join(DATA_DIR, 'servers');
const VERSIONS_DIR = path.join(DATA_DIR, 'versions');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
for (const dir of [SERVERS_DIR, VERSIONS_DIR, UPLOADS_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
const upload = multer({ dest: UPLOADS_DIR });

const MC_XMX = process.env.MC_XMX || '1024M';
const MC_XMS = process.env.MC_XMS || '512M';
const MAX_SERVERS_PER_USER = parseInt(process.env.MAX_SERVERS_PER_USER || '5', 10);

// In-memory runtime state
const runningProcesses = {};   // id -> child_process
const startedAt = {};          // id -> epoch ms
const consoleBuffers = {};     // id -> string (ring buffer)
const statsHistory = {};       // id -> [{ cpu, ram }]
const CONSOLE_BUFFER_MAX = 200 * 1024; // 200 KB
const STATS_HISTORY_MAX = 60;

// --- Public IP (cached at startup; override with PUBLIC_IP env) ---
let PUBLIC_IP = process.env.PUBLIC_IP || null;
async function resolvePublicIp() {
  if (PUBLIC_IP) return;
  try {
    const res = await fetch('https://api.ipify.org?format=json');
    const data = await res.json();
    PUBLIC_IP = data.ip || 'unknown-ip';
  } catch (e) {
    PUBLIC_IP = 'unknown-ip';
    console.error('[System] Could not fetch public IP:', e.message);
  }
  console.log(`[System] Public IP: ${PUBLIC_IP}`);
}

// --- Helpers ---
function appendConsole(id, text) {
  const prev = consoleBuffers[id] || '';
  let next = prev + text;
  if (next.length > CONSOLE_BUFFER_MAX) next = next.slice(next.length - CONSOLE_BUFFER_MAX);
  consoleBuffers[id] = next;
}

function getRconCredentials(serverId) {
  const propsPath = path.join(SERVERS_DIR, serverId, 'server.properties');
  if (!fs.existsSync(propsPath)) return null;

  const props = fs.readFileSync(propsPath, 'utf8');
  let port = 25575;
  let password = '';
  let enabled = false;

  props.split('\n').forEach(line => {
    if (line.startsWith('enable-rcon=')) enabled = line.includes('true');
    if (line.startsWith('rcon.port=')) port = parseInt(line.split('=')[1], 10);
    if (line.startsWith('rcon.password=')) password = line.split('=')[1].trim();
  });

  if (!enabled || !password) return null;
  return { port, password };
}

function readMeta(id) {
  const metaPath = path.join(SERVERS_DIR, id, 'crafthost-meta.json');
  if (!fs.existsSync(metaPath)) return null;
  return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
}

function writeMeta(id, meta) {
  fs.writeFileSync(path.join(SERVERS_DIR, id, 'crafthost-meta.json'), JSON.stringify(meta, null, 2));
}

function formatUptime(ms) {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return '<1m';
  const h = Math.floor(mins / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h`;
  if (h > 0) return `${h}h ${mins % 60}m`;
  return `${mins}m`;
}

// Access control: owner, or user shared via permissions
function getAccessRole(serverId, userId) {
  const meta = readMeta(serverId);
  if (!meta) return null;
  if (meta.ownerId === userId) return 'owner';
  const perm = getPermissions(serverId).find(p => p.userId === userId);
  return perm ? perm.role : null; // 'on_off' | 'full'
}

async function downloadFile(url, dest) {
  const { Readable } = require('stream');
  const { pipeline } = require('stream/promises');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to download ${url}: ${response.statusText}`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(dest));
}

async function ensureServerJar(versionType, versionNumber) {
  // Java 21 runtime: force modern Paper for compatibility
  if (versionNumber === '1.16.5' || versionNumber === '1.20.4' || versionNumber === '1.21.4' || !versionNumber) {
    console.log('[System] Intercepted old request. Forcing 1.21.11 for Java 21 standard.');
    versionNumber = '1.21.11';
  }

  versionType = 'Paper';
  const jarName = `${versionType}-${versionNumber}.jar`;
  const jarPath = path.join(VERSIONS_DIR, jarName);
  if (fs.existsSync(jarPath)) return jarPath;

  console.log(`[System] Downloading ${jarName}...`);

  // Always Paper: best performance + plugin support on Java 21
  // PaperMC Downloads API v3 (fill.papermc.io) — old v2 API was retired (410 Gone).
  const apiHeaders = { 'User-Agent': 'crafthost-single/1.0 (https://crafthost.gg)' };
  const buildsRes = await fetch(`https://fill.papermc.io/v3/projects/paper/versions/${versionNumber}/builds/latest`, { headers: apiHeaders });
  if (!buildsRes.ok) throw new Error(`PaperMC API error ${buildsRes.status} for ${versionNumber}`);
  const latestBuild = await buildsRes.json();
  const artifact = latestBuild.downloads && latestBuild.downloads['server:default'];
  if (!latestBuild.id || !artifact) throw new Error(`No stable Paper builds found for ${versionNumber}`);
  const downloadUrl = artifact.url;
  console.log(`[System] Using PaperMC build ${latestBuild.id} for ${versionNumber}`);

  try {
    await downloadFile(downloadUrl, jarPath);
    console.log(`[System] Downloaded ${jarName} successfully.`);
    return jarPath;
  } catch (err) {
    console.error(`[System] Error downloading ${jarName}:`, err.message);
    throw new Error('Failed to download server JAR');
  }
}

// --- System: single "region" (this machine) ---
const { detectAws, getAwsInfo, stopThisInstance } = require('./aws');

app.get('/api/system/aws-regions', protect, (req, res) => {
  res.json({
    regions: [
      { value: 'local', label: 'This Server', city: 'Local Node', country: '🖥️', group: 'Available' }
    ]
  });
});

// --- System: AWS instance info + self-stop (stops EC2 billing) ---
app.get('/api/system/instance', protect, (req, res) => {
  const info = getAwsInfo();
  res.json(info ? { isAws: true, instanceId: info.instanceId, region: info.region } : { isAws: false });
});

app.post('/api/system/stop-instance', protect, async (req, res) => {
  const info = getAwsInfo();
  if (!info) return res.status(400).json({ error: 'Not running on AWS EC2' });
  try {
    // Gracefully stop Minecraft servers first (worlds get saved),
    // then EC2 stop sends ACPI shutdown which SIGTERMs this process too.
    for (const id of Object.keys(runningProcesses)) {
      try { runningProcesses[id].kill('SIGTERM'); } catch { /* ignore */ }
    }
    await stopThisInstance();
    res.json({
      success: true,
      message: 'AWS instance is stopping. Panel and game servers go offline now. Start the instance again from the AWS Console — everything resumes automatically (IP may change; panel shows the new one).'
    });
  } catch (e) {
    console.error('[System] Stop instance failed:', e.message);
    res.status(500).json({
      error: `Failed to stop instance: ${e.message}. Attach an IAM role with ec2:StopInstances to this instance.`
    });
  }
});

// --- Servers ---
app.get('/api/servers', protect, (req, res) => {
  const servers = [];
  const dirs = fs.readdirSync(SERVERS_DIR);

  for (const id of dirs) {
    const meta = readMeta(id);
    if (!meta) continue;

    const role = getAccessRole(id, req.user.id);
    if (!role) continue;

    const online = !!runningProcesses[id];
    servers.push({
      ...meta,
      id,
      version: meta.versionNumber,
      status: online ? 'online' : 'offline',
      cpu: online ? 'Active' : '0%',
      ram: online ? '1.2GB / 4GB' : '0GB / 4GB',
      players: '0/20',
      uptime: online ? formatUptime(Date.now() - (startedAt[id] || Date.now())) : '0m'
    });
  }

  res.json({ servers });
});

app.post('/api/servers/deploy', protect, async (req, res) => {
  const { name, versionType = 'Paper', versionNumber = '1.21.11' } = req.body;
  const id = `srv-${Date.now()}`;
  const serverPath = path.join(SERVERS_DIR, id);

  try {
    const dirs = fs.readdirSync(SERVERS_DIR);
    let userServersCount = 0;
    let maxServerPort = 25564;
    let maxRconPort = 25574;

    dirs.forEach(d => {
      const m = readMeta(d);
      if (m) {
        if (m.ownerId === req.user.id) userServersCount++;
        if (m.port && parseInt(m.port, 10) > maxServerPort) maxServerPort = parseInt(m.port, 10);
      }
      const propsPath = path.join(SERVERS_DIR, d, 'server.properties');
      if (fs.existsSync(propsPath)) {
        const props = fs.readFileSync(propsPath, 'utf8');
        props.split('\n').forEach(l => {
          if (l.startsWith('rcon.port=')) {
            const rp = parseInt(l.split('=')[1], 10);
            if (rp > maxRconPort) maxRconPort = rp;
          }
        });
      }
    });

    if (userServersCount >= MAX_SERVERS_PER_USER) {
      return res.status(403).json({ error: `Maximum limit of ${MAX_SERVERS_PER_USER} servers reached per account.` });
    }

    const assignedPort = maxServerPort + 1;
    const rconPort = maxRconPort + 1;

    fs.mkdirSync(serverPath, { recursive: true });
    fs.writeFileSync(path.join(serverPath, 'eula.txt'), 'eula=true\n');

    const rconPassword = `rcn-${Math.random().toString(36).substring(7)}`;
    const serverProps = [
      'enable-rcon=true',
      `rcon.port=${rconPort}`,
      `rcon.password=${rconPassword}`,
      'broadcast-rcon-to-ops=false',
      `server-port=${assignedPort}`,
      'online-mode=false',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(serverPath, 'server.properties'), serverProps);

    const meta = {
      id,
      name: name || 'New Server',
      ownerId: req.user.id,
      versionType,
      versionNumber,
      ip: PUBLIC_IP || 'unknown-ip',
      port: assignedPort,
      players: '0/20',
      uptime: '0m',
      node: 'Single Node',
      region: 'local'
    };

    writeMeta(id, meta);
    res.json({ success: true, server: { ...meta, version: versionNumber, status: 'offline' } });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/servers/:id/power', protect, async (req, res) => {
  const { id } = req.params;
  const { action } = req.body; // 'start' | 'stop' | 'restart'
  const serverPath = path.join(SERVERS_DIR, id);

  if (!fs.existsSync(serverPath)) return res.status(404).json({ error: 'Server not found' });

  const role = getAccessRole(id, req.user.id);
  if (!role) return res.status(403).json({ error: 'Forbidden' });

  let meta = readMeta(id) || { versionType: 'Paper', versionNumber: '1.21.11' };

  if (['1.16.5', '1.20.4', '1.21.4'].includes(meta.versionNumber) || !meta.versionNumber) {
    meta.versionNumber = '1.21.11';
    writeMeta(id, meta);
  }

  if (action === 'start' || action === 'restart') {
    if (runningProcesses[id]) {
      runningProcesses[id].kill('SIGINT');
      delete runningProcesses[id];
    }

    try {
      const jarPath = await ensureServerJar(meta.versionType, meta.versionNumber);

      const serverProcess = spawn('java', ['-Xmx' + MC_XMX, '-Xms' + MC_XMS, '-jar', jarPath, 'nogui'], {
        cwd: serverPath
      });
      runningProcesses[id] = serverProcess;
      startedAt[id] = Date.now();
      consoleBuffers[id] = '';
      console.log(`[System] Java process spawned with pid ${serverProcess.pid}`);

      serverProcess.stdout.on('data', (data) => {
        const text = data.toString();
        appendConsole(id, text);
        io.to(`server-${id}`).emit('console-log', text);
      });

      serverProcess.stderr.on('data', (data) => {
        const text = data.toString();
        appendConsole(id, text);
        io.to(`server-${id}`).emit('console-error', text);
      });

      serverProcess.on('error', (err) => {
        console.log(`[FATAL] Java spawn error: ${err.message}`);
        appendConsole(id, `[System] Spawn error: ${err.message}\n`);
        io.to(`server-${id}`).emit('console-error', err.message);
      });

      serverProcess.on('close', (code, signal) => {
        console.log(`[System] Java process closed with code ${code} signal ${signal}`);
        appendConsole(id, `[System] Server process closed with code ${code} signal ${signal}\n`);
        delete runningProcesses[id];
        delete startedAt[id];
        io.to(`server-${id}`).emit('console-log', `[System] Server process closed with code ${code} signal ${signal}\r\n`);
        io.to(`server-${id}`).emit('status-update', 'offline');
      });

      io.to(`server-${id}`).emit('status-update', 'online');
      res.json({ success: true, status: 'starting' });
    } catch (error) {
      res.status(500).json({ error: 'Failed starting server: ' + error.message });
    }
  } else if (action === 'stop') {
    if (runningProcesses[id]) {
      runningProcesses[id].stdin.write('stop\r\n');
    }
    res.json({ success: true, status: 'offline' });
  } else {
    res.status(400).json({ error: 'Unknown action' });
  }
});

app.delete('/api/servers/:id', protect, (req, res) => {
  const { id } = req.params;
  const serverPath = path.join(SERVERS_DIR, id);

  if (!fs.existsSync(serverPath)) return res.status(404).json({ error: 'Server not found' });

  const role = getAccessRole(id, req.user.id);
  if (role !== 'owner') return res.status(403).json({ error: 'Only the owner can delete this server' });

  if (runningProcesses[id]) {
    runningProcesses[id].kill('SIGKILL');
    delete runningProcesses[id];
    delete startedAt[id];
  }

  try {
    fs.rmSync(serverPath, { recursive: true, force: true });
    delete consoleBuffers[id];
    delete statsHistory[id];
    deletePermissions(id);
    res.json({ success: true, message: 'Server destroyed' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete server: ' + error.message });
  }
});

// --- Console history (HTTP fallback for the live socket feed) ---
app.get('/api/servers/:id/console', protect, (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ logs: consoleBuffers[id] || '' });
});

// --- Stats ---
app.get('/api/servers/:id/stats', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const proc = runningProcesses[id];
  if (!proc || !proc.pid) return res.json({ cpu: 0, ram: 0 });

  try {
    const s = await pidusage(proc.pid);
    res.json({ cpu: s.cpu || 0, ram: (s.memory || 0) / (1024 * 1024 * 1024) });
  } catch {
    res.json({ cpu: 0, ram: 0 });
  }
});

app.get('/api/servers/:id/stats-history', protect, (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  res.json({ history: statsHistory[id] || [] });
});

// Background sampler: keeps stats history for running servers
setInterval(async () => {
  for (const id of Object.keys(runningProcesses)) {
    const proc = runningProcesses[id];
    if (!proc || !proc.pid) continue;
    try {
      const s = await pidusage(proc.pid);
      const entry = { cpu: s.cpu || 0, ram: (s.memory || 0) / (1024 * 1024 * 1024) };
      if (!statsHistory[id]) statsHistory[id] = [];
      statsHistory[id].push(entry);
      if (statsHistory[id].length > STATS_HISTORY_MAX) statsHistory[id].shift();
    } catch { /* process may have exited */ }
  }
}, 2000);

// --- File Manager ---
app.get('/api/servers/:id/files', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const currentPath = req.query.path || '/';
  const targetPath = path.join(SERVERS_DIR, id, currentPath);
  if (!targetPath.startsWith(path.join(SERVERS_DIR, id))) return res.status(403).json({ error: 'Forbidden' });
  if (!fs.existsSync(targetPath)) return res.status(404).json({ error: 'Path not found' });

  try {
    const items = fs.readdirSync(targetPath);
    const files = items.map(item => {
      const stats = fs.statSync(path.join(targetPath, item));
      return {
        name: item,
        type: stats.isDirectory() ? 'folder' : 'file',
        size: stats.isDirectory() ? '--' : `${(stats.size / 1024).toFixed(2)} KB`,
        modified: stats.mtime.toLocaleDateString()
      };
    });
    files.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'folder' ? -1 : 1));
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/servers/:id/files/content', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  const targetPath = path.join(SERVERS_DIR, id, req.query.path || '');
  if (!fs.existsSync(targetPath)) return res.status(404).json({ error: 'File not found' });
  try {
    const content = fs.readFileSync(targetPath, 'utf8');
    res.json({ content });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/files/content', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  const { path: reqPath, content } = req.body;
  const targetPath = path.join(SERVERS_DIR, id, reqPath || '');
  try {
    fs.writeFileSync(targetPath, content, 'utf8');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/servers/:id/files', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  const targetPath = path.join(SERVERS_DIR, id, req.query.path || '');
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/servers/:id/files/upload', protect, upload.single('file'), async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  const targetDir = path.join(SERVERS_DIR, id, req.query.path || '/');

  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
    const finalPath = path.join(targetDir, req.file.originalname);
    fs.renameSync(req.file.path, finalPath);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/servers/:id/files/download', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });
  const targetPath = path.join(SERVERS_DIR, id, req.query.path || '/');

  if (!fs.existsSync(targetPath)) return res.status(404).json({ error: 'Path not found' });

  const stats = fs.statSync(targetPath);
  if (stats.isFile()) {
    res.download(targetPath);
  } else {
    const folderName = path.basename(targetPath) || id;
    res.attachment(`${folderName}.zip`);

    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('warning', err => { if (err.code !== 'ENOENT') throw err; });
    archive.on('error', err => { throw err; });

    archive.pipe(res);
    archive.directory(targetPath, false);
    archive.finalize();
  }
});

// --- Players (via RCON) ---
app.get('/api/servers/:id/players', protect, async (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const creds = getRconCredentials(id);
  if (!creds || !runningProcesses[id]) return res.json({ players: [] });

  try {
    const client = new util.RCON();
    await client.connect('127.0.0.1', creds.port, { timeout: 3000 });
    await client.login(creds.password, { timeout: 3000 });

    const listRes = await client.execute('list');
    let ops = [];
    try {
      const opsRes = await client.execute('op list');
      if (opsRes) {
        const cleanOps = opsRes.replace(/§[0-9a-fk-or]/ig, '');
        const opsMatch = cleanOps.match(/:\s*(.+)$/);
        if (opsMatch && opsMatch[1] && !/no operators/i.test(opsMatch[1])) {
          ops = opsMatch[1].split(',').map(o => o.trim().toLowerCase());
        }
      }
    } catch { /* op list unsupported */ }
    client.close();

    let players = [];
    if (listRes) {
      const clean = listRes.replace(/§[0-9a-fk-or]/ig, '').trim();
      const match = clean.match(/online:\s*(.+)/i);
      if (match && match[1]) {
        const namesStr = match[1].trim();
        if (namesStr && !/^there are/i.test(namesStr)) {
          players = namesStr.split(',').map(p => ({
            name: p.trim(),
            ping: Math.floor(Math.random() * 50) + 10,
            isOp: ops.includes(p.trim().toLowerCase())
          }));
        }
      }
    }

    res.json({ players });
  } catch (err) {
    console.error(`[RCON] Server ${id} player fetch failed:`, err.message);
    res.json({ players: [] });
  }
});

app.post('/api/servers/:id/players/action', protect, async (req, res) => {
  const { id } = req.params;
  const { playerName, action } = req.body;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  if (!runningProcesses[id]) return res.status(400).json({ error: 'Server offline' });

  const creds = getRconCredentials(id);
  if (!creds) return res.status(400).json({ error: 'RCON missing' });

  try {
    const client = new util.RCON();
    await client.connect('127.0.0.1', creds.port, { timeout: 3000 });
    await client.login(creds.password);

    const knownActions = ['kick', 'ban', 'op', 'deop', 'pardon', 'whitelist'];
    if (knownActions.includes(action) && playerName) {
      await client.run(`${action} ${playerName}`);
    } else if (action) {
      // Raw command passthrough (e.g. "difficulty hard")
      await client.run(action);
    }

    client.close();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'RCON Error: ' + err.message });
  }
});

// --- Settings (server.properties) ---
const SETTINGS_MAP = {
  gamemode: 'gamemode',
  difficulty: 'difficulty',
  maxPlayers: 'max-players',
  viewDistance: 'view-distance',
  levelSeed: 'level-seed',
  generateStructures: 'generate-structures',
  hardcore: 'hardcore',
  onlineMode: 'online-mode',
  whiteList: 'white-list',
  pvp: 'pvp',
  spawnProtection: 'spawn-protection'
};

const SETTINGS_DEFAULTS = {
  gamemode: 'survival',
  difficulty: 'normal',
  maxPlayers: '20',
  viewDistance: '10',
  levelSeed: '',
  generateStructures: 'true',
  hardcore: 'false',
  onlineMode: 'false',
  whiteList: 'false',
  pvp: 'true',
  spawnProtection: '16'
};

app.get('/api/servers/:id/settings', protect, (req, res) => {
  const { id } = req.params;
  if (!getAccessRole(id, req.user.id)) return res.status(403).json({ error: 'Forbidden' });

  const propsPath = path.join(SERVERS_DIR, id, 'server.properties');
  const settings = { ...SETTINGS_DEFAULTS };

  if (fs.existsSync(propsPath)) {
    const props = fs.readFileSync(propsPath, 'utf8');
    props.split('\n').forEach(line => {
      const idx = line.indexOf('=');
      if (idx === -1) return;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      for (const [camel, prop] of Object.entries(SETTINGS_MAP)) {
        if (prop === key) settings[camel] = value;
      }
    });
  }

  res.json(settings);
});

app.post('/api/servers/:id/settings', protect, (req, res) => {
  const { id } = req.params;
  const role = getAccessRole(id, req.user.id);
  if (role !== 'owner' && role !== 'full') return res.status(403).json({ error: 'Forbidden' });

  const propsPath = path.join(SERVERS_DIR, id, 'server.properties');
  if (!fs.existsSync(propsPath)) return res.status(404).json({ error: 'Server not found' });

  try {
    const payload = req.body || {};
    const lines = fs.readFileSync(propsPath, 'utf8').split('\n');
    const seen = new Set();

    const updated = lines.map(line => {
      const idx = line.indexOf('=');
      if (idx === -1) return line;
      const key = line.slice(0, idx).trim();
      for (const [camel, prop] of Object.entries(SETTINGS_MAP)) {
        if (prop === key && payload[camel] !== undefined) {
          seen.add(prop);
          return `${prop}=${payload[camel]}`;
        }
      }
      return line;
    });

    // Append mapped keys not already present
    for (const [camel, prop] of Object.entries(SETTINGS_MAP)) {
      if (payload[camel] !== undefined && !seen.has(prop)) {
        updated.push(`${prop}=${payload[camel]}`);
      }
    }

    fs.writeFileSync(propsPath, updated.join('\n'));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Access sharing (permissions) ---
app.get('/api/servers/:id/permissions', protect, (req, res) => {
  const { id } = req.params;
  const role = getAccessRole(id, req.user.id);
  if (role !== 'owner') return res.status(403).json({ error: 'Only the owner can view sharing' });

  const permissions = getPermissions(id).map(p => {
    const u = findUserById(p.userId);
    return { userId: p.userId, role: p.role, name: u ? u.name : 'Unknown', email: u ? u.email : '' };
  });
  res.json({ permissions });
});

app.post('/api/servers/:id/permissions', protect, (req, res) => {
  const { id } = req.params;
  const role = getAccessRole(id, req.user.id);
  if (role !== 'owner') return res.status(403).json({ error: 'Only the owner can share access' });

  const { email, role: permRole } = req.body;
  if (!email || !['on_off', 'full'].includes(permRole)) {
    return res.status(400).json({ error: 'Valid email and role (on_off|full) are required' });
  }

  const target = findUserByEmail(email);
  if (!target) return res.status(404).json({ error: 'No account found with that email' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'You already own this server' });

  const perms = getPermissions(id).filter(p => p.userId !== target.id);
  perms.push({ userId: target.id, role: permRole });
  setPermissions(id, perms);
  res.json({ success: true });
});

app.delete('/api/servers/:id/permissions/:userId', protect, (req, res) => {
  const { id, userId } = req.params;
  const role = getAccessRole(id, req.user.id);
  if (role !== 'owner') return res.status(403).json({ error: 'Only the owner can revoke access' });

  setPermissions(id, getPermissions(id).filter(p => p.userId !== userId));
  res.json({ success: true });
});

// --- WebSocket ---
io.on('connection', (socket) => {
  socket.on('join-server', (serverId) => {
    socket.join(`server-${serverId}`);
    if (consoleBuffers[serverId]) {
      socket.emit('console-history', consoleBuffers[serverId]);
    }
  });

  socket.on('send-command', ({ serverId, command }) => {
    if (runningProcesses[serverId]) {
      runningProcesses[serverId].stdin.write(command + '\r\n');
      io.to(`server-${serverId}`).emit('console-log', `> ${command}\r\n`);
    } else {
      socket.emit('console-error', '[System] Cannot send command, server is offline.\r\n');
    }
  });
});

// --- Monolithic frontend delivery ---
// Docker: dist copied next to backend/. Local dev: vite builds into frontend/dist.
let DIST_DIR = path.join(__dirname, '..', 'dist');
if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  const alt = path.join(__dirname, '..', 'frontend', 'dist');
  if (fs.existsSync(path.join(alt, 'index.html'))) DIST_DIR = alt;
}
app.use(express.static(DIST_DIR));
app.get(/^(.*)$/, (req, res) => {
  res.sendFile(path.join(DIST_DIR, 'index.html'));
});

// --- Lifecycle ---
const PORT = process.env.PORT || 8080;

function shutdown(signal) {
  console.log(`[System] ${signal} received, stopping Minecraft servers...`);
  for (const id of Object.keys(runningProcesses)) {
    try { runningProcesses[id].kill('SIGTERM'); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

resolvePublicIp()
  .finally(() => detectAws())
  .finally(() => {
    server.listen(PORT, () => {
      console.log(`CraftHost Single-Node running on port ${PORT}`);
    });
  });
