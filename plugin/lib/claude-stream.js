'use strict';

const crypto = require('node:crypto');
const readline = require('node:readline');
const {
  CINDY_EFFORTS,
  CONTEXT_SNAPSHOT_MAX_BYTES,
  CageError,
  DEFAULT_MODE,
  FALLBACK_MODELS,
  GUEST_STARTUP_TIMEOUT_MS,
  GUEST_STDERR_PREFIX,
  HANDSHAKE_HELLO,
  HANDSHAKE_READY,
  HARNESS_MODES,
  LEASE_LIMIT_MS,
  LEASE_RENEW_MAX_MS,
  LEASE_RENEW_MIN_MS,
  PLUGIN_VERSION,
} = require('./constants');
const { liveInspectCage, localizedIssueMessages } = require('./cage-guard');
const { spawnCageGuestProcess } = require('./guest-bootstrap');
const {
  buildAllMappings,
  extractToolLocations,
  mapGuestToHostPath,
  mapHostToGuestPath,
  remapToolInputPaths,
  resolveSharedCwd,
} = require('./path-map');
const { readState, touchActivity } = require('./state-store');

const EFFORT_THINKING_BUDGET = Object.freeze({
  minimal: 2048,
  low: 4096,
  medium: 10_000,
  high: 24_000,
  xhigh: 48_000,
  max: 64_000,
});

const MODE_OPTIONS = Object.freeze([
  { value: 'default', name: 'Ask' },
  { value: 'acceptEdits', name: 'Accept Edits' },
  { value: 'auto', name: 'Auto' },
  { value: 'plan', name: 'Plan' },
]);

const EFFORT_LABELS = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
});

function shortText(value, max) {
  if (typeof value !== 'string') return undefined;
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!flat) return undefined;
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

function normalizeGuestModels(rawModels) {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    return FALLBACK_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] }));
  }
  const out = [];
  const seen = new Set();
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const id = shortText(item.value || item.id, 256);
    const name = shortText(item.displayName || item.name || id, 200);
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const description = shortText(item.description, 200);
    const rawEfforts = Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels
      : Array.isArray(item.efforts)
        ? item.efforts
        : [];
    const efforts = CINDY_EFFORTS.filter((lvl) => rawEfforts.includes(lvl));
    const defaultEffort = efforts.includes('high')
      ? 'high'
      : efforts.includes('medium')
        ? 'medium'
        : efforts[0];
    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(efforts.length > 0 ? { efforts, ...(defaultEffort ? { defaultEffort } : {}) } : {}),
    });
  }
  return out.length > 0 ? out : FALLBACK_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] }));
}

function buildConfigOptions(models, currentModelId, currentMode, currentEffort) {
  const modelList = Array.isArray(models) && models.length > 0 ? models : FALLBACK_MODELS;
  const selectedModel = modelList.find((m) => m.id === currentModelId) || modelList[0];
  const resolvedModelId = selectedModel.id;
  const resolvedMode = HARNESS_MODES.includes(currentMode) ? currentMode : DEFAULT_MODE;

  const options = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: resolvedModelId,
      options: modelList.map((m) => ({
        value: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
      })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: resolvedMode,
      options: MODE_OPTIONS.map((m) => ({ ...m })),
    },
  ];

  const modelEfforts = Array.isArray(selectedModel.efforts) && selectedModel.efforts.length > 0
    ? selectedModel.efforts
    : [];
  if (modelEfforts.length > 0) {
    const resolvedEffort = modelEfforts.includes(currentEffort)
      ? currentEffort
      : selectedModel.defaultEffort || modelEfforts[0];
    options.push({
      id: 'thought_level',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: resolvedEffort,
      options: modelEfforts.map((lvl) => ({
        value: lvl,
        name: EFFORT_LABELS[lvl] || lvl,
      })),
    });
  }

  return options;
}

function mapToolKind(toolName) {
  const name = String(toolName || '').toLowerCase();
  if (name === 'read' || name === 'ls' || name === 'list' || name === 'notebookread') return 'read';
  if (name === 'edit' || name === 'multiedit' || name === 'write' || name === 'notebookedit') return 'edit';
  if (name === 'bash' || name === 'shell' || name === 'execute' || name === 'killbash' || name === 'killshell') return 'execute';
  if (name === 'grep' || name === 'glob' || name === 'search' || name === 'find') return 'search';
  if (name === 'webfetch' || name === 'websearch') return 'fetch';
  if (name === 'delete' || name === 'remove') return 'delete';
  if (name === 'todowrite' || name === 'taskcreate' || name === 'taskupdate') return 'think';
  return 'other';
}

function formatToolTitle(toolName, input) {
  const base = String(toolName || 'tool');
  if (!input || typeof input !== 'object') return base;
  if (base === 'Bash' && typeof input.command === 'string' && input.command.trim()) {
    const cmd = input.command.trim().replace(/\s+/g, ' ');
    return `Bash: ${cmd.length > 72 ? cmd.slice(0, 71) + '…' : cmd}`;
  }
  const pathVal = input.file_path || input.notebook_path || input.path;
  if (typeof pathVal === 'string' && pathVal.trim()) {
    return `${base} ${pathVal.trim()}`;
  }
  if (typeof input.pattern === 'string' && input.pattern.trim()) {
    return `${base} ${input.pattern.trim()}`;
  }
  return base;
}

function renderToolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          if (part.type === 'text' && typeof part.text === 'string') return part.text;
          if (part.type === 'image') return '[image]';
          try {
            return JSON.stringify(part);
          } catch {
            return '';
          }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    try {
      return JSON.stringify(content, null, 2);
    } catch {
      return '';
    }
  }
  return '';
}

