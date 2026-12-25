'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { isIP } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { CageError, SAFETY_CHECK_IDS } = require('./constants');
const { isValidWindowsPath, parseSharedProjects } = require('./path-map');

const execFileAsync = promisify(execFile);

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const UNSAFE_WIN_PATH_RE = /[\u0000-\u001f\u007f"&|<>^%!]/;
const ALLOWED_ENV_KEYS = Object.freeze([
  'SystemRoot',
  'SystemDrive',
  'WINDIR',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'HOMEPATH',
  'HOMEDRIVE',
  'TEMP',
  'TMP',
  'USERNAME',
  'ProgramData',
  'PROGRAMDATA',
  'ComSpec',
]);

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validId(value) {
  return typeof value === 'string' && SAFE_ID_RE.test(value);
}

function expandIpv6(value) {
  const lower = value.toLowerCase();
  const parts = lower.split('::');
  if (parts.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return null;
        const octets = token.split('.').map(Number);
        out.push(((octets[0] << 8) | octets[1]).toString(16));
        out.push(((octets[2] << 8) | octets[3]).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16).toString(16));
      }
    }
    return out;
  };
  const head = parsePart(parts[0]);
  if (!head) return null;
  if (parts.length === 1) return head.length === 8 ? head : null;
  const tail = parsePart(parts[1]);
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill('0'), ...tail];
}

function maskExitIp(raw) {
  const value = asString(raw);
  if (!value) return undefined;
  const family = isIP(value);
  if (family === 4) {
    const octets = value.split('.');
    return `${Number(octets[0])}.${Number(octets[1])}.*.*`;
  }
  if (family === 6) {
    const groups = expandIpv6(value);
    if (!groups) return undefined;
    return `${groups[0]}:${groups[1]}::*`;
  }
  return undefined;
}

function defaultCageConfigPath(env = process.env, homedir = os.homedir()) {
  if (typeof env.CLAUDE_CAGE_CONFIG === 'string' && env.CLAUDE_CAGE_CONFIG.trim()) {
    return path.resolve(env.CLAUDE_CAGE_CONFIG.trim());
  }
  return path.join(homedir, '.claude-cage', 'config.json');
}

function readEnvCaseInsensitive(sourceEnv, key) {
  if (!sourceEnv || typeof sourceEnv !== 'object') return undefined;
  if (sourceEnv[key] !== undefined) return sourceEnv[key];
  const lower = key.toLowerCase();
  for (const candidate of Object.keys(sourceEnv)) {
    if (candidate.toLowerCase() === lower && sourceEnv[candidate] !== undefined) {
      return sourceEnv[candidate];
    }
  }
  return undefined;
}

function buildSafeCageEnv(configPath, sourceEnv = process.env) {
  const env = {};
  if (typeof configPath === 'string' && configPath.trim()) {
    env.CLAUDE_CAGE_CONFIG = configPath;
  }
  const seen = new Set();
  for (const key of ALLOWED_ENV_KEYS) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) continue;
    const val = readEnvCaseInsensitive(sourceEnv, key);
    if (val !== undefined) {
      env[key] = val;
      seen.add(lower);
    }
  }
  return env;
}

function autoCageCandidates(env = process.env, homedir = os.homedir()) {
  const localAppData = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    path.win32.join(localAppData, 'Programs', 'Cage', 'resources', 'cage.exe'),
    path.win32.join(programFiles, 'Cage', 'resources', 'cage.exe'),
    path.win32.join(programFilesX86, 'Cage', 'resources', 'cage.exe'),
  ];
  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = candidate.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validateCustomCagePath(rawPath) {
  if (typeof rawPath !== 'string') return { ok: false, error: 'not-absolute' };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: true, path: null };
  if (trimmed.length > 1024 || UNSAFE_WIN_PATH_RE.test(trimmed)) {
    return { ok: false, error: 'unsafe-path' };
  }
  if (!isValidWindowsPath(trimmed)) {
    return { ok: false, error: 'not-absolute' };
  }
  if (!/\.exe$/i.test(trimmed)) {
    return { ok: false, error: 'not-cage' };
  }
  let stat;
  try {
    stat = fs.statSync(trimmed);
  } catch {
    return { ok: false, error: 'not-found' };
  }
  if (!stat.isFile()) {
    return { ok: false, error: 'not-found' };
  }
  return { ok: true, path: path.win32.normalize(trimmed) };
}

