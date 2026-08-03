// Simple JSON-file data store — no external database required.
// Everything lives under DATA_DIR so a single Docker volume persists it all.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const PERMS_FILE = path.join(DATA_DIR, 'permissions.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// --- Users ---
// Shape: [{ id, name, email, password(hash), plan, role, createdAt }]
function getUsers() {
  return readJson(USERS_FILE, []);
}

function saveUsers(users) {
  writeJson(USERS_FILE, users);
}

function findUserByEmail(email) {
  return getUsers().find(u => u.email.toLowerCase() === String(email).toLowerCase());
}

function findUserById(id) {
  return getUsers().find(u => u.id === id);
}

function createUser({ name, email, password }) {
  const users = getUsers();
  const user = {
    id: crypto.randomUUID(),
    name,
    email,
    password,
    plan: 'Single Node',
    role: 'user',
    createdAt: new Date().toISOString()
  };
  users.push(user);
  saveUsers(users);
  return user;
}

// --- Permissions (server access sharing) ---
// Shape: { [serverId]: [{ userId, role }] }
function getPermissions(serverId) {
  const all = readJson(PERMS_FILE, {});
  return all[serverId] || [];
}

function setPermissions(serverId, perms) {
  const all = readJson(PERMS_FILE, {});
  all[serverId] = perms;
  writeJson(PERMS_FILE, all);
}

function deletePermissions(serverId) {
  const all = readJson(PERMS_FILE, {});
  delete all[serverId];
  writeJson(PERMS_FILE, all);
}

module.exports = {
  DATA_DIR,
  getUsers,
  findUserByEmail,
  findUserById,
  createUser,
  getPermissions,
  setPermissions,
  deletePermissions
};