const PATH_LOOKBEHIND_DISALLOW_CHARS = 'A-Za-z0-9_./-';
const PATH_LOOKBEHIND_DISALLOW_RE = new RegExp(`[${PATH_LOOKBEHIND_DISALLOW_CHARS}]`);
const PATH_DELIM_CHARS = '\\s"\'`\\)\\]\\}>,;!?，。、；：（）【】《》“”‘’！？「」『』';
const PATH_DELIM_RE = new RegExp(`[${PATH_DELIM_CHARS}]`);
const MAX_STREAM_PATH_HOLD = 1024;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function prepareGuestPathMappings(mappings) {
  const list = Array.isArray(mappings) ? mappings : mappings ? [mappings] : [];
  const seen = new Set();
  const out = [];
  for (const m of list) {
    if (!m || typeof m.guestRoot !== 'string' || typeof m.hostRoot !== 'string' || !m.hostRoot) continue;
    const guestRoot = m.guestRoot.replace(/\/+$/, '');
    if (!guestRoot.startsWith('/') || guestRoot.length <= 1) continue;
    if (seen.has(guestRoot)) continue;
    seen.add(guestRoot);
    out.push({ hostRoot: m.hostRoot, guestRoot });
  }
  out.sort((a, b) => b.guestRoot.length - a.guestRoot.length);
  return out;
}

function buildGuestPathRegex(prepared) {
  if (!prepared.length) return null;
  const alts = prepared.map((m) => escapeRegExp(m.guestRoot)).join('|');
  return new RegExp(
    `(?<![${PATH_LOOKBEHIND_DISALLOW_CHARS}])(?:${alts})(?:(?:/(?:[^${PATH_DELIM_CHARS}:]|:(?=[^${PATH_DELIM_CHARS}]))*)|(?=[${PATH_DELIM_CHARS}]|[.:](?:[${PATH_DELIM_CHARS}]|$)|$))`,
    'g',
  );
}

function remapSegmentWithPrevChar(text, prevChar, prepared, re, hasNonDelimNext = false) {
  if (!text) return '';
  const hasPrefix = Boolean(prevChar && PATH_LOOKBEHIND_DISALLOW_RE.test(prevChar));
  const hasSuffix = Boolean(hasNonDelimNext && text.endsWith(':'));
  const input = `${hasPrefix ? 'a' : ''}${text}${hasSuffix ? 'a' : ''}`;
  const replaced = input.replace(re, (match) => mapGuestToHostPath(match, prepared));
  const start = hasPrefix ? 1 : 0;
  const end = hasSuffix ? replaced.length - 1 : replaced.length;
  return replaced.slice(start, end);
}

function shouldHoldCandidate(buffer, idx, prevChar, prepared) {
  const chBefore = idx > 0 ? buffer[idx - 1] : prevChar;
  if (chBefore && PATH_LOOKBEHIND_DISALLOW_RE.test(chBefore)) return false;
  const tail = buffer.slice(idx);
  for (const m of prepared) {
    const root = m.guestRoot;
    if (tail.length <= root.length) {
      if (root.startsWith(tail)) return true;
      continue;
    }
    if (!tail.startsWith(root)) continue;
    const rest = tail.slice(root.length);
    if (rest[0] === '/') {
      if (!PATH_DELIM_RE.test(rest)) return true;
      continue;
    }
    if (rest === '.' || rest === ':') return true;
  }
  return false;
}

function remapGuestPathsInText(text, mappings) {
  if (typeof text !== 'string' || !text || !text.includes('/')) return text;
  const prepared = prepareGuestPathMappings(mappings);
  const re = buildGuestPathRegex(prepared);
  if (!re) return text;
  return text.replace(re, (match) => mapGuestToHostPath(match, prepared));
}

function createStreamingGuestPathRemapper(mappings, opts = {}) {
  const prepared = prepareGuestPathMappings(mappings);
  const re = buildGuestPathRegex(prepared);
  if (!re) {
    return {
      push(chunk) {
        return typeof chunk === 'string' ? chunk : '';
      },
      flush() {
        return '';
      },
      reset() {},
    };
  }

  const rawMaxHold = opts && typeof opts.maxHoldLen === 'number' ? opts.maxHoldLen : MAX_STREAM_PATH_HOLD;
  const maxHoldLen = Number.isFinite(rawMaxHold) && rawMaxHold > 0 ? Math.floor(rawMaxHold) : MAX_STREAM_PATH_HOLD;

  let pending = '';
  let prevChar = '';

  function findHoldStart(buffer) {
    let idx = buffer.indexOf('/');
    while (idx !== -1) {
      if (shouldHoldCandidate(buffer, idx, prevChar, prepared)) {
        return idx;
      }
      idx = buffer.indexOf('/', idx + 1);
    }
    return buffer.length;
  }

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || chunk.length === 0) return '';
      if (pending.length === 0 && !chunk.includes('/')) {
        prevChar = chunk[chunk.length - 1];
        return chunk;
      }
      const buffer = pending + chunk;
      let holdStart = findHoldStart(buffer);
      if (holdStart < buffer.length && buffer.length - holdStart > maxHoldLen) {
        holdStart = buffer.length;
      }
      const emitPart = holdStart === buffer.length ? buffer : buffer.slice(0, holdStart);
      const nextPending = holdStart === buffer.length ? '' : buffer.slice(holdStart);
      if (emitPart.length === 0) {
        pending = nextPending;
        return '';
      }
      const hasNonDelimNext = nextPending.length > 0 && !PATH_DELIM_RE.test(nextPending[0]);
      const out = remapSegmentWithPrevChar(emitPart, prevChar, prepared, re, hasNonDelimNext);
      prevChar = emitPart[emitPart.length - 1];
      pending = nextPending;
      return out;
    },
    flush() {
      const tail = pending;
      const lastPrev = prevChar;
      pending = '';
      prevChar = '';
      if (!tail) return '';
      return remapSegmentWithPrevChar(tail, lastPrev, prepared, re, false);
    },
    reset() {
      pending = '';
      prevChar = '';
    },
  };
}

function mapClaudeStopReason(resultMsg) {
  const stop = resultMsg && (resultMsg.stop_reason || resultMsg.subtype);
  if (stop === 'max_tokens') return 'max_tokens';
  if (stop === 'refusal') return 'refusal';
  if (stop === 'interrupted' || stop === 'cancelled' || stop === 'canceled') return 'cancelled';
  return 'end_turn';
}