function parseVersionText(stdout) {
  const text = String(stdout || '').trim();
  const match = text.match(/(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._-]+)?)/);
  return match ? match[1] : text.slice(0, 64) || null;
}

async function probeCageVersion(exePath, configPath, opts = {}) {
  const runner = opts.execFile || execFileAsync;
  const effectiveConfig = configPath || defaultCageConfigPath(opts.env, opts.homedir);
  const env = buildSafeCageEnv(effectiveConfig, opts.env);
  try {
    const { stdout } = await runner(exePath, ['version'], {
      env,
      signal: opts.signal,
      windowsHide: true,
      timeout: opts.timeoutMs || 5000,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
    });
    const version = parseVersionText(stdout);
    if (!version) return { ok: false, detail: 'Empty cage version output' };
    return { ok: true, version };
  } catch (error) {
    return {
      ok: false,
      detail: String((error && error.message) || error).slice(0, 240),
    };
  }
}

async function detectCageExecutable(customCagePath, opts = {}) {
  const platform = opts.platform || process.platform;
  const configPath = opts.configPath || defaultCageConfigPath(opts.env, opts.homedir);
  if (platform !== 'win32') {
    return {
      ok: false,
      reason: 'unsupported',
      configPath,
      customPathConfigured: Boolean(customCagePath),
      detail: 'Claude Cage is supported on Windows hosts only.',
    };
  }
  const existsSync = opts.existsSync || ((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });

  if (customCagePath && typeof customCagePath === 'string' && customCagePath.trim()) {
    const checked = opts.skipValidate ? { ok: true, path: customCagePath.trim() } : validateCustomCagePath(customCagePath);
    if (!checked.ok || !checked.path) {
      return {
        ok: false,
        reason: 'custom-path-unavailable',
        path: customCagePath.trim(),
        customPath: customCagePath.trim(),
        customPathConfigured: true,
        source: 'custom',
        configPath,
        detail: checked.error || 'Custom cage.exe path is invalid.',
      };
    }
    const probe = await probeCageVersion(checked.path, configPath, opts);
    if (!probe.ok) {
      return {
        ok: false,
        reason: 'custom-path-unavailable',
        path: checked.path,
        customPath: checked.path,
        customPathConfigured: true,
        source: 'custom',
        configPath,
        detail: probe.detail,
      };
    }
    return {
      ok: true,
      exe: checked.path,
      path: checked.path,
      version: probe.version,
      customPath: checked.path,
      customPathConfigured: true,
      source: 'custom',
      configPath,
    };
  }

  const candidates = autoCageCandidates(opts.env, opts.homedir);
  let lastError = null;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const probe = await probeCageVersion(candidate, configPath, opts);
    if (probe.ok) {
      return {
        ok: true,
        exe: candidate,
        path: candidate,
        version: probe.version,
        customPath: null,
        customPathConfigured: false,
        source: 'auto',
        configPath,
      };
    }
    lastError = { path: candidate, detail: probe.detail };
  }

  if (lastError) {
    return {
      ok: false,
      reason: 'not-runnable',
      path: lastError.path,
      customPath: null,
      customPathConfigured: false,
      source: 'auto',
      configPath,
      detail: lastError.detail,
    };
  }

  return {
    ok: false,
    reason: 'not-installed',
    path: null,
    customPath: null,
    customPathConfigured: false,
    source: 'auto',
    configPath,
    detail: 'cage.exe was not found in standard Claude Cage install locations.',
  };
}

