'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CageError } = require('./constants');

const win = path.win32;
const posix = path.posix;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const TOOL_PATH_KEYS = Object.freeze([
  'file_path',
  'notebook_path',
  'path',
  'cwd',
  'filePath',
  'directory',
]);

function isValidWindowsPath(file) {
  if (typeof file !== 'string' || file.length < 3 || file.length > 1024) return false;
  if (!/^[A-Za-z]:[\\/]/.test(file)) return false;
  if (CONTROL_CHARS_RE.test(file)) return false;
  // Reject alternate data streams or stray colons after the drive letter.
  if (file.slice(2).includes(':')) return false;
  const trimmed = file.replace(/[\\/]+$/, '');
  if (trimmed.length <= 2) return false;
  const parts = trimmed.slice(3).split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part === '.' || part === '..') return false;
    if (/[. ]$/.test(part)) return false;
  }
  return true;
}

function normalizeWindowsDir(file) {
  const normalized = win.normalize(file);
  return normalized.length > 3 ? normalized.replace(/\\+$/, '') : normalized;
}

function windowsPathToGuest(raw) {
  const clean = normalizeWindowsDir(raw);
  const drive = clean[0].toLowerCase();
  const rest = clean.slice(2).replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  return `/${drive}${rest}`;
}

function safeProjectLabel(guestPath) {
  const base = posix.basename(guestPath || '');
  return base || guestPath || 'project';
}

function parseSharedProjects(rawProjects) {
  if (!Array.isArray(rawProjects)) return [];
  const projects = [];
  const seen = new Set();
  for (const raw of rawProjects) {
    if (typeof raw !== 'string' || raw.length > 1024 || CONTROL_CHARS_RE.test(raw)) continue;
    const isWin = /^[A-Za-z]:[\\/]/.test(raw);
    if (isWin) {
      if (!isValidWindowsPath(raw)) continue;
      const host = normalizeWindowsDir(raw);
      const guest = windowsPathToGuest(host);
      if (!guest.startsWith('/') || guest.startsWith('//') || guest.length <= 3) continue;
      if (guest.split('/').some((seg) => seg === '..' || seg === '.')) continue;
      const key = guest.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      projects.push({ host, guest, label: safeProjectLabel(guest) });
    }
  }
  return projects;
}

const defaultFsOps = {
  lstatSync: (p) => fs.lstatSync(p),
  realpathSync: (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p)),
};

function assertCanonicalDirectory(dirPath, fsOps) {
  let stat;
  try {
    stat = fsOps.lstatSync(dirPath);
  } catch {
    throw new CageError('unshared-directory', `Directory does not exist or is inaccessible: ${dirPath}`);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new CageError('unshared-directory', `Directory cannot be a symlink or non-directory: ${dirPath}`);
  }
  let real;
  try {
    real = fsOps.realpathSync(dirPath);
  } catch {
    throw new CageError('unshared-directory', `Failed to resolve canonical path: ${dirPath}`);
  }
  const normalizedInput = normalizeWindowsDir(dirPath);
  const normalizedReal = normalizeWindowsDir(real);
  if (normalizedReal.toLowerCase() !== normalizedInput.toLowerCase()) {
    throw new CageError(
      'unshared-directory',
      `Directory path escapes canonical boundary via symlink or junction: ${dirPath}`,
    );
  }
  return normalizedReal;
}

function assertNoSymlinkSegments(rootDir, targetDir, fsOps) {
  const realRoot = assertCanonicalDirectory(rootDir, fsOps);
  const realTarget = assertCanonicalDirectory(targetDir, fsOps);
  const rel = win.relative(realRoot.toLowerCase(), realTarget.toLowerCase());
  if (rel === '' || rel === '.') {
    return { realRoot, realTarget, relativeParts: [] };
  }
  if (win.isAbsolute(rel) || rel === '..' || rel.startsWith('..\\')) {
    throw new CageError('unshared-directory', `Resolved directory escapes shared project root: ${targetDir}`);
  }
  // Preserve real filesystem casing for Linux sshfs paths.
  const casedRel = realTarget.slice(realRoot.length).replace(/^\\+/, '');
  const parts = casedRel ? casedRel.split('\\').filter(Boolean) : [];
  let cursor = realRoot;
  for (const part of parts) {
    cursor = win.join(cursor, part);
    assertCanonicalDirectory(cursor, fsOps);
  }
  return { realRoot, realTarget, relativeParts: parts };
}

/**
 * Strictly resolves a Windows working directory against Cage's shared projects.
 * Never falls back to a guest scratch directory. Throws CageError('unshared-directory')
 * whenever the directory is outside Cage's shared project roots or uses a symlink/junction.
 */