function buildTurnUsage(usageObj) {
  if (!usageObj || typeof usageObj !== 'object') return undefined;
  const inputTokens = Number.isFinite(usageObj.input_tokens) ? Math.max(0, Math.floor(usageObj.input_tokens)) : 0;
  const outputTokens = Number.isFinite(usageObj.output_tokens) ? Math.max(0, Math.floor(usageObj.output_tokens)) : 0;
  const cachedReadTokens = Number.isFinite(usageObj.cache_read_input_tokens)
    ? Math.max(0, Math.floor(usageObj.cache_read_input_tokens))
    : 0;
  const cachedWriteTokens = Number.isFinite(usageObj.cache_creation_input_tokens)
    ? Math.max(0, Math.floor(usageObj.cache_creation_input_tokens))
    : 0;
  const totalTokens = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
  if (totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    totalTokens,
  };
}

function actionRequiredRpcError(issue, detail) {
  const msgs = localizedIssueMessages(issue);
  return {
    code: -32603,
    message: detail || msgs.en,
    data: {
      issue,
      _meta: {
        cindy: {
          kind: 'action-required',
          userMessage: msgs.en.slice(0, 300),
          userMessages: {
            en: msgs.en.slice(0, 300),
            'zh-CN': msgs['zh-CN'].slice(0, 300),
          },
          action: 'open-plugin-settings',
        },
      },
    },
  };
}

function classifyClaudeError(errorText, modelId) {
  const raw = String(errorText || 'Claude Code returned an error inside Cage.');
  const lower = raw.toLowerCase();

  if (
    lower.includes('rate limit') ||
    lower.includes('usage limit') ||
    lower.includes('limit reached') ||
    lower.includes('quota exceeded') ||
    lower.includes('hit your limit') ||
    lower.includes('429')
  ) {
    return {
      code: -32603,
      message: raw,
      data: {
        _meta: {
          cindy: {
            kind: 'usage-limit',
            ...(modelId ? { model: modelId } : {}),
          },
        },
      },
    };
  }

  if (
    lower.includes('not logged in') ||
    lower.includes('authentication') ||
    lower.includes('unauthorized') ||
    lower.includes('oauth') ||
    lower.includes('401') ||
    lower.includes('sign in')
  ) {
    return {
      code: -32000,
      message: raw,
      data: {
        _meta: {
          cindy: {
            kind: 'auth-required',
          },
        },
      },
    };
  }

  if (lower.includes('overloaded') || lower.includes('529') || lower.includes('capacity')) {
    return {
      code: -32603,
      message: raw,
      data: {
        _meta: {
          cindy: {
            kind: 'overloaded',
            ...(modelId ? { model: modelId } : {}),
          },
        },
      },
    };
  }

  if (
    lower.includes('econnrefused') ||
    lower.includes('etimedout') ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('socket hang up') ||
    lower.includes('proxy')
  ) {
    return {
      code: -32603,
      message: raw,
      data: {
        _meta: {
          cindy: {
            kind: 'network-error',
          },
        },
      },
    };
  }

  return {
    code: -32603,
    message: raw,
  };
}

function convertAcpPromptToClaudeContent(promptBlocks, mappings) {
  if (!Array.isArray(promptBlocks) || promptBlocks.length === 0) return '';
  const blocks = [];
  for (const item of promptBlocks) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      blocks.push({ type: 'text', text: item.text });
    } else if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: item.mimeType,
          data: item.data,
        },
      });
    } else if (item.type === 'resource_link' && typeof item.uri === 'string') {
      let display = item.uri;
      if (item.uri.startsWith('file://')) {
        try {
          const decoded = decodeURIComponent(item.uri.replace(/^file:\/\/\/?/i, ''));
          const winPath = /^[A-Za-z]:/.test(decoded) ? decoded.replace(/\//g, '\\') : decoded;
          display = mapHostToGuestPath(winPath, mappings);
        } catch {
          display = item.uri;
        }
      }
      blocks.push({
        type: 'text',
        text: `[File: ${item.name || display} (${display})]`,
      });
    } else if (item.type === 'resource' && item.resource && typeof item.resource === 'object') {
      const res = item.resource;
      const text = typeof res.text === 'string' ? res.text : '';
      const uri = typeof res.uri === 'string' ? res.uri : '';
      if (text) {
        blocks.push({
          type: 'text',
          text: uri ? `[Context ${uri}]\n${text}` : text,
        });
      }
    }
  }
  if (blocks.length === 0) return '';
  if (blocks.every((b) => b.type === 'text')) {
    return blocks.map((b) => b.text).join('\n');
  }
  return blocks;
}

function parsePermissionClientOutcome(result) {
  if (!result || typeof result !== 'object') return { selected: false, optionId: null };
  const nested = result.outcome && typeof result.outcome === 'object' ? result.outcome : result;
  if (nested.outcome === 'selected' && typeof nested.optionId === 'string') {
    return { selected: true, optionId: nested.optionId };
  }
  return { selected: false, optionId: null };
}

