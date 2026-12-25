/*
 * Claude · Cage — Browser sandbox logic page (launch: resident).
 *
 * Probes the local Windows Claude Cage environment via worker.js, discovers
 * guest Claude Code models & reasoning efforts, publishes harness availability
 * to Cindy (`PUT /harnesses`), and coordinates with settings.html over
 * BroadcastChannel('claude-cage-acp').
 */
(function () {
  'use strict';

  var CHANNEL_NAME = 'claude-cage-acp';
  var HARNESS_ID = 'claude-cage';
  var DETECT_TIMEOUT_MS = 25000;
  var MODELS_TIMEOUT_MS = 35000;
  var USAGE_TIMEOUT_MS = 35000;
  var MODELS_MIN_INTERVAL_MS = 60000;
  var MAX_REMEMBERED = 32;
  var MAX_MODELS = 200;
  var EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  var MODES = ['default', 'acceptEdits', 'auto', 'plan'];

  var locale = 'en';
  var lastResult = null;
  var lastPublish = null;
  var lastError = null;
  var lastCheckedAt = 0;
  var lastUsageDetail = null;
  var models = null;
  var modes = MODES.slice();
  var defaultMode = 'default';
  var claudeVersion = null;
  var modelsListedAt = 0;
  var modelsState = 'idle';
  var modelsInflight = null;
  var modelsGeneration = 0;
  var usageGeneration = 0;
  var detectInflight = null;
  var seenReqIds = [];

  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  function shortString(val, max) {
    return typeof val === 'string' && val ? val.slice(0, max) : undefined;
  }

  function pickLocale(context) {
    var raw = context && (context.uiLocale || context.locale);
    return raw === 'zh-CN' ? 'zh-CN' : 'en';
  }

  function refreshLocale() {
    return Promise.resolve()
      .then(function () { return cindy.request({ kind: 'app-context' }); })
      .then(function (res) {
        if (res && res.ok && res.context) locale = pickLocale(res.context);
      })
      .catch(function () { /* keep previous locale */ });
  }

  function sanitizeModels(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length && out.length < MAX_MODELS; i++) {
      var item = raw[i] || {};
      var id = shortString(item.id, 256);
      var name = shortString(item.name, 200);
      if (!id || !name || seen[id]) continue;
      seen[id] = true;
      var entry = { id: id, name: name };
      var description = shortString(item.description, 200);
      if (description) entry.description = description;
      var efforts = Array.isArray(item.efforts)
        ? EFFORTS.filter(function (lvl) { return item.efforts.indexOf(lvl) !== -1; })
        : [];
      if (efforts.length) {
        entry.efforts = efforts;
        if (efforts.indexOf(item.defaultEffort) !== -1) entry.defaultEffort = item.defaultEffort;
      }
      out.push(entry);
    }
    return out;
  }

  var stateLoaded = fetch('/kv')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (saved) {
      if (!saved || typeof saved !== 'object') return;
      if (Array.isArray(saved.models)) models = sanitizeModels(saved.models);
      if (typeof saved.claudeVersion === 'string') claudeVersion = saved.claudeVersion.slice(0, 64);
      if (typeof saved.modelsListedAt === 'number') modelsListedAt = saved.modelsListedAt;
    })
    .catch(function () { /* ignore */ });

  function saveState() {
    var payload = {
      models: models || [],
      modelsListedAt: modelsListedAt,
    };
    if (claudeVersion) payload.claudeVersion = claudeVersion;
    return fetch('/kv', { method: 'PUT', body: JSON.stringify(payload) }).catch(function () { /* ignore */ });
  }

  function forgetModels() {
    modelsGeneration += 1;
    usageGeneration += 1;
    models = null;
    claudeVersion = null;
    modelsListedAt = 0;
    modelsInflight = null;
    modelsState = 'idle';
    lastUsageDetail = null;
    saveState();
  }

  function remember(reqId) {
    if (typeof reqId !== 'string' || !reqId) return false;
    if (seenReqIds.indexOf(reqId) !== -1) return false;
    seenReqIds.push(reqId);
    if (seenReqIds.length > MAX_REMEMBERED) seenReqIds.shift();
    return true;
  }

  function buildHarnessEntry(result) {
    var available = Boolean(result && result.available === true);
    var entry = {
      id: HARNESS_ID,
      available: available,
    };
    var verText = '';
    if (available && claudeVersion) {
      verText = 'Cage ' + (result && result.version ? result.version + ' / ' : '') + 'Claude ' + claudeVersion;
    } else if (result && result.version) {
      verText = 'Cage ' + result.version;
    }
    var ver = shortString(verText, 64);
    if (ver) entry.version = ver;
    if (!available) {
      var reason = shortString(result && result.reason, 64);
      if (reason && /^[a-z0-9][a-z0-9-]{0,63}$/.test(reason)) entry.reason = reason;
      var msgs = (result && result.messages) || {};
      var msg = shortString(msgs[locale] || msgs.en || (result && result.message), 200);
      if (msg) entry.message = msg;
      return entry;
    }

    entry.reportsUsage = true;
    entry.accounts = { methods: [] };
    entry.modes = modes.slice();
    entry.defaultMode = defaultMode;
    if (models && models.length > 0) {
      entry.models = models;
    }
    return entry;
  }

  function publish(result) {
    return fetch('/harnesses', {
      method: 'PUT',
      body: JSON.stringify({ harnesses: [buildHarnessEntry(result)] }),
    }).then(function (response) {
      if (response.ok) return { status: 'published' };
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        return { status: 'unsupported', httpStatus: response.status };
      }
      if (response.status === 403) return { status: 'not-enabled', httpStatus: 403 };
      return { status: 'failed', httpStatus: response.status };
    }, function () {
      return { status: 'failed' };
    });
  }

  function snapshot() {
    return {
      ok: lastError === null && lastResult !== null,
      result: lastResult,
      modelsCount: models ? models.length : 0,
      modelsState: modelsState,
      claudeVersion: claudeVersion,
      publish: lastPublish,
      error: lastError,
      checkedAt: lastCheckedAt,
      usageDetail: lastUsageDetail,
    };
  }

  function announceSnapshot() {
    if (channel) channel.postMessage({ type: 'snapshot-updated', snapshot: snapshot() });
  }

  function refreshModels(force) {
    if (!lastResult || !lastResult.available) return Promise.resolve();
    if (modelsInflight) return modelsInflight;
    if (!force && models && models.length > 0 && Date.now() - modelsListedAt < MODELS_MIN_INTERVAL_MS) {
      modelsState = 'ready';
      return Promise.resolve();
    }
    var generation = modelsGeneration;
    modelsState = 'probing';
    announceSnapshot();

    modelsInflight = Promise.resolve()
      .then(function () {
        return cindy.node.request({
          method: 'listModels',
          params: { force: Boolean(force) },
          timeoutMs: MODELS_TIMEOUT_MS,
        });
      })
      .then(function (response) {
        if (generation !== modelsGeneration) return;
        if (!response || response.ok !== true || !response.result || response.result.supported !== true) {
          modelsState = 'failed';
          announceSnapshot();
          return;
        }
        var nextModels = sanitizeModels(response.result.models);
        if (nextModels.length > 0) models = nextModels;
        if (typeof response.result.claudeVersion === 'string') {
          claudeVersion = response.result.claudeVersion.slice(0, 64);
        }
        modelsListedAt = Date.now();
        modelsState = 'ready';
        saveState();
        if (lastResult && lastResult.available) {
          return publish(lastResult).then(function (pub) {
            lastPublish = pub;
            announceSnapshot();
          });
        }
        announceSnapshot();
      })
      .catch(function () {
        if (generation !== modelsGeneration) return;
        modelsState = 'failed';
        announceSnapshot();
      })
      .then(function () {
        if (generation === modelsGeneration) modelsInflight = null;
      });

    return modelsInflight;
  }

  function detect(options) {
    var forceModels = Boolean(options && options.refreshModels);
    if (detectInflight) return detectInflight;

    detectInflight = stateLoaded
      .then(function () {
        return cindy.node.request({
          method: 'detect',
          params: { locale: locale },
          timeoutMs: DETECT_TIMEOUT_MS,
        });
      })
      .catch(function (err) {
        return { ok: false, message: String((err && err.message) || err) };
      })
      .then(function (response) {
        lastCheckedAt = Date.now();
        if (!response || response.ok !== true || !response.result || typeof response.result !== 'object') {
          lastError = shortString(response && (response.message || response.errorCode), 300) || 'detect failed';
          return snapshot();
        }
        lastError = null;
        var prevPath = lastResult && lastResult.path;
        var prevAcc = lastResult && lastResult.activeAccount && lastResult.activeAccount.rawId;
        lastResult = response.result;
        var nextAcc = lastResult && lastResult.activeAccount && lastResult.activeAccount.rawId;
        if ((prevPath && prevPath !== lastResult.path) || (prevAcc && prevAcc !== nextAcc)) {
          forgetModels();
          lastUsageDetail = null;
        }
        return publish(lastResult).then(function (pub) {
          lastPublish = pub;
          if (lastResult.available) {
            refreshModels(forceModels);
          } else {
            modelsState = 'idle';
          }
          return snapshot();
        });
      })
      .then(function (snap) {
        detectInflight = null;
        return snap;
      }, function (err) {
        detectInflight = null;
        lastError = String((err && err.message) || err);
        return snapshot();
      });

    return detectInflight;
  }

  function detectFresh(options) {
    return (detectInflight || Promise.resolve()).then(function () {
      return detect(options);
    });
  }

  function runSetCagePath(targetPath) {
    return Promise.resolve()
      .then(function () {
        return cindy.node.request({
          method: 'setCagePath',
          params: { path: typeof targetPath === 'string' ? targetPath : '', locale: locale },
          timeoutMs: DETECT_TIMEOUT_MS,
        });
      })
      .catch(function (err) {
        return { ok: false, message: String((err && err.message) || err) };
      })
      .then(function (response) {
        if (!response || response.ok !== true || !response.result) {
          return { ok: false, error: 'worker-failed', detail: shortString(response && response.message, 240) };
        }
        return response.result;
      });
  }

  function runSetBoundAccount(accountId) {
    return Promise.resolve()
      .then(function () {
        return cindy.node.request({
          method: 'setBoundAccount',
          params: { accountId: typeof accountId === 'string' ? accountId : '', locale: locale },
          timeoutMs: DETECT_TIMEOUT_MS,
        });
      })
      .catch(function (err) {
        return { ok: false, message: String((err && err.message) || err) };
      })
      .then(function (response) {
        if (!response || response.ok !== true || !response.result) {
          return { ok: false, error: 'worker-failed', detail: shortString(response && response.message, 240) };
        }
        return response.result;
      });
  }

  function runUsageDetail(force) {
    var generation = usageGeneration;
    return Promise.resolve()
      .then(function () {
        return cindy.node.request({
          method: force ? 'refreshQuota' : 'usageDetail',
          params: { force: Boolean(force) },
          timeoutMs: USAGE_TIMEOUT_MS,
        });
      })
      .catch(function (err) {
        return { ok: false, message: String((err && err.message) || err) };
      })
      .then(function (response) {
        if (generation !== usageGeneration) {
          return lastUsageDetail || { ok: false, usage: null, error: 'account-changed' };
        }
        if (!response || response.ok !== true || !response.result) {
          var fail = { ok: false, usage: null, error: 'worker-failed', message: shortString(response && response.message, 240) };
          lastUsageDetail = fail;
          return fail;
        }
        lastUsageDetail = response.result;
        return response.result;
      });
  }

  if (channel) {
    channel.onmessage = function (event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object' || typeof data.reqId !== 'string') return;

      if (data.type === 'detect-request') {
        channel.postMessage({ type: 'detect-ack', reqId: data.reqId });
        if (!remember(data.reqId)) return;
        detectFresh({ refreshModels: data.refreshModels === true }).then(function (snap) {
          channel.postMessage({ type: 'detect-result', reqId: data.reqId, snapshot: snap });
        });
        return;
      }

      if (data.type === 'path-request') {
        channel.postMessage({ type: 'path-ack', reqId: data.reqId });
        if (!remember(data.reqId)) return;
        runSetCagePath(data.path).then(function (res) {
          if (res && res.ok) {
            forgetModels();
            lastUsageDetail = null;
            return detectFresh({ refreshModels: true }).then(function (snap) {
              channel.postMessage({ type: 'path-result', reqId: data.reqId, result: res, snapshot: snap });
            });
          }
          channel.postMessage({ type: 'path-result', reqId: data.reqId, result: res });
        });
        return;
      }

      if (data.type === 'account-request') {
        channel.postMessage({ type: 'account-ack', reqId: data.reqId });
        if (!remember(data.reqId)) return;
        runSetBoundAccount(data.accountId).then(function (res) {
          if (res && res.ok) {
            forgetModels();
            lastUsageDetail = null;
            return detectFresh({ refreshModels: true }).then(function (snap) {
              channel.postMessage({ type: 'account-result', reqId: data.reqId, result: res, snapshot: snap });
            });
          }
          channel.postMessage({ type: 'account-result', reqId: data.reqId, result: res });
        });
        return;
      }

      if (data.type === 'usage-request') {
        channel.postMessage({ type: 'usage-ack', reqId: data.reqId });
        if (!remember(data.reqId)) return;
        runUsageDetail(data.force === true).then(function (usageDetail) {
          channel.postMessage({
            type: 'usage-result',
            reqId: data.reqId,
            usageDetail: usageDetail,
            snapshot: snapshot(),
          });
        });
      }
    };
  }

  cindy.onHostMessage(function (message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'harnesses-refresh-requested') {
      detectFresh({ refreshModels: true }).then(announceSnapshot);
      return;
    }
    if (message.type === 'host-context-changed' && message.context) {
      var nextLocale = pickLocale(message.context);
      if (channel) channel.postMessage({ type: 'locale-changed' });
      if (nextLocale === locale) return;
      locale = nextLocale;
      if (lastResult && !lastResult.available) {
        publish(lastResult).then(function (pub) {
          lastPublish = pub;
          announceSnapshot();
        });
      }
    }
  });

  refreshLocale().then(function () { return detect(); });
})();
