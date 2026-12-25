'use strict';

/**
 * Core JSON-RPC worker logic for Claude · Cage.
 * Kept in plugin/lib/worker-core.js so plugin/worker.js executes unconditionally
 * when required by Cindy's Node worker bootstrap, while tests import createWorker cleanly.
 */

const crypto = require('node:crypto');
const readline = require('node:readline');
const {
  CageError,
  DEFAULT_MODE,
  FALLBACK_MODELS,
  HANDSHAKE_HELLO,
  HANDSHAKE_READY,
  HARNESS_ID,
  HARNESS_MODES,
  LEASE_LIMIT_MS,
} = require('./constants');
const {
  detectCageOverview,
  liveInspectCage,
  probeCageVersion,
  validateCustomCagePath,
} = require('./cage-guard');
const { normalizeGuestModels } = require('./claude-stream');
const { spawnCageGuestProcess } = require('./guest-bootstrap');
const { createQuotaService } = require('./quota');
const { readState, updateState } = require('./state-store');

const MODELS_CACHE_TTL_MS = 10 * 60_000;

function createWorker(deps = {}) {
  const stateDir = deps.stateDir;
  const nowFn = deps.now || (() => Date.now());
  const replyFn = deps.reply || ((msg) => {
    try {
      process.stdout.write(JSON.stringify(msg) + '\n');
    } catch {
      // ignore broken stdout
    }
  });
  const logFn = deps.log || ((msg) => process.stderr.write(`[claude-cage-worker] ${msg}\n`));
  const detectOverviewFn = deps.detectCageOverview || detectCageOverview;
  const inspectFn = deps.liveInspectCage || liveInspectCage;
  const spawnGuestFn = deps.spawnGuest || spawnCageGuestProcess;
  const validatePathFn = deps.validateCustomCagePath || validateCustomCagePath;
  const probeVersionFn = deps.probeCageVersion || probeCageVersion;

  const quotaService = deps.quotaService || createQuotaService({
    stateDir,
    now: nowFn,
    liveInspectCage: inspectFn,
    spawnGuest: spawnGuestFn,
  });

  const activeChildren = new Set();
  let inflightModelsProbe = null;

  function killTrackedChildren() {
    if (quotaService && typeof quotaService.shutdown === 'function') {
      quotaService.shutdown();
    }
    for (const child of activeChildren) {
      try {
        child.stdin.destroy();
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

  async function probeGuestModels(admission, timeoutMs = 15_000) {
    const child = spawnGuestFn(admission.exe, admission.env);
    if (child.stdin) child.stdin.on('error', () => {});
    if (child.stderr && typeof child.stderr.resume === 'function') child.stderr.resume();
    activeChildren.add(child);
    const initId = `models-${crypto.randomUUID().slice(0, 8)}`;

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
        activeChildren.delete(child);
        try {
          child.stdin.destroy();
        } catch {
          // ignore
        }
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else resolve(value);
      };

      const timer = setTimeout(() => {
        finish(new CageError('timeout', 'Model probe timed out.'));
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
        if (!settled) finish(new CageError('guest', 'Guest exited before returning model catalog.'));
      });

      rl.on('line', (line) => {
        if (settled) return;
        if (!started) {
          if (line === HANDSHAKE_HELLO) {
            started = true;
            const until = Math.min(admission.lease, nowFn() + LEASE_LIMIT_MS);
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
          if (msg.response.subtype !== 'success') {
            finish(new CageError('guest', msg.response.error || 'Guest initialize failed.'));
            return;
          }
          const resp = msg.response.response || {};
          sendFrame({ type: 'end' });
          finish(null, {
            models: normalizeGuestModels(resp.models),
            claudeVersion: typeof resp.claude_code_version === 'string' ? resp.claude_code_version : null,
          });
        }
      });
    });
  }

  const handlers = {
    async detect(params) {
      const state = readState(stateDir);
      const locale = params && params.locale === 'zh-CN' ? 'zh-CN' : 'en';
      return detectOverviewFn({
        customCagePath: state.customCagePath,
        boundAccountId: state.boundAccountId,
        locale,
        now: nowFn(),
      });
    },

    async setCagePath(params) {
      const rawPath = params && typeof params.path === 'string' ? params.path : '';
      const locale = params && params.locale === 'zh-CN' ? 'zh-CN' : 'en';
      const checked = validatePathFn(rawPath);
      if (!checked.ok) {
        return { ok: false, error: checked.error };
      }
      if (checked.path !== null) {
        const probe = await probeVersionFn(checked.path, undefined, {});
        if (!probe.ok) {
          return { ok: false, error: 'not-runnable', detail: probe.detail };
        }
      }
      updateState((draft) => {
        draft.customCagePath = checked.path;
        draft.modelsCache = null;
        draft.usageByAccount = {};
        return draft;
      }, stateDir);
      quotaService.clearCache();
      const detection = await handlers.detect({ locale });
      return { ok: true, customPath: checked.path, detection };
    },

    async clearCagePath(params) {
      return handlers.setCagePath({ path: '', locale: params && params.locale });
    },

    async setBoundAccount(params) {
      const rawId = params && typeof params.accountId === 'string' ? params.accountId.trim() : '';
      const locale = params && params.locale === 'zh-CN' ? 'zh-CN' : 'en';
      const state = readState(stateDir);

      if (rawId) {
        const overview = await detectOverviewFn({
          customCagePath: state.customCagePath,
          boundAccountId: null,
          locale,
          now: nowFn(),
        });
        const match = (overview.accounts || []).find((a) => a.rawId === rawId || a.digestId === rawId);
        if (!match) {
          return { ok: false, error: 'not-found' };
        }
        if (!match.eligible) {
          return { ok: false, error: 'not-eligible', detail: match.ineligibleReason || 'Account is not ready.' };
        }
      }

      updateState((draft) => {
        draft.boundAccountId = rawId || null;
        draft.modelsCache = null;
        return draft;
      }, stateDir);

      const detection = await handlers.detect({ locale });
      return { ok: true, boundAccountId: rawId || null, detection };
    },

    async accountStatus(params) {
      if (params && params.harnessId !== undefined && params.harnessId !== HARNESS_ID) return null;
      const state = readState(stateDir);
      try {
        const admission = await inspectFn({
          customCagePath: state.customCagePath,
          boundAccountId: state.boundAccountId,
          now: nowFn(),
        });
        const acc = admission.account;
        return {
          state: 'signed-in',
          identity: {
            ...(acc.email ? { email: acc.email } : {}),
            ...(acc.label ? { name: acc.label } : {}),
            detail: `Cage #${acc.displayNumber}`,
          },
          ...(acc.plan ? { plan: acc.plan } : {}),
          ...(acc.fingerprint ? { fingerprint: acc.fingerprint } : {}),
        };
      } catch (err) {
        if (err instanceof CageError && (err.issue === 'no-account' || err.issue === 'identity')) {
          return { state: 'signed-out' };
        }
        return null;
      }
    },

    async usage(params, requestId, cindyMeta) {
      if (params && params.harnessId !== undefined && params.harnessId !== HARNESS_ID) return null;
      const preview = Boolean(cindyMeta && cindyMeta.usagePreview === true && requestId != null);
      const result = await quotaService.readUsage({
        force: Boolean(params && params.force === true),
        onPreview: preview
          ? (usage) => {
              replyFn({
                jsonrpc: '2.0',
                method: 'cindy/harness-usage-preview',
                params: { requestId, usage },
              });
            }
          : undefined,
      });
      return result.usage || null;
    },

    async usageDetail(params) {
      return quotaService.readUsage({
        force: Boolean(params && params.force === true),
      });
    },

    async refreshQuota() {
      return quotaService.readUsage({ force: true, triggerCageRefresh: true });
    },

    async listModels(params) {
      const force = Boolean(params && params.force === true);
      const state = readState(stateDir);
      const now = nowFn();

      let admission;
      try {
        admission = await inspectFn({
          customCagePath: state.customCagePath,
          boundAccountId: state.boundAccountId,
          now,
        });
      } catch (err) {
        return {
          supported: false,
          reason: err instanceof CageError ? err.issue : 'unavailable',
          detail: err && err.message ? err.message : undefined,
        };
      }

      const cached = state.modelsCache;
      if (
        !force &&
        cached &&
        Array.isArray(cached.models) &&
        cached.models.length > 0 &&
        cached.accountId === admission.account.digestId &&
        typeof cached.fetchedAt === 'number' &&
        now - cached.fetchedAt < MODELS_CACHE_TTL_MS
      ) {
        return {
          supported: true,
          models: cached.models,
          modes: [...HARNESS_MODES],
          defaultMode: DEFAULT_MODE,
          claudeVersion: cached.claudeVersion || null,
          cached: true,
        };
      }

      if (inflightModelsProbe) return inflightModelsProbe;

      inflightModelsProbe = (async () => {
        try {
          const probed = await probeGuestModels(admission);
          updateState((draft) => {
            draft.modelsCache = {
              models: probed.models,
              claudeVersion: probed.claudeVersion,
              accountId: admission.account.digestId,
              fetchedAt: nowFn(),
            };
            return draft;
          }, stateDir);
          return {
            supported: true,
            models: probed.models,
            modes: [...HARNESS_MODES],
            defaultMode: DEFAULT_MODE,
            claudeVersion: probed.claudeVersion,
            cached: false,
          };
        } catch (err) {
          const fallback = cached && Array.isArray(cached.models) && cached.models.length > 0
            ? cached.models
            : FALLBACK_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] }));
          return {
            supported: true,
            models: fallback,
            modes: [...HARNESS_MODES],
            defaultMode: DEFAULT_MODE,
            claudeVersion: (cached && cached.claudeVersion) || null,
            fallback: true,
            detail: err && err.message ? err.message : 'Probe failed; using cached/default model list.',
          };
        }
      })().finally(() => {
        inflightModelsProbe = null;
      });

      return inflightModelsProbe;
    },

    async diagnostics(params) {
      const locale = params && params.locale === 'zh-CN' ? 'zh-CN' : 'en';
      const [overview, usage] = await Promise.all([
        handlers.detect({ locale }),
        quotaService.readUsage({ force: false }).catch(() => null),
      ]);
      const state = readState(stateDir);
      return {
        ok: true,
        checkedAt: nowFn(),
        cage: {
          available: overview.available,
          version: overview.version,
          path: overview.path,
          source: overview.source,
          customPathConfigured: overview.customPathConfigured,
          reason: overview.reason,
        },
        vm: overview.vm,
        safety: overview.safety,
        projects: overview.projects,
        accounts: overview.accounts,
        boundAccountId: state.boundAccountId,
        activeAccount: overview.activeAccount,
        usage,
      };
    },
  };

  async function handleRequest(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      replyFn({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(request, 'id') && request.id !== null;
    if (typeof request.method !== 'string') {
      if (hasId) replyFn({ jsonrpc: '2.0', id: request.id, error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    const handler = Object.prototype.hasOwnProperty.call(handlers, request.method)
      ? handlers[request.method]
      : null;
    if (!handler) {
      if (hasId) replyFn({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    try {
      const result = await handler(request.params || {}, request.id, request.cindy);
      if (hasId) replyFn({ jsonrpc: '2.0', id: request.id, result });
    } catch (err) {
      logFn(`${request.method} failed: ${err && err.message ? err.message : err}`);
      if (hasId) {
        replyFn({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: -32603,
            message: `Claude · Cage ${request.method} failed`,
          },
        });
      }
    }
  }

  return {
    handlers,
    handleRequest,
    shutdown: killTrackedChildren,
  };
}

module.exports = {
  createWorker,
};