function parseSystemPromptAndSnapshot(params, clientSupportsSnapshot) {
  const meta = params && params._meta && typeof params._meta === 'object' ? params._meta : {};
  const cindyMeta = meta.cindy && typeof meta.cindy === 'object' ? meta.cindy : {};
  const snapshot = cindyMeta.contextSnapshot;

  if (
    clientSupportsSnapshot &&
    snapshot &&
    typeof snapshot === 'object' &&
    snapshot.version === 1 &&
    typeof snapshot.snapshotId === 'string' &&
    snapshot.snapshotId.length > 0 &&
    typeof snapshot.text === 'string'
  ) {
    const byteLen = Buffer.byteLength(snapshot.text, 'utf8');
    if (byteLen <= CONTEXT_SNAPSHOT_MAX_BYTES) {
      return {
        appendText: snapshot.text,
        snapshotReceipt: { snapshotId: snapshot.snapshotId },
      };
    }
  }

  if (params && params.systemPrompt !== undefined) {
    const sp = params.systemPrompt;
    if (!sp || typeof sp !== 'object' || sp.mode !== 'append' || !Array.isArray(sp.content)) {
      throw {
        jsonrpcError: {
          code: -32602,
          message: 'Unsupported systemPrompt format: expected { mode: "append", content: [...] }.',
        },
      };
    }
    const texts = [];
    for (const block of sp.content) {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') {
        throw {
          jsonrpcError: {
            code: -32602,
            message: 'Unsupported systemPrompt content block: only text blocks are supported.',
          },
        };
      }
      texts.push(block.text);
    }
    const joined = texts.join('\n').trim();
    if (Buffer.byteLength(joined, 'utf8') > CONTEXT_SNAPSHOT_MAX_BYTES * 2) {
      throw {
        jsonrpcError: {
          code: -32602,
          message: 'systemPrompt exceeds maximum supported size.',
        },
      };
    }
    return { appendText: joined, snapshotReceipt: null };
  }

  return { appendText: '', snapshotReceipt: null };
}

