'use strict';

const crypto = require('node:crypto');
const readline = require('node:readline');
const {
  CageError,
  FIVE_HOUR_MINUTES,
  HANDSHAKE_HELLO,
  HANDSHAKE_READY,
  LEASE_LIMIT_MS,
  SEVEN_DAY_MINUTES,
  USAGE_ACTIVE_TTL_MS,
  USAGE_ACTIVE_WINDOW_MS,
  USAGE_ERROR_COOLDOWN_MS,
  USAGE_IDLE_TTL_MS,
} = require('./constants');
const { callCageAgent, liveInspectCage } = require('./cage-guard');
const { spawnCageGuestProcess } = require('./guest-bootstrap');
const { readState, updateState } = require('./state-store');

function clampRemainingPercent(usedPercent) {
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null;
  const clamped = Math.max(0, Math.min(100, 100 - usedPercent));
  return Math.round(clamped * 10) / 10;
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Cage stores Unix seconds (< 1e12); JS/Cindy uses Unix milliseconds.
    const ms = raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return undefined;
}

function parseCageRegistryQuota(account, now = Date.now()) {
  if (!account || !account.quota || typeof account.quota !== 'object') return null;
  const q = account.quota;
  const windows = [];

  const addWindow = (entry, label, windowMinutes) => {
    if (!entry || typeof entry !== 'object') return;
    const remainingPercent = clampRemainingPercent(
      typeof entry.used_percentage === 'number' ? entry.used_percentage : entry.utilization,
    );
    if (remainingPercent === null) return;
    const resetsAt = parseTimestampMs(entry.resets_at);
    windows.push({
      label,
      remainingPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      windowMinutes,
    });
  };

  addWindow(q.five_hour, '5h Session', FIVE_HOUR_MINUTES);
  addWindow(q.seven_day, '7d Weekly', SEVEN_DAY_MINUTES);

  if (windows.length === 0) return null;
  const updatedAt =
    parseTimestampMs(q.observed_at) ||
    parseTimestampMs(q.five_hour && q.five_hour.observed_at) ||
    parseTimestampMs(q.seven_day && q.seven_day.observed_at) ||
    parseTimestampMs(account.usageCheckedAt) ||
    Math.floor(now);

  return { updatedAt, windows };
}

function parseGuestGetUsageResponse(responseBody, now = Date.now()) {
  if (!responseBody || typeof responseBody !== 'object') return null;
  if (responseBody.error || responseBody.rate_limits_available === false) return null;
  const limits = responseBody.rate_limits && typeof responseBody.rate_limits === 'object'
    ? responseBody.rate_limits
    : {};
  const windows = [];

  const addLimit = (entry, label, windowMinutes) => {
    if (!entry || typeof entry !== 'object') return;
    const rawUsed = typeof entry.utilization_precise === 'number'
      ? entry.utilization_precise
      : entry.utilization;
    const remainingPercent = clampRemainingPercent(rawUsed);
    if (remainingPercent === null) return;
    const resetsAt = parseTimestampMs(entry.resets_at);
    windows.push({
      label,
      remainingPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      windowMinutes,
    });
  };

  addLimit(limits.five_hour, '5h Session', FIVE_HOUR_MINUTES);
  addLimit(limits.seven_day, '7d Weekly', SEVEN_DAY_MINUTES);
  addLimit(limits.seven_day_opus, '7d Opus', SEVEN_DAY_MINUTES);
  addLimit(limits.seven_day_sonnet, '7d Sonnet', SEVEN_DAY_MINUTES);

  if (windows.length === 0) return null;
  return {
    updatedAt: Math.floor(now),
    windows,
  };
}

function currentUsageTtlMs(lastActiveAt, now = Date.now()) {
  const isActive = typeof lastActiveAt === 'number' && lastActiveAt > 0 && now - lastActiveAt <= USAGE_ACTIVE_WINDOW_MS;
  return isActive ? USAGE_ACTIVE_TTL_MS : USAGE_IDLE_TTL_MS;
}

/**
 * Probes live subscription usage from guest Claude Code via `get_usage` control_request
 * (no LLM turn is started, zero model tokens consumed).
 */
