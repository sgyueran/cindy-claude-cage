'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

function resolveStateDir(overrideDir) {
  if (typeof overrideDir === 'string' && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const envDir = process.env.CINDY_CLAUDE_CAGE_STATE_DIR;
  if (typeof envDir === 'string' && envDir.trim()) {
    return path.resolve(envDir.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'cindy-claude-cage');
  }
  return path.join(os.homedir(), '.cindy-claude-cage');
}

function stateFilePath(overrideDir) {
  return path.join(resolveStateDir(overrideDir), 'state.json');
}

function defaultState() {
  return {
    version: 1,
    customCagePath: null,
    boundAccountId: null,
    lastActiveAt: 0,
    usageByAccount: {},
    modelsCache: null,
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  if (typeof raw.customCagePath === 'string' && raw.customCagePath.trim()) {
    base.customCagePath = raw.customCagePath.trim();
  }
  if (typeof raw.boundAccountId === 'string' && raw.boundAccountId.trim()) {
    base.boundAccountId = raw.boundAccountId.trim();
  }
  if (typeof raw.lastActiveAt === 'number' && Number.isFinite(raw.lastActiveAt) && raw.lastActiveAt > 0) {
    base.lastActiveAt = Math.floor(raw.lastActiveAt);
  }
  if (raw.usageByAccount && typeof raw.usageByAccount === 'object' && !Array.isArray(raw.usageByAccount)) {
    base.usageByAccount = { ...raw.usageByAccount };
  }
  if (raw.modelsCache && typeof raw.modelsCache === 'object' && !Array.isArray(raw.modelsCache)) {
    base.modelsCache = { ...raw.modelsCache };
  }
  return base;
}

function readState(overrideDir) {
  const file = stateFilePath(overrideDir);
  try {
    const text = fs.readFileSync(file, 'utf8');
    return normalizeState(JSON.parse(text));
  } catch {
    return defaultState();
  }
}

function writeState(nextState, overrideDir) {
  const dir = resolveStateDir(overrideDir);
  const file = path.join(dir, 'state.json');
  const normalized = normalizeState(nextState);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `state.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return normalized;
}

function updateState(updater, overrideDir) {
  const current = readState(overrideDir);
  const next = updater(current) || current;
  return writeState(next, overrideDir);
}

function touchActivity(now = Date.now(), overrideDir) {
  try {
    updateState((state) => {
      if (now > state.lastActiveAt) state.lastActiveAt = Math.floor(now);
      return state;
    }, overrideDir);
  } catch {
    // Activity touch must never break a turn.
  }
}

module.exports = {
  resolveStateDir,
  stateFilePath,
  defaultState,
  readState,
  writeState,
  updateState,
  touchActivity,
};