function resolveSharedCwd(hostCwd, projects, opts = {}) {
  const fsOps = opts.fsOps || defaultFsOps;
  if (!isValidWindowsPath(hostCwd)) {
    throw new CageError('unshared-directory', `Working directory is not a valid Windows path: ${String(hostCwd)}`);
  }
  const normalizedCwd = normalizeWindowsDir(hostCwd);
  const candidates = (Array.isArray(projects) ? projects : [])
    .filter((p) => p && typeof p.host === 'string' && typeof p.guest === 'string')
    .map((p) => {
      const sub = win.relative(p.host.toLowerCase(), normalizedCwd.toLowerCase());
      return { project: p, sub };
    })
    .filter(({ sub }) => !win.isAbsolute(sub) && sub !== '..' && !sub.startsWith('..\\'))
    .sort((a, b) => b.project.host.length - a.project.host.length);

  if (candidates.length === 0) {
    throw new CageError('unshared-directory', `Directory is not shared with Claude Cage: ${normalizedCwd}`, {
      hostCwd: normalizedCwd,
    });
  }

  const best = candidates[0].project;
  const { realRoot, realTarget, relativeParts } = assertNoSymlinkSegments(best.host, normalizedCwd, fsOps);
  const guestCwd = relativeParts.length > 0 ? posix.join(best.guest, ...relativeParts) : best.guest;

  return {
    hostRoot: realRoot,
    guestRoot: best.guest,
    hostCwd: realTarget,
    guestCwd,
    label: best.label || safeProjectLabel(best.guest),
  };
}

function sortedMappings(mappings) {
  const list = Array.isArray(mappings) ? mappings : mappings ? [mappings] : [];
  return list
    .filter((m) => m && typeof m.hostRoot === 'string' && typeof m.guestRoot === 'string')
    .sort((a, b) => b.hostRoot.length - a.hostRoot.length);
}

function mapHostToGuestPath(inputPath, mappings) {
  if (typeof inputPath !== 'string' || !inputPath) return inputPath;
  if (!/^[A-Za-z]:[\\/]/.test(inputPath)) return inputPath;
  const cleaned = inputPath.replace(/\//g, '\\').replace(/\\+$/, '');
  const lower = cleaned.toLowerCase();
  for (const m of sortedMappings(mappings)) {
    const rootClean = m.hostRoot.replace(/\//g, '\\').replace(/\\+$/, '');
    const rootLower = rootClean.toLowerCase();
    if (lower !== rootLower && !lower.startsWith(rootLower + '\\')) continue;
    const suffix = cleaned.slice(rootClean.length);
    const parts = suffix ? suffix.slice(1).split('\\') : [];
    if (parts.some((part) => part === '..' || part === '.')) return inputPath;
    return parts.length > 0 ? posix.join(m.guestRoot, ...parts) : m.guestRoot;
  }
  return inputPath;
}

function mapGuestToHostPath(inputPath, mappings) {
  if (typeof inputPath !== 'string' || !inputPath.startsWith('/')) return inputPath;
  const cleaned = inputPath.length > 1 ? inputPath.replace(/\/+$/, '') : inputPath;
  const byGuest = sortedMappings(mappings).sort((a, b) => b.guestRoot.length - a.guestRoot.length);
  for (const m of byGuest) {
    const guestClean = m.guestRoot.replace(/\/+$/, '');
    if (cleaned !== guestClean && !cleaned.startsWith(guestClean + '/')) continue;
    const suffix = cleaned.slice(guestClean.length);
    const parts = suffix ? suffix.slice(1).split('/') : [];
    if (parts.some((part) => part === '..' || part === '.' || /[\\:\u0000-\u001f\u007f]/.test(part))) {
      return inputPath;
    }
    return parts.length > 0 ? win.join(m.hostRoot, ...parts) : m.hostRoot;
  }
  return inputPath;
}

function remapToolInputPaths(input, mappings, direction) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { value: input, changed: false };
  }
  const mapper = direction === 'toGuest' ? mapHostToGuestPath : mapGuestToHostPath;
  let changed = false;
  const copy = { ...input };
  for (const key of TOOL_PATH_KEYS) {
    if (typeof copy[key] === 'string') {
      const next = mapper(copy[key], mappings);
      if (next !== copy[key]) {
        copy[key] = next;
        changed = true;
      }
    }
  }
  return { value: changed ? copy : input, changed };
}

function extractToolLocations(input, mappings) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const locations = [];
  const seen = new Set();
  for (const key of ['file_path', 'notebook_path', 'path', 'filePath']) {
    const raw = input[key];
    if (typeof raw !== 'string' || !raw) continue;
    const mapped = mapGuestToHostPath(raw, mappings);
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    const line = typeof input.offset === 'number' && Number.isFinite(input.offset) && input.offset > 0
      ? Math.floor(input.offset)
      : undefined;
    locations.push({ path: mapped, ...(line ? { line } : {}) });
  }
  return locations.length > 0 ? locations : undefined;
}

function buildAllMappings(primaryMapping, projects) {
  const out = [];
  const seen = new Set();
  if (primaryMapping && primaryMapping.hostRoot && primaryMapping.guestRoot) {
    out.push({ hostRoot: primaryMapping.hostRoot, guestRoot: primaryMapping.guestRoot });
    seen.add(primaryMapping.guestRoot);
  }
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || !p.host || !p.guest || seen.has(p.guest)) continue;
    out.push({ hostRoot: p.host, guestRoot: p.guest });
    seen.add(p.guest);
  }
  return out;
}

module.exports = {
  isValidWindowsPath,
  normalizeWindowsDir,
  windowsPathToGuest,
  safeProjectLabel,
  parseSharedProjects,
  resolveSharedCwd,
  mapHostToGuestPath,
  mapGuestToHostPath,
  remapToolInputPaths,
  extractToolLocations,
  buildAllMappings,
  TOOL_PATH_KEYS,
};