async function probeGuestUsage(admission, opts = {}) {
  const timeoutMs = opts.timeoutMs || 12_000;
  const now = opts.now || (() => Date.now());
  const spawnGuest = opts.spawnGuest || spawnCageGuestProcess;

  const child = spawnGuest(admission.exe, admission.env);
  if (child.stdin) child.stdin.on('error', () => {});
  if (child.stderr && typeof child.stderr.resume === 'function') child.stderr.resume();
  if (opts.activeChildren) opts.activeChildren.add(child);
  const initId = `init-${crypto.randomUUID().slice(0, 8)}`;
  const usageId = `usage-${crypto.randomUUID().slice(0, 8)}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    let ready = false;
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        rl.close();
      } catch {
        // ignore
      }
      if (opts.activeChildren) opts.activeChildren.delete(child);
      try {
        child.stdin.destroy();
      } catch {
        // ignore
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      finish(new CageError('timeout', 'Guest usage probe timed out.'));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const sendFrame = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch {
        // ignore
      }
    };

    const sendClaude = (payload) => {
      const encoded = Buffer.from(JSON.stringify(payload) + '\n', 'utf8').toString('base64');
      sendFrame({ type: 'data', data: encoded });
    };

    child.once('error', (err) => finish(new CageError('guest', err.message)));
    child.once('close', () => {
      if (!settled) finish(new CageError('guest', 'Guest exited before returning usage.'));
    });

    rl.on('line', (line) => {
      if (settled) return;
      if (!started) {
        if (line === HANDSHAKE_HELLO) {
          started = true;
          const until = Math.min(admission.lease, now() + LEASE_LIMIT_MS);
          sendFrame({
            type: 'start',
            until,
            launch: {
              mode: 'probe',
              profile: admission.account.profile,
              subject: admission.account.subject,
              cwd: null,
              args: [
                '--input-format',
                'stream-json',
                '--output-format',
                'stream-json',
                '--verbose',
                '--no-session-persistence',
                '--setting-sources=',
                '--strict-mcp-config',
              ],
            },
          });
        }
        return;
      }
      if (!ready) {
        if (line === HANDSHAKE_READY) {
          ready = true;
          sendClaude({
            type: 'control_request',
            request_id: initId,
            request: { subtype: 'initialize' },
          });
        }
        return;
      }
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === 'control_response' && msg.response && msg.response.request_id === initId) {
        sendClaude({
          type: 'control_request',
          request_id: usageId,
          request: { subtype: 'get_usage', skip_behaviors: true },
        });
        return;
      }
      if (msg.type === 'control_response' && msg.response && msg.response.request_id === usageId) {
        if (msg.response.subtype !== 'success') {
          finish(new CageError('unavailable', msg.response.error || 'get_usage failed'));
          return;
        }
        const parsed = parseGuestGetUsageResponse(msg.response.response, now());
        sendFrame({ type: 'end' });
        finish(null, parsed);
      }
    });
  });
}

function createQuotaService(deps = {}) {
  const inflight = new Map();
  const activeChildren = new Set();
  const stateDir = deps.stateDir;
  const nowFn = deps.now || (() => Date.now());
  const inspectFn = deps.liveInspectCage || liveInspectCage;
  const probeGuestFn = deps.probeGuestUsage || probeGuestUsage;
  const spawnGuestFn = deps.spawnGuest || spawnCageGuestProcess;
  const refreshAccountFn = deps.refreshCageAccount || ((exe, configPath, accountId) =>
    callCageAgent(exe, 'claude-accounts.change', {
      configPath,
      input: { action: 'refresh', id: accountId },
      timeoutMs: 25_000,
    }));

  async function readUsage(opts = {}) {
    const force = opts.force === true;
    const state = readState(stateDir);
    const now = nowFn();
    const ttlMs = currentUsageTtlMs(state.lastActiveAt, now);

    let admission;
    try {
      admission = await inspectFn({
        customCagePath: state.customCagePath,
        boundAccountId: state.boundAccountId,
        now,
      });
    } catch (error) {
      return {
        ok: false,
        usage: null,
        source: null,
        throttled: false,
        error: error instanceof CageError ? error.issue : 'unavailable',
        message: error && error.message ? error.message : 'Cage unavailable',
        account: null,
      };
    }

    const accountKey = admission.account.digestId || admission.account.rawId;
    const cached = state.usageByAccount && state.usageByAccount[accountKey];
    const registryQuota = parseCageRegistryQuota(admission.account, now);

    if (!force && cached && typeof cached.fetchedAt === 'number') {
      const age = now - cached.fetchedAt;
      if (cached.usage && age >= 0 && age < ttlMs) {
        return {
          ok: true,
          usage: cached.usage,
          source: cached.source || 'cache',
          fetchedAt: cached.fetchedAt,
          nextRefreshAt: cached.fetchedAt + ttlMs,
          throttled: true,
          ttlMs,
          account: {
            rawId: admission.account.rawId,
            label: admission.account.label,
            email: admission.account.email,
            plan: admission.account.plan,
          },
        };
      }
      if (
        !cached.usage &&
        typeof cached.errorAt === 'number' &&
        now - cached.errorAt >= 0 &&
        now - cached.errorAt < USAGE_ERROR_COOLDOWN_MS
      ) {
        return {
          ok: Boolean(registryQuota),
          usage: registryQuota,
          source: registryQuota ? 'cage-registry' : null,
          fetchedAt: cached.errorAt,
          nextRefreshAt: cached.errorAt + USAGE_ERROR_COOLDOWN_MS,
          throttled: true,
          ttlMs,
          account: {
            rawId: admission.account.rawId,
            label: admission.account.label,
            email: admission.account.email,
            plan: admission.account.plan,
          },
        };
      }
    }

    if (typeof opts.onPreview === 'function' && registryQuota) {
      try {
        opts.onPreview(registryQuota);
      } catch {
        // ignore preview callback error
      }
    }

    // Coalesce concurrent in-flight probes for the same account.
    const existing = inflight.get(accountKey);
    if (existing) return existing;

    const task = (async () => {
      let liveUsage = null;
      let source = null;
      let probeErr = null;
      let currentAdmission = admission;
      let currentRegistryQuota = registryQuota;

      if (force && opts.triggerCageRefresh !== false) {
        try {
          await refreshAccountFn(currentAdmission.exe, currentAdmission.configPath, currentAdmission.account.rawId);
          // Re-inspect after refresh so lease and fallback registry quota stay fresh.
          const freshState = readState(stateDir);
          const refreshed = await inspectFn({
            customCagePath: freshState.customCagePath,
            boundAccountId: freshState.boundAccountId,
            now: nowFn(),
          });
          if (refreshed) {
            currentAdmission = refreshed;
            currentRegistryQuota = parseCageRegistryQuota(refreshed.account, nowFn()) || currentRegistryQuota;
          }
        } catch {
          // Best effort; live guest probe below still queries fresh rate limits.
        }
      }

      try {
        liveUsage = await probeGuestFn(currentAdmission, {
          now: nowFn,
          spawnGuest: spawnGuestFn,
          activeChildren,
        });
        if (liveUsage) source = 'guest-probe';
      } catch (err) {
        probeErr = err;
      }

      const finalUsage = liveUsage || currentRegistryQuota || null;
      if (!source && finalUsage) source = 'cage-registry';
      const fetchedAt = nowFn();

      try {
        updateState((draft) => {
          draft.usageByAccount = draft.usageByAccount || {};
          // Only cache full TTL when live probe succeeded; on live probe failure store errorAt
          // so retries happen after USAGE_ERROR_COOLDOWN_MS while returning registry fallback transiently.
          draft.usageByAccount[accountKey] = liveUsage
            ? { usage: liveUsage, fetchedAt, source }
            : { usage: null, fetchedAt, errorAt: fetchedAt, source: null };
          return draft;
        }, stateDir);
      } catch {
        // Ignore persistence errors.
      }

      return {
        ok: Boolean(finalUsage),
        usage: finalUsage,
        source,
        fetchedAt,
        nextRefreshAt: fetchedAt + (liveUsage ? ttlMs : USAGE_ERROR_COOLDOWN_MS),
        throttled: false,
        ttlMs,
        ...(probeErr && !finalUsage ? { error: probeErr instanceof CageError ? probeErr.issue : 'probe-failed', message: probeErr.message } : {}),
        account: {
          rawId: currentAdmission.account.rawId,
          label: currentAdmission.account.label,
          email: currentAdmission.account.email,
          plan: currentAdmission.account.plan,
        },
      };
    })().finally(() => {
      if (inflight.get(accountKey) === task) inflight.delete(accountKey);
    });

    inflight.set(accountKey, task);
    return task;
  }

  function clearCache() {
    inflight.clear();
    try {
      updateState((draft) => {
        draft.usageByAccount = {};
        return draft;
      }, stateDir);
    } catch {
      // ignore
    }
  }

  function shutdown() {
    inflight.clear();
    for (const child of activeChildren) {
      try {
        if (child.stdin) child.stdin.destroy();
      } catch {
        // ignore
      }
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      } catch {
        // ignore
      }
    }
    activeChildren.clear();
  }

  return {
    readUsage,
    clearCache,
    shutdown,
  };
}

module.exports = {
  clampRemainingPercent,
  parseTimestampMs,
  parseCageRegistryQuota,
  parseGuestGetUsageResponse,
  currentUsageTtlMs,
  probeGuestUsage,
  createQuotaService,
};