async function callCageAgent(exePath, op, opts = {}) {
  const configPath = opts.configPath || defaultCageConfigPath(opts.env, opts.homedir);
  const env = buildSafeCageEnv(configPath, opts.env);
  const args = ['agent', 'call', op];
  const hasInput = opts.input !== undefined;
  if (hasInput) args.push('--input', '-');

  const runner = opts.execFile || execFileAsync;
  const timeoutMs = opts.timeoutMs || (hasInput ? 25_000 : 8_000);
  const promise = runner(exePath, args, {
    env,
    signal: opts.signal,
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
  });

  if (hasInput && promise && promise.child && promise.child.stdin) {
    promise.child.stdin.once('error', () => {
      try {
        promise.child.kill();
      } catch {
        // ignore
      }
    });
    promise.child.stdin.end(JSON.stringify(opts.input) + '\n');
  }

  let stdout;
  try {
    const out = await promise;
    stdout = out.stdout;
  } catch (error) {
    throw new CageError('unavailable', `cage agent call ${op} failed: ${(error && error.message) || error}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new CageError('unavailable', `Invalid JSON returned by cage agent call ${op}`);
  }

  if (
    parsed.protocol !== 1 ||
    parsed.status !== 'completed' ||
    typeof parsed.config_path !== 'string' ||
    !parsed.config_path
  ) {
    throw new CageError('unavailable', `Unexpected cage agent response for ${op}`);
  }

  const expectedNorm = path.win32.resolve(configPath).toLowerCase();
  const actualNorm = path.win32.resolve(parsed.config_path).toLowerCase();
  if (path.win32.relative(expectedNorm, actualNorm) !== '') {
    throw new CageError('unavailable', 'Cage config_path mismatch');
  }

  return asObject(parsed.data);
}

async function readCageAccountsFile(configPath, opts = {}) {
  const filePath = path.join(path.dirname(configPath), 'claude-accounts.json');
  const readFile = opts.readFile || ((f, enc) => fs.promises.readFile(f, { encoding: enc, signal: opts.signal }));
  try {
    const raw = await readFile(filePath, 'utf8');
    return asObject(JSON.parse(raw));
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error instanceof SyntaxError)) {
      throw new CageError('no-account', 'Claude Cage accounts file is missing or unreadable.');
    }
    throw error;
  }
}

function evaluateCageGate(statusData, proxyData, now = Date.now()) {
  if (!statusData || typeof statusData !== 'object' || Array.isArray(statusData)) return null;
  const s = asObject(statusData);
  const p = asObject(proxyData);
  const safety = asObject(s.safety);
  const gate = asObject(safety.gate);
  const report = asObject(gate.report);
  const outerReport = asObject(safety.report);

  const gateRunId = asString(gate.run_id);
  const gateConfig = asString(gate.configuration);
  const gatePolicy = asString(gate.policy);
  const reportId = asString(report.id);

  const policyValid = /^cage-safety\/\d+$/.test(gatePolicy);
  const reportMatched =
    policyValid &&
    Boolean(gateRunId) &&
    Boolean(gateConfig) &&
    Boolean(reportId) &&
    report.run_id === gate.run_id &&
    report.configuration === gate.configuration &&
    report.id === outerReport.id &&
    outerReport.run_id === gate.run_id &&
    outerReport.configuration === gate.configuration &&
    Array.isArray(report.checks) &&
    report.checks.length > 0 &&
    Array.isArray(outerReport.checks) &&
    outerReport.checks.length > 0;

  const innerChecks = reportMatched ? asArray(report.checks).map(asObject) : [];
  const outerChecks = reportMatched ? asArray(outerReport.checks).map(asObject) : [];
  const combinedChecks = [...innerChecks, ...outerChecks];

  const checks = SAFETY_CHECK_IDS.map((id) => {
    const inner = innerChecks.find((c) => c.id === id);
    const passedInner = innerChecks.some((c) => c.id === id && c.critical === true && c.state === 'passed');
    const passedOuter = outerChecks.some((c) => c.id === id && c.critical === true && c.state === 'passed');
    const failedAny = combinedChecks.some((c) => c.id === id && c.state !== 'passed');
    return {
      id,
      title: asString(inner && inner.title) || id,
      passed: reportMatched && passedInner && passedOuter && !failedAny,
    };
  });

  const extraCriticalFailed = combinedChecks.some((c) => c.critical === true && c.state !== 'passed');
  const until = Date.parse(asString(gate.until));
  const leaseValid = Number.isFinite(until) && until > now;
  const exitIpRaw = asString(safety.exit_ip);
  const exitIpMasked = maskExitIp(exitIpRaw);

  const gatePass =
    reportMatched &&
    gate.mode === 'open' &&
    gate.policy_verified === true &&
    !gate.fault &&
    !safety.error &&
    leaseValid &&
    Boolean(exitIpRaw) &&
    Boolean(exitIpMasked) &&
    !extraCriticalFailed &&
    checks.every((c) => c.passed);

  const selected = p.selected;
  const nodes = asArray(p.sources)
    .flatMap((src) => asArray(asObject(src).nodes))
    .map(asObject);
  const node = nodes.find((n) => n.id === selected);
  const proxyRevision = asString(p.revision);
  const proxyRoute = asArray(p.route);
  const udpBlocked = p.udp_blocked === true;
  const ipv6Blocked = p.ipv6_blocked === true;
  const routePass =
    validId(selected) &&
    Boolean(node) &&
    !node.blocked_reason &&
    Boolean(asString(node.name)) &&
    p.running === true &&
    p.active === true &&
    p.network_open === true &&
    p.state === 'ready' &&
    udpBlocked &&
    ipv6Blocked &&
    !p.route_error &&
    Boolean(proxyRevision) &&
    proxyRoute.length > 0 &&
    proxyRoute.every((id) => validId(id)) &&
    proxyRoute[proxyRoute.length - 1] === selected;

  const projects = parseSharedProjects(s.projects);

  return {
    safety: {
      policy: gatePolicy || 'cage-safety/3',
      mode: asString(gate.mode) || 'closed',
      policyVerified: gate.policy_verified === true,
      gateOpen: gatePass,
      routeLocked: routePass,
      udpBlocked,
      ipv6Blocked,
      ...(exitIpMasked ? { exitIpMasked } : {}),
      nodeName: node ? asString(node.name).slice(0, 100) : '',
      until: Number.isFinite(until) ? until : null,
      checks,
      passedCount: checks.filter((c) => c.passed).length,
      totalCount: checks.length,
    },
    gatePass,
    routePass,
    lease: until,
    gateRunId,
    gateConfig,
    proxyRevision,
    proxyRoute,
    nodeName: node ? asString(node.name).slice(0, 100) : '',
    projects,
  };
}

function listAccounts(registry) {
  const reg = asObject(registry);
  const defaultId = asString(reg.default_account);
  const roster = asArray(reg.accounts).map(asObject);
  return roster.map((a) => {
    const rawId = asString(a.id);
    const email = asString(a.email);
    const organization = asString(a.organization);
    const profile = asString(a.profile_id) || rawId;
    const number = Number.isSafeInteger(a.number) ? a.number : null;
    const status = asString(a.status) || 'unknown';
    const enabled = a.enabled !== false;
    const source = asString(a.source) || 'unknown';

    let ineligibleReason = null;
    if (status !== 'ready') ineligibleReason = status === 'signed_out' ? 'signed-out' : status;
    else if (!enabled) ineligibleReason = 'disabled';
    else if (a.code_unlinked) ineligibleReason = 'code-unlinked';
    else if (a.proxy_node_id || a.desktop_dedicated_network) ineligibleReason = 'dedicated-network';
    else if (source !== 'managed') ineligibleReason = 'unmanaged';
    else if (!validId(rawId) || !validId(profile) || !email || number === null) ineligibleReason = 'invalid-metadata';

    const subject = email ? sha256(`${email.toLowerCase()}\n${organization}`) : '';
    const digestId = rawId && profile && subject ? sha256(rawId + profile + subject) : '';
    const fingerprint = subject ? subject.slice(0, 16) : '';

    return {
      rawId,
      digestId,
      profile,
      subject,
      fingerprint,
      number,
      displayNumber: number !== null ? String(number).padStart(2, '0') : '--',
      name: asString(a.name),
      label: asString(a.label) || asString(a.name) || email || rawId,
      email,
      organization,
      plan: asString(a.plan) || undefined,
      status,
      enabled,
      source,
      isDefault: Boolean(defaultId && rawId === defaultId),
      eligible: ineligibleReason === null,
      ...(ineligibleReason ? { ineligibleReason } : {}),
      quota: a.quota && typeof a.quota === 'object' ? a.quota : null,
      usageStatus: asString(a.usage_status) || undefined,
      usageCheckedAt: typeof a.usage_checked_at === 'number' ? a.usage_checked_at : null,
    };
  });
}

function resolveSelectedAccount(registry, boundAccountId) {
  const all = listAccounts(registry);
  const eligible = all.filter((a) => a.eligible);

  if (boundAccountId && typeof boundAccountId === 'string' && boundAccountId.trim()) {
    const key = boundAccountId.trim();
    const matched = eligible.find((a) => a.rawId === key || a.digestId === key);
    if (!matched) {
      throw new CageError(
        'no-account',
        'The bound Claude Cage account is missing, disabled, or not ready.',
      );
    }
    return { selected: matched, accounts: all, eligible };
  }

  if (eligible.length === 0) {
    const roster = asArray(asObject(registry).accounts).map(asObject);
    if (roster.some((a) => a.status === 'ready' && !a.code_unlinked && (a.proxy_node_id || a.desktop_dedicated_network))) {
      throw new CageError('dedicated', 'Only dedicated-network accounts exist in Claude Cage.');
    }
    if (
      roster.some(
        (a) =>
          a.source === 'managed' &&
          !a.code_unlinked &&
          a.status === 'signed_out' &&
          a.usage_status === 'identity_changed',
      )
    ) {
      throw new CageError('identity', 'Claude Cage account identity changed and requires re-verification.');
    }
    throw new CageError('no-account', 'No signed-in managed Claude account is ready in Claude Cage.');
  }

  const preferred = eligible.find((a) => a.isDefault) || eligible[0];
  return { selected: preferred, accounts: all, eligible };
}

function inspectCageAdmission({ statusData, proxyData, registry, boundAccountId, now = Date.now() }) {
  const s = asObject(statusData);
  if (s.account_locked === true) {
    throw new CageError('locked', 'Claude Cage account is locked.');
  }
  if (
    s.local_vm_storage !== true ||
    s.vm_running !== true ||
    s.ready !== true ||
    s.network_open !== true ||
    s.network_paused !== false ||
    Boolean(s.network_error) ||
    s.environment_update_required !== false
  ) {
    throw new CageError('offline', 'Claude Cage VM is offline, paused, or not ready.');
  }

  const evaluated = evaluateCageGate(statusData, proxyData, now);
  if (!evaluated || !evaluated.gatePass) {
    throw new CageError('unsafe', 'Claude Cage safety gate is not open or failed critical checks.');
  }
  if (!evaluated.routePass) {
    throw new CageError('route', 'Claude Cage proxy route lock is not ready (UDP/IPv6 must be blocked).');
  }

  const { selected, accounts, eligible } = resolveSelectedAccount(registry, boundAccountId);
  const revision = sha256(
    JSON.stringify([
      evaluated.gateRunId,
      evaluated.gateConfig,
      evaluated.proxyRevision,
      evaluated.proxyRoute,
    ]),
  );

  return {
    account: selected,
    accounts,
    eligibleAccounts: eligible,
    projects: evaluated.projects,
    safety: evaluated.safety,
    lease: evaluated.lease,
    revision,
    nodeName: evaluated.nodeName,
    exitIpMasked: evaluated.safety.exitIpMasked,
  };
}

async function liveInspectCage(opts = {}) {
  const detected = await detectCageExecutable(opts.customCagePath, opts);
  if (!detected.ok) {
    throw new CageError(detected.reason || 'not-installed', detected.detail || 'Claude Cage executable is unavailable.');
  }
  const [statusData, proxyData, registry] = await Promise.all([
    callCageAgent(detected.exe, 'status', { ...opts, configPath: detected.configPath }),
    callCageAgent(detected.exe, 'proxy.status', { ...opts, configPath: detected.configPath }),
    readCageAccountsFile(detected.configPath, opts),
  ]);
  const admission = inspectCageAdmission({
    statusData,
    proxyData,
    registry,
    boundAccountId: opts.boundAccountId,
    now: opts.now || Date.now(),
  });
  return {
    ...admission,
    exe: detected.exe,
    version: detected.version,
    configPath: detected.configPath,
    env: buildSafeCageEnv(detected.configPath, opts.env),
  };
}

function localizedIssueMessages(issue) {
  const map = {
    unsupported: {
      en: 'Claude · Cage requires Windows with Claude Cage installed.',
      'zh-CN': 'Claude · Cage 仅支持已安装 Claude Cage 的 Windows 主机。',
    },
    'not-installed': {
      en: 'Claude Cage (cage.exe) was not found. Install Claude Cage or set its path in plugin settings.',
      'zh-CN': '未找到 Claude Cage（cage.exe）。请安装 Claude Cage 或在插件设置中指定路径。',
    },
    'custom-path-unavailable': {
      en: 'The configured custom cage.exe path is unavailable. Fix it or reset to auto-detect in plugin settings.',
      'zh-CN': '已配置的自定义 cage.exe 路径不可用，请在插件设置中修改或恢复自动探测。',
    },
    'not-runnable': {
      en: 'Found cage.exe, but running `cage version` failed. Check Claude Cage installation.',
      'zh-CN': '找到了 cage.exe，但运行版本检测失败，请检查 Claude Cage 安装状态。',
    },
    unavailable: {
      en: 'Cannot communicate with the local Claude Cage agent. Make sure Claude Cage is running.',
      'zh-CN': '无法连接本机 Claude Cage 服务，请确认 Claude Cage 正在运行。',
    },
    offline: {
      en: 'Claude Cage VM is not running or ready. Start the VM in Claude Cage, then retry.',
      'zh-CN': 'Claude Cage 虚拟机未运行或未就绪，请先在 Claude Cage 中启动虚拟机后重试。',
    },
    locked: {
      en: 'Claude Cage account is locked. Unlock it in Claude Cage first.',
      'zh-CN': 'Claude Cage 账号已锁定，请先在 Claude Cage 中解锁。',
    },
    unsafe: {
      en: 'Claude Cage safety gate is closed or failed critical checks. Re-run safety checks in Claude Cage.',
      'zh-CN': 'Claude Cage 安全门禁未开放或未通过关键检查，请先在 Claude Cage 中通过安全检测。',
    },
    route: {
      en: 'Claude Cage proxy route lock is not ready (UDP/IPv6 must be blocked). Check proxy settings in Cage.',
      'zh-CN': 'Claude Cage 代理路由锁未就绪（需开启 UDP 与 IPv6 阻断），请检查 Cage 代理状态。',
    },
    'no-account': {
      en: 'No eligible Claude account is ready in Claude Cage. Sign in inside Claude Cage or update your bound account.',
      'zh-CN': 'Claude Cage 中没有可用的受管 Claude 账号，请在 Cage 内登录或更换绑定账号。',
    },
    dedicated: {
      en: 'Only dedicated-network Claude accounts exist in Cage. Sign in a standard managed account.',
      'zh-CN': 'Cage 中仅检测到专用网络账号，请登录普通受管账号后再使用。',
    },
    identity: {
      en: 'The Claude account identity in Cage changed and needs re-verification inside Claude Cage.',
      'zh-CN': 'Cage 内的 Claude 账号身份发生变化，请在 Claude Cage 中重新验证登录。',
    },
    'unshared-directory': {
      en: 'This folder is not shared with Claude Cage. Share it in Claude Cage first, then retry.',
      'zh-CN': '当前目录未共享给 Claude Cage，已拦截启动。请先在 Claude Cage 中共享该目录后再重试。',
    },
  };
  return map[issue] || {
    en: 'Claude Cage is not ready. Open Claude · Cage settings for details.',
    'zh-CN': 'Claude Cage 尚未就绪，请打开 Claude · Cage 插件设置查看详情。',
  };
}

async function detectCageOverview(opts = {}) {
  const locale = opts.locale === 'zh-CN' ? 'zh-CN' : 'en';
  const detected = await detectCageExecutable(opts.customCagePath, opts);
  const base = {
    available: false,
    installed: Boolean(detected.ok || detected.reason === 'not-runnable'),
    path: detected.path || null,
    customPath: detected.customPath || null,
    customPathConfigured: Boolean(detected.customPathConfigured),
    source: detected.source || 'auto',
    version: detected.version || null,
    vm: { running: false, ready: false, networkOpen: false, networkPaused: false, accountLocked: false },
    safety: null,
    projects: [],
    accounts: [],
    boundAccountId: opts.boundAccountId || null,
    activeAccount: null,
    reason: null,
    message: null,
    messages: null,
    detail: detected.detail || null,
  };

  if (!detected.ok) {
    const msgs = localizedIssueMessages(detected.reason || 'not-installed');
    return {
      ...base,
      reason: detected.reason || 'not-installed',
      message: msgs[locale] || msgs.en,
      messages: msgs,
    };
  }

  let statusData = null;
  let proxyData = null;
  let registry = null;
  let statusError = null;
  let accountsError = null;

  await Promise.all([
    callCageAgent(detected.exe, 'status', { ...opts, configPath: detected.configPath })
      .then((data) => { statusData = data; })
      .catch((err) => { statusError = err; }),
    callCageAgent(detected.exe, 'proxy.status', { ...opts, configPath: detected.configPath })
      .then((data) => { proxyData = data; })
      .catch(() => { proxyData = null; }),
    readCageAccountsFile(detected.configPath, opts)
      .then((data) => { registry = data; })
      .catch((err) => { accountsError = err; }),
  ]);

  if (registry) {
    base.accounts = listAccounts(registry).map((a) => ({
      rawId: a.rawId,
      digestId: a.digestId,
      displayNumber: a.displayNumber,
      label: a.label,
      email: a.email,
      plan: a.plan,
      status: a.status,
      enabled: a.enabled,
      isDefault: a.isDefault,
      eligible: a.eligible,
      ineligibleReason: a.ineligibleReason || null,
      fingerprint: a.fingerprint,
    }));
  }

  if (statusError || !statusData) {
    const issue = statusError instanceof CageError ? statusError.issue : 'unavailable';
    const msgs = localizedIssueMessages(issue);
    return {
      ...base,
      reason: issue,
      message: msgs[locale] || msgs.en,
      messages: msgs,
      detail: statusError ? statusError.message : 'Failed to query Cage status.',
    };
  }

  const s = asObject(statusData);
  base.vm = {
    running: s.vm_running === true,
    ready: s.ready === true,
    localVmStorage: s.local_vm_storage === true,
    networkOpen: s.network_open === true,
    networkPaused: s.network_paused === true,
    networkError: asString(s.network_error) || null,
    environmentUpdateRequired: s.environment_update_required === true,
    accountLocked: s.account_locked === true,
  };

  const evaluated = evaluateCageGate(statusData, proxyData, opts.now || Date.now());
  if (evaluated) {
    base.safety = evaluated.safety;
    base.projects = evaluated.projects;
  }

  try {
    const admission = inspectCageAdmission({
      statusData,
      proxyData,
      registry: registry || {},
      boundAccountId: opts.boundAccountId,
      now: opts.now || Date.now(),
    });
    return {
      ...base,
      available: true,
      reason: null,
      message: null,
      messages: null,
      detail: null,
      activeAccount: {
        rawId: admission.account.rawId,
        digestId: admission.account.digestId,
        displayNumber: admission.account.displayNumber,
        label: admission.account.label,
        email: admission.account.email,
        plan: admission.account.plan,
        fingerprint: admission.account.fingerprint,
        isDefault: admission.account.isDefault,
      },
    };
  } catch (err) {
    const issue = err instanceof CageError ? err.issue : (accountsError instanceof CageError ? accountsError.issue : 'unavailable');
    const msgs = localizedIssueMessages(issue);
    return {
      ...base,
      available: false,
      reason: issue,
      message: msgs[locale] || msgs.en,
      messages: msgs,
      detail: err && err.message ? err.message : null,
    };
  }
}

module.exports = {
  sha256,
  maskExitIp,
  defaultCageConfigPath,
  buildSafeCageEnv,
  autoCageCandidates,
  validateCustomCagePath,
  parseVersionText,
  probeCageVersion,
  detectCageExecutable,
  callCageAgent,
  readCageAccountsFile,
  evaluateCageGate,
  listAccounts,
  resolveSelectedAccount,
  inspectCageAdmission,
  liveInspectCage,
  localizedIssueMessages,
  detectCageOverview,
};