function createAcpServer(deps = {}) {
  const sendLine = deps.sendLine || ((obj) => process.stdout.write(JSON.stringify(obj) + '\n'));
  const log = deps.log || ((msg) => process.stderr.write(`[claude-cage-acp] ${msg}\n`));
  const nowFn = deps.now || (() => Date.now());
  const perfNowFn = deps.perfNow || (() => performance.now());
  const inspectFn = deps.liveInspectCage || liveInspectCage;
  const spawnGuestFn = deps.spawnGuest || spawnCageGuestProcess;
  const resolveCwdFn = deps.resolveSharedCwd || resolveSharedCwd;
  const readStateFn = deps.readState || (() => readState(deps.stateDir));
  const touchActivityFn = deps.touchActivity || ((ts) => touchActivity(ts, deps.stateDir));
  const argv = deps.argv || process.argv.slice(2);
  const startupTimeoutMs = deps.startupTimeoutMs || GUEST_STARTUP_TIMEOUT_MS;
  const leaseLimitMs = deps.leaseLimitMs || LEASE_LIMIT_MS;
  const leaseRenewMaxMs = deps.leaseRenewMaxMs || LEASE_RENEW_MAX_MS;

  const unsupportedRemoteFlag = argv.includes('--cindy-remote-workspace')
    || argv.includes('--cindy-guest-workspace')
    || argv.includes('--cindy-host-tools-only');

  let clientSupportsSnapshot = false;
  let isShutdown = false;
  let outboundReqSeq = 0;
  const pendingClientRequests = new Map();
  const sessions = new Map();

  function sendResponse(id, result) {
    sendLine({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, errObj) {
    sendLine({ jsonrpc: '2.0', id, error: errObj });
  }

  function sendNotification(method, params) {
    sendLine({ jsonrpc: '2.0', method, params });
  }

  function requestClient(method, params) {
    const id = `cage-req-${++outboundReqSeq}`;
    return new Promise((resolve, reject) => {
      pendingClientRequests.set(id, { resolve, reject });
      sendLine({ jsonrpc: '2.0', id, method, params });
    });
  }

  function createSessionRunner({ sessionId, resumeId, hostCwd, admission, mapping, appendSystemPrompt }) {
    const allMappings = buildAllMappings(mapping, admission.projects);
    const textRemapper = createStreamingGuestPathRemapper(allMappings);
    const guest = spawnGuestFn(admission.exe, admission.env);
    if (guest.stdin) guest.stdin.on('error', () => {});
    let wall = 0;
    let deadline = 0;
    let closed = false;
    let started = false;
    let ready = false;
    let leaseTimer = null;
    let expiryTimer = null;
    let startupTimer = null;
    let stderrTail = '';

    const pendingControl = new Map();
    let activePrompt = null;
    let models = FALLBACK_MODELS.map((m) => ({ ...m, efforts: [...m.efforts] }));
    let currentModel = 'default';
    let currentMode = DEFAULT_MODE;
    let currentEffort = 'high';
    let contextWindow = 200_000;
    let sawStreamedText = false;
    let sawStreamedThinking = false;
    let currentTurnMessageId = 0;
    let requestStartMs = 0;
    let lastContextUsed = 0;

    const authorized = () => !closed && perfNowFn() < deadline && nowFn() < wall;

    function sendGuestFrame(frame) {
      if (!authorized()) throw new CageError('unsafe', 'Cage lease expired.');
      guest.stdin.write(JSON.stringify(frame) + '\n');
    }

    function sendClaudeJson(payload) {
      const encoded = Buffer.from(JSON.stringify(payload) + '\n', 'utf8').toString('base64');
      sendGuestFrame({ type: 'data', data: encoded });
    }

    function sendControlRequest(requestObj, timeoutMs = 15_000) {
      const requestId = `ctrl-${crypto.randomUUID().slice(0, 12)}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingControl.delete(requestId);
          reject(new CageError('timeout', `Claude control request timed out: ${requestObj.subtype}`));
        }, timeoutMs);
        if (timer.unref) timer.unref();
        pendingControl.set(requestId, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        try {
          sendClaudeJson({
            type: 'control_request',
            request_id: requestId,
            request: requestObj,
          });
        } catch (err) {
          clearTimeout(timer);
          pendingControl.delete(requestId);
          reject(err);
        }
      });
    }

    function applyLease(verified) {
      const remaining = Math.min(verified.lease - nowFn(), leaseLimitMs);
      if (!Number.isFinite(remaining) || remaining <= 0) {
        throw new CageError('unsafe', 'Claude Cage safety lease expired.');
      }
      if (
        verified.revision !== admission.revision ||
        verified.account.digestId !== admission.account.digestId
      ) {
        throw new CageError('changed', 'Claude Cage safety gate, proxy route, or account changed.');
      }
      // Verify the directory is still shared and canonical.
      const rechecked = resolveCwdFn(hostCwd, verified.projects);
      if (rechecked.guestCwd !== mapping.guestCwd) {
        throw new CageError('unshared-directory', 'Project directory is no longer shared in Claude Cage.');
      }
      wall = nowFn() + remaining;
      deadline = perfNowFn() + remaining;
      return remaining;
    }

    function teardown(reasonIssue, reasonMessage) {
      if (closed) return;
      closed = true;
      textRemapper.reset();
      clearTimeout(leaseTimer);
      clearTimeout(expiryTimer);
      clearTimeout(startupTimer);

      const err = new CageError(reasonIssue || 'disconnected', reasonMessage || 'Cage session terminated.');
      for (const [, waiter] of pendingControl) waiter.reject(err);
      pendingControl.clear();

      if (activePrompt) {
        const p = activePrompt;
        activePrompt = null;
        p.reject(actionRequiredRpcError(reasonIssue || 'unsafe', reasonMessage));
      }

      try {
        guest.stdin.destroy();
      } catch {
        // ignore
      }
      if (guest.exitCode === null && guest.signalCode === null) {
        try {
          guest.kill();
        } catch {
          // ignore
        }
      }
      sessions.delete(sessionId);
    }

    function scheduleLeaseRenewal(ttlMs) {
      clearTimeout(leaseTimer);
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => {
        teardown('unsafe', 'Claude Cage safety lease expired; session terminated.');
      }, Math.max(10, ttlMs));
      if (expiryTimer.unref) expiryTimer.unref();

      const interval = Math.min(leaseRenewMaxMs, Math.max(LEASE_RENEW_MIN_MS, Math.floor(ttlMs * 0.4)));
      leaseTimer = setTimeout(async () => {
        if (closed) return;
        try {
          const state = readStateFn();
          const fresh = await inspectFn({
            customCagePath: state.customCagePath,
            boundAccountId: state.boundAccountId,
            now: nowFn(),
          });
          if (closed) return;
          const nextTtl = applyLease(fresh);
          scheduleLeaseRenewal(nextTtl);
          if (started) {
            sendGuestFrame({ type: 'pulse', until: wall });
          }
        } catch (err) {
          const issue = err instanceof CageError ? err.issue : 'unsafe';
          teardown(issue, (err && err.message) || 'Cage safety lease renewal failed.');
        }
      }, interval);
      if (leaseTimer.unref) leaseTimer.unref();
    }

    function emitUpdate(update) {
      sendNotification('session/update', { sessionId, update });
    }

    function emitTextChunk(text) {
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        messageId: `m-${currentTurnMessageId || 1}`,
        content: { type: 'text', text },
      });
    }

    function flushStreamedText() {
      const tail = textRemapper.flush();
      if (tail.length > 0) {
        emitTextChunk(tail);
      }
    }

    async function handlePermissionControlRequest(frame) {
      const req = frame.request || {};
      const toolName = String(req.tool_name || 'tool');
      const rawInput = req.input && typeof req.input === 'object' ? req.input : {};
      const mapped = remapToolInputPaths(rawInput, allMappings, 'toHost');
      const displayInput = mapped.value;
      const toolCallId = String(req.tool_use_id || frame.request_id);
      const locations = extractToolLocations(displayInput, allMappings);

      let decision;
      try {
        const clientResult = await requestClient('session/request_permission', {
          sessionId,
          toolCall: {
            toolCallId,
            title: formatToolTitle(toolName, displayInput),
            name: toolName,
            kind: mapToolKind(toolName),
            rawInput: displayInput,
            ...(locations ? { locations } : {}),
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        });
        decision = parsePermissionClientOutcome(clientResult);
      } catch {
        decision = { selected: false, optionId: null };
      }

      if (closed) return;
      const allow = decision.selected && (decision.optionId === 'allow_once' || decision.optionId === 'allow_always');
      if (allow) {
        const backToGuest = remapToolInputPaths(displayInput, allMappings, 'toGuest').value;
        const responseBody = {
          behavior: 'allow',
          updatedInput: backToGuest,
        };
        if (decision.optionId === 'allow_always' && Array.isArray(req.permission_suggestions) && req.permission_suggestions.length > 0) {
          responseBody.updatedPermissions = req.permission_suggestions;
        }
        sendClaudeJson({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: responseBody,
          },
        });
      } else {
        sendClaudeJson({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: frame.request_id,
            response: {
              behavior: 'deny',
              message: 'Tool call denied by user in Cindy.',
            },
          },
        });
      }
    }

    function handleClaudeMessage(msg) {
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'control_response' && msg.response && msg.response.request_id) {
        const waiter = pendingControl.get(msg.response.request_id);
        if (waiter) {
          pendingControl.delete(msg.response.request_id);
          if (msg.response.subtype === 'success') {
            waiter.resolve(msg.response.response || {});
          } else {
            waiter.reject(new Error(msg.response.error || 'Claude control request rejected.'));
          }
        }
        return;
      }

      if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'can_use_tool') {
        flushStreamedText();
        void handlePermissionControlRequest(msg).catch((err) => {
          log(`permission handler error: ${err && err.message ? err.message : err}`);
        });
        return;
      }

      if (msg.type === 'stream_event' && msg.event && typeof msg.event === 'object') {
        const ev = msg.event;
        if (ev.type === 'message_start') {
          flushStreamedText();
          requestStartMs = nowFn();
          sawStreamedText = false;
          sawStreamedThinking = false;
          currentTurnMessageId += 1;
          const u = ev.message && ev.message.usage;
          if (u && typeof u === 'object') {
            const used = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
            if (used > 0) {
              lastContextUsed = used;
              emitUpdate({
                sessionUpdate: 'usage_update',
                used,
                size: contextWindow,
              });
            }
          }
        } else if (ev.type === 'content_block_start') {
          flushStreamedText();
        } else if (ev.type === 'content_block_delta' && ev.delta) {
          if (ev.delta.type === 'text_delta') {
            if (typeof ev.delta.text === 'string' && ev.delta.text.length > 0) {
              sawStreamedText = true;
              const out = textRemapper.push(ev.delta.text);
              if (out.length > 0) {
                emitTextChunk(out);
              }
            }
          } else {
            flushStreamedText();
            if (ev.delta.type === 'thinking_delta') {
              const thinkingText = typeof ev.delta.thinking === 'string'
                ? ev.delta.thinking
                : (typeof ev.delta.text === 'string' ? ev.delta.text : '');
              if (thinkingText.length > 0) {
                sawStreamedThinking = true;
                emitUpdate({
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: thinkingText },
                });
              }
            }
          }
        } else if (ev.type === 'content_block_stop' || ev.type === 'message_stop') {
          flushStreamedText();
        } else if (ev.type === 'message_delta') {
          flushStreamedText();
          if (ev.usage && typeof ev.usage === 'object') {
            const outTokens = Number.isFinite(ev.usage.output_tokens) ? Math.floor(ev.usage.output_tokens) : 0;
            if (outTokens > 0) {
              const durationMs = requestStartMs > 0 ? Math.max(1, nowFn() - requestStartMs) : undefined;
              emitUpdate({
                sessionUpdate: 'usage_update',
                ...(lastContextUsed > 0 ? { used: lastContextUsed + outTokens, size: contextWindow } : {}),
                _meta: {
                  cindy: {
                    requestUsage: {
                      outputTokens: outTokens,
                      ...(durationMs ? { durationMs } : {}),
                    },
                  },
                },
              });
            }
          }
        }
        return;
      }

      if (msg.type === 'assistant' && msg.message && Array.isArray(msg.message.content)) {
        flushStreamedText();
        for (const block of msg.message.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking && !sawStreamedThinking) {
            emitUpdate({
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: block.thinking },
            });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text && !sawStreamedText) {
            emitTextChunk(remapGuestPathsInText(block.text, allMappings));
          } else if (block.type === 'tool_use' && block.id) {
            const rawInput = block.input && typeof block.input === 'object' ? block.input : {};
            const displayInput = remapToolInputPaths(rawInput, allMappings, 'toHost').value;
            const locations = extractToolLocations(displayInput, allMappings);
            emitUpdate({
              sessionUpdate: 'tool_call',
              toolCallId: String(block.id),
              name: String(block.name || 'tool'),
              title: formatToolTitle(block.name, displayInput),
              kind: mapToolKind(block.name),
              status: 'in_progress',
              rawInput: displayInput,
              ...(locations ? { locations } : {}),
            });
            if (block.name === 'TodoWrite' && Array.isArray(rawInput.todos)) {
              emitUpdate({
                sessionUpdate: 'plan',
                entries: rawInput.todos
                  .filter((t) => t && typeof t.content === 'string' && t.content.trim())
                  .map((t) => ({
                    content: t.content.trim(),
                    priority: String(t.priority || 'medium'),
                    status: String(t.status || 'pending'),
                  })),
              });
            }
          }
        }
        sawStreamedText = false;
        sawStreamedThinking = false;
        return;
      }

      if (msg.type === 'user' && msg.message && Array.isArray(msg.message.content)) {
        flushStreamedText();
        for (const block of msg.message.content) {
          if (!block || block.type !== 'tool_result' || !block.tool_use_id) continue;
          const rendered = remapGuestPathsInText(renderToolResultText(block.content), allMappings);
          emitUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId: String(block.tool_use_id),
            status: block.is_error === true ? 'failed' : 'completed',
            content: [{ type: 'content', content: { type: 'text', text: rendered } }],
          });
        }
        return;
      }

      if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
        const compactTokens = msg.compact_metadata && typeof msg.compact_metadata.post_tokens === 'number'
          ? Math.floor(msg.compact_metadata.post_tokens)
          : lastContextUsed;
        emitUpdate({
          sessionUpdate: 'usage_update',
          used: Math.max(0, compactTokens || 0),
          size: contextWindow,
          _meta: { cindy: { compacted: true } },
        });
        return;
      }

      if (msg.type === 'result') {
        flushStreamedText();
        if (msg.modelUsage && typeof msg.modelUsage === 'object') {
          for (const stats of Object.values(msg.modelUsage)) {
            if (stats && typeof stats.contextWindow === 'number' && stats.contextWindow > 0) {
              contextWindow = Math.floor(stats.contextWindow);
              break;
            }
          }
        }
        const pending = activePrompt;
        activePrompt = null;
        if (!pending) return;

        if (msg.is_error === true) {
          const errText =
            (typeof msg.result === 'string' && msg.result) ||
            (Array.isArray(msg.errors) && msg.errors.join('; ')) ||
            'Claude Code turn failed inside Cage.';
          pending.reject(classifyClaudeError(errText, currentModel));
          return;
        }

        const usage = buildTurnUsage(msg.usage);
        pending.resolve({
          stopReason: mapClaudeStopReason(msg),
          ...(usage ? { usage } : {}),
        });
      }
    }

    const readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        if (err) reject(err);
        else resolve(val);
      };

      startupTimer = setTimeout(() => {
        const err = new CageError('timeout', 'Timed out starting Claude Code inside Claude Cage VM.');
        teardown('timeout', err.message);
        done(err);
      }, startupTimeoutMs);
      if (startupTimer.unref) startupTimer.unref();

      guest.stderr.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        stderrTail = (stderrTail + str).slice(-2048);
        log(`guest stderr: ${str.trim()}`);
      });

      guest.once('error', (err) => {
        const wrapped = new CageError('guest', `Failed to spawn Claude Cage guest: ${err.message}`);
        teardown('guest', wrapped.message);
        done(wrapped);
      });

      guest.once('close', (code) => {
        const match = stderrTail.match(new RegExp(`${GUEST_STDERR_PREFIX}([a-z-]+)`));
        const issue = match ? match[1] : (code === 0 ? 'disconnected' : 'guest');
        const msg = match
          ? `Claude Cage guest terminated (${issue}).`
          : `Claude Cage guest exited with code ${code}.`;
        teardown(issue, msg);
        done(new CageError(issue, msg));
      });

      const rl = readline.createInterface({ input: guest.stdout, crlfDelay: Infinity });
      rl.on('line', async (line) => {
        if (closed) return;
        if (!started) {
          if (line !== HANDSHAKE_HELLO) return;
          started = true;
          try {
            const initialTtl = applyLease(admission);
            scheduleLeaseRenewal(initialTtl);
            const claudeArgs = [
              '--input-format',
              'stream-json',
              '--output-format',
              'stream-json',
              '--verbose',
              '--include-partial-messages',
              '--permission-prompt-tool',
              'stdio',
              '--permission-mode',
              currentMode,
              '--setting-sources=user',
              '--strict-mcp-config',
            ];
            if (resumeId) {
              claudeArgs.push('--resume', resumeId);
            } else {
              claudeArgs.push('--session-id', sessionId);
            }
            sendGuestFrame({
              type: 'start',
              until: wall,
              launch: {
                mode: 'chat',
                profile: admission.account.profile,
                subject: admission.account.subject,
                cwd: mapping.guestCwd,
                args: claudeArgs,
              },
            });
          } catch (err) {
            const issue = err instanceof CageError ? err.issue : 'unsafe';
            teardown(issue, err.message);
            done(err);
          }
          return;
        }

        if (!ready) {
          if (line !== HANDSHAKE_READY) return;
          ready = true;
          try {
            const cageHint =
              `Use the shared project directory ${mapping.guestCwd}. ` +
              'Claude Code tools run inside a local Linux Claude Cage VM. ' +
              'System paths and tools refer to the Linux VM, and host-only Windows paths outside shared projects are unavailable.';
            const fullAppend = appendSystemPrompt
              ? `${appendSystemPrompt}\n\n${cageHint}`
              : cageHint;
            const initRes = await sendControlRequest({
              subtype: 'initialize',
              appendSystemPrompt: fullAppend,
            }, 20_000);
            models = normalizeGuestModels(initRes && initRes.models);
            if (!models.some((m) => m.id === currentModel)) {
              currentModel = models[0].id;
            }
            const firstModel = models.find((m) => m.id === currentModel) || models[0];
            if (firstModel && firstModel.defaultEffort) {
              currentEffort = firstModel.defaultEffort;
            }
            done(null, initRes);
          } catch (err) {
            const issue = err instanceof CageError ? err.issue : 'guest';
            teardown(issue, err.message);
            done(err);
          }
          return;
        }

        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        handleClaudeMessage(parsed);
      });
    });

    return {
      sessionId,
      readyPromise,
      getConfigOptions: () => buildConfigOptions(models, currentModel, currentMode, currentEffort),
      async setConfigOption(configId, value) {
        if (!authorized()) throw actionRequiredRpcError('unsafe', 'Cage lease expired.');
        if (configId === 'model') {
          const found = models.find((m) => m.id === value);
          if (!found) {
            throw { code: -32602, message: `Unknown model: ${value}` };
          }
          await sendControlRequest({ subtype: 'set_model', model: value });
          currentModel = value;
          if (Array.isArray(found.efforts) && found.efforts.length > 0 && !found.efforts.includes(currentEffort)) {
            currentEffort = found.defaultEffort || found.efforts[0];
          }
          return buildConfigOptions(models, currentModel, currentMode, currentEffort);
        }
        if (configId === 'mode') {
          const normalized = value === 'accept-edits' ? 'acceptEdits' : value;
          if (!HARNESS_MODES.includes(normalized)) {
            throw { code: -32602, message: `Unsupported mode: ${value}` };
          }
          await sendControlRequest({ subtype: 'set_permission_mode', mode: normalized });
          currentMode = normalized;
          return buildConfigOptions(models, currentModel, currentMode, currentEffort);
        }
        if (configId === 'thought_level') {
          if (!CINDY_EFFORTS.includes(value)) {
            throw { code: -32602, message: `Unsupported reasoning effort: ${value}` };
          }
          try {
            await sendControlRequest({ subtype: 'set_effort', effort: value });
          } catch {
            // Fall back to max_thinking_tokens when the guest Claude CLI does not support set_effort.
            const budget = EFFORT_THINKING_BUDGET[value] || 10_000;
            await sendControlRequest({ subtype: 'set_max_thinking_tokens', max_thinking_tokens: budget });
          }
          currentEffort = value;
          return buildConfigOptions(models, currentModel, currentMode, currentEffort);
        }
        throw { code: -32602, message: `Unknown config option: ${configId}` };
      },
      prompt(promptBlocks) {
        if (!authorized()) {
          return Promise.reject(actionRequiredRpcError('unsafe', 'Cage safety lease is no longer valid.'));
        }
        if (activePrompt) {
          return Promise.reject({ code: -32603, message: 'A prompt turn is already running in this session.' });
        }
        touchActivityFn(nowFn());
        const content = convertAcpPromptToClaudeContent(promptBlocks, allMappings);
        return new Promise((resolve, reject) => {
          activePrompt = { resolve, reject };
          try {
            sendClaudeJson({
              type: 'user',
              session_id: sessionId,
              message: { role: 'user', content },
            });
          } catch (err) {
            activePrompt = null;
            reject(actionRequiredRpcError(err instanceof CageError ? err.issue : 'unsafe', err.message));
          }
        });
      },
      async cancel() {
        if (closed || !ready) return;
        try {
          await sendControlRequest({ subtype: 'interrupt' }, 5_000);
        } catch {
          // Best effort cancel; if guest does not answer, leave lease/session teardown intact.
        }
      },
      close() {
        if (closed) return;
        try {
          if (started && authorized()) sendGuestFrame({ type: 'end' });
        } catch {
          // ignore
        }
        teardown('disconnected', 'Session closed.');
      },
    };
  }

  async function handleStartSession(params, isResume) {
    if (isShutdown) {
      throw { code: -32603, message: 'ACP bridge is shutting down.' };
    }
    if (unsupportedRemoteFlag) {
      throw {
        code: -32603,
        message: 'Claude · Cage only supports local Windows workspaces shared with Claude Cage.',
      };
    }

    let resumeId = null;
    if (isResume) {
      const rawSessionId = params && typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(rawSessionId)) {
        throw {
          code: -32602,
          message: 'session/resume requires a valid sessionId.',
        };
      }
      resumeId = rawSessionId;
    }

    const hostCwd = params && typeof params.cwd === 'string' ? params.cwd : '';
    const { appendText, snapshotReceipt } = parseSystemPromptAndSnapshot(params, clientSupportsSnapshot);

    const state = readStateFn();
    let admission;
    try {
      admission = await inspectFn({
        customCagePath: state.customCagePath,
        boundAccountId: state.boundAccountId,
        now: nowFn(),
      });
    } catch (err) {
      const issue = err instanceof CageError ? err.issue : 'unavailable';
      throw actionRequiredRpcError(issue, err && err.message);
    }

    if (isShutdown) {
      throw { code: -32603, message: 'ACP bridge is shutting down.' };
    }

    let mapping;
    try {
      mapping = resolveCwdFn(hostCwd, admission.projects);
    } catch (err) {
      const issue = err instanceof CageError ? err.issue : 'unshared-directory';
      throw actionRequiredRpcError(issue, err && err.message);
    }

    const sessionId = resumeId || crypto.randomUUID();
    const existing = sessions.get(sessionId);
    if (existing) {
      existing.close();
    }

    const runner = createSessionRunner({
      sessionId,
      resumeId,
      hostCwd,
      admission,
      mapping,
      appendSystemPrompt: appendText,
    });
    sessions.set(sessionId, runner);

    try {
      await runner.readyPromise;
    } catch (err) {
      sessions.delete(sessionId);
      const issue = err instanceof CageError ? err.issue : 'guest';
      throw actionRequiredRpcError(issue, err && err.message);
    }

    if (isShutdown) {
      runner.close();
      throw { code: -32603, message: 'ACP bridge is shutting down.' };
    }

    const result = {
      sessionId,
      configOptions: runner.getConfigOptions(),
    };
    if (snapshotReceipt) {
      result._meta = { cindy: { contextSnapshot: snapshotReceipt } };
    }
    return result;
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    // Handle responses to our reverse JSON-RPC requests (e.g. session/request_permission).
    if (!msg.method && Object.prototype.hasOwnProperty.call(msg, 'id') && pendingClientRequests.has(msg.id)) {
      const waiter = pendingClientRequests.get(msg.id);
      pendingClientRequests.delete(msg.id);
      if (msg.error) waiter.reject(msg.error);
      else waiter.resolve(msg.result);
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null;
    const method = msg.method;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    try {
      if (method === 'initialize') {
        const clientMeta = params._meta && params._meta.cindy && params._meta.cindy.contextSnapshot;
        clientSupportsSnapshot = Boolean(clientMeta && clientMeta.version === 1);
        const result = {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: {
              image: true,
              audio: false,
              embeddedContext: true,
            },
            mcpCapabilities: {
              http: false,
              sse: false,
            },
            sessionCapabilities: {
              resume: {},
              close: {},
              systemPrompt: {},
            },
          },
          agentInfo: {
            name: 'claude-cage',
            title: 'Claude · Cage',
            version: PLUGIN_VERSION,
          },
          authMethods: [],
        };
        if (clientSupportsSnapshot) {
          result._meta = {
            cindy: {
              contextSnapshot: {
                version: 1,
                maxUtf8Bytes: CONTEXT_SNAPSHOT_MAX_BYTES,
              },
            },
          };
        }
        if (hasId) sendResponse(msg.id, result);
        return;
      }

      if (method === 'session/new') {
        const res = await handleStartSession(params, false);
        if (hasId) sendResponse(msg.id, res);
        return;
      }

      if (method === 'session/resume') {
        const res = await handleStartSession(params, true);
        if (hasId) sendResponse(msg.id, res);
        return;
      }

      if (method === 'session/set_config_option') {
        const runner = sessions.get(params.sessionId);
        if (!runner) throw { code: -32002, message: 'Session not found.' };
        const configOptions = await runner.setConfigOption(params.configId, params.value);
        if (hasId) sendResponse(msg.id, { configOptions });
        return;
      }

      if (method === 'session/prompt') {
        const runner = sessions.get(params.sessionId);
        if (!runner) throw { code: -32002, message: 'Session not found.' };
        const res = await runner.prompt(params.prompt);
        if (hasId) sendResponse(msg.id, res);
        return;
      }

      if (method === 'session/cancel') {
        const runner = sessions.get(params.sessionId);
        if (runner) await runner.cancel();
        if (hasId) sendResponse(msg.id, {});
        return;
      }

      if (method === 'session/close') {
        const runner = sessions.get(params.sessionId);
        if (runner) runner.close();
        if (hasId) sendResponse(msg.id, {});
        return;
      }

      if (hasId) {
        sendError(msg.id, { code: -32601, message: `Method not found: ${method}` });
      }
    } catch (err) {
      if (!hasId) return;
      if (err && err.jsonrpcError) {
        sendError(msg.id, err.jsonrpcError);
      } else if (err && typeof err.code === 'number' && typeof err.message === 'string') {
        sendError(msg.id, err);
      } else {
        sendError(msg.id, {
          code: -32603,
          message: (err && err.message) || String(err),
        });
      }
    }
  }

  function shutdown() {
    isShutdown = true;
    for (const runner of [...sessions.values()]) {
      runner.close();
    }
    sessions.clear();
    for (const [, waiter] of pendingClientRequests) {
      waiter.reject(new Error('ACP bridge shutting down.'));
    }
    pendingClientRequests.clear();
  }

  return {
    handleMessage,
    shutdown,
    getSessionCount: () => sessions.size,
  };
}

module.exports = {
  normalizeGuestModels,
  buildConfigOptions,
  mapToolKind,
  formatToolTitle,
  remapGuestPathsInText,
  createStreamingGuestPathRemapper,
  buildTurnUsage,
  actionRequiredRpcError,
  classifyClaudeError,
  convertAcpPromptToClaudeContent,
  parsePermissionClientOutcome,
  createAcpServer,
};
