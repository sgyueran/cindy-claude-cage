/*
 * Claude · Cage — Settings page controller (bilingual zh-CN / en, theme-adaptive).
 * Communicates with main.js over BroadcastChannel('claude-cage-acp') and reads
 * host language from GET /app-context. Opens Cindy's Model Providers page via
 * POST /harnesses/open-settings after probing GET /harnesses/open-settings.
 */
(function () {
  'use strict';

  var CHANNEL_NAME = 'claude-cage-acp';
  var HARNESS_ID = 'claude-cage';
  var OPEN_PROVIDERS_PATH = '/harnesses/open-settings';
  var RESEND_INTERVAL_MS = 450;
  var MAX_SENDS = 20;
  var RESULT_TIMEOUT_MS = 65000;

  var STRINGS = {
    'zh-CN': {
      checking: '检测中…',
      ready: '就绪',
      offline: 'VM 离线',
      unsafe: '门禁未开',
      route: '路由未锁',
      locked: '账号锁定',
      noAccount: '无可用账号',
      unavailable: '服务未连接',
      unsupported: '不支持的系统',
      notInstalled: '未安装',
      notRunnable: '无法运行',
      customPathUnavailable: '路径不可用',
      checkFailed: '检测失败',
      detectFailed: function (text) { return '无法完成检测' + (text ? '：' + text : '。'); },
      recheckAria: '重新检测 Claude Cage 状态',
      secCli: 'Claude Cage 可执行程序',
      sourceAuto: '自动探测',
      sourceCustom: '手动覆盖',
      version: '版本',
      path: '路径',
      customPath: '自定义路径',
      customPathPlaceholder: '留空以自动探测 cage.exe',
      save: '保存',
      saving: '保存中…',
      resetAuto: '恢复自动',
      pathSaved: '已保存自定义 cage.exe 路径。',
      pathCleared: '已恢复自动探测。',
      pathErrors: {
        'not-absolute': '请输入有效的 Windows 绝对路径。',
        'unsafe-path': '路径包含不安全字符，请检查后重试。',
        'not-cage': '路径必须指向 .exe 可执行文件（如 cage.exe）。',
        'not-found': '找不到该文件，请核对路径。',
        'not-runnable': '文件存在，但运行 cage version 失败。',
        'worker-failed': '后台工作进程未响应，请稍后重试。',
        failed: '保存路径失败，请稍后重试。',
      },
      secSafety: '虚拟机与安全门禁',
      gatePassed: function (p, total) { return '门禁开放 · ' + p + '/' + total; },
      gateClosed: function (p, total) { return '门禁未开 · ' + p + '/' + total; },
      vmLabel: 'Debian VM',
      vmReady: '运行中 · 已就绪',
      vmOffline: '离线或未就绪',
      vmLocked: '已锁定',
      gateLabel: '安全门禁',
      gateOpenText: 'open（策略已校验）',
      gateClosedText: '未开放或存在关键检查失败',
      routeLabel: '代理路由锁',
      routeLockedText: function (node) { return '已锁定（UDP / IPv6 已阻断）' + (node ? ' · ' + node : ''); },
      routeUnlockedText: '未就绪或未阻断 UDP / IPv6',
      exitIpLabel: '出口 IP（脱敏）',
      checksSummary: function (p, total) { return '查看 11 项关键安全检查明细（通过 ' + p + '/' + total + '）'; },
      secProjects: '已共享目录',
      projectsEmpty: '当前未在 Claude Cage 中共享任何项目目录。',
      projectsPolicy: '未共享目录会在启动前严格拦截，绝不回退到客机临时目录或本机 Windows Claude。',
      secAccounts: 'Claude 账号绑定',
      accountDefaultOption: '跟随 Cage 默认账号',
      accountApply: '应用绑定',
      accountApplying: '应用中…',
      accountSaved: '已更新绑定账号。',
      accountCleared: '已恢复跟随 Cage 默认账号。',
      accountError: '无法更新绑定账号，请确认该账号状态为就绪。',
      accountNoItems: '未在 Claude Cage 中发现受管 Claude 账号，请先在 Cage 内登录。',
      accountActiveTag: '当前使用',
      accountDefaultTag: '默认',
      accountReadyTag: '就绪',
      accountStaleOption: function (id) { return '原绑定账号不可用（' + id + '）'; },
      accountReasons: {
        'signed-out': '未登录',
        disabled: '已停用',
        'code-unlinked': '未关联 Code',
        'dedicated-network': '专用网络账号',
        unmanaged: '非受管账号',
        'invalid-metadata': '信息不完整',
        unknown: '未知状态',
      },
      checkLabels: {
        egress_policy: '环境外出站约束',
        proxy_transport: '终端检测通道',
        dns_transport: 'DNS 与解析约束',
        guest_settings: '系统时区与语言',
        browser_settings: '浏览器时区与语言',
        filesystem_boundary: '共享文件与宿主私有目录',
        management_boundary: '宿主管理接口',
        fail_closed: '代理故障关闭',
        udp_policy: 'UDP 出站约束',
        ipv6_policy: 'IPv6 出站约束',
        exit_consistency: '出口符合已保存规则',
      },
      secQuota: '订阅额度',
      quotaRefresh: '刷新额度',
      quotaRefreshing: '刷新中…',
      quotaRemaining: function (pct) { return '剩余 ' + pct + '%'; },
      quotaResets: function (str) { return '重置时间：' + str; },
      quotaEmpty: '暂未读取到订阅额度（请确认 VM 运行且账号已登录）。',
      quotaMeta: function (src, ts) {
        var map = { 'guest-probe': '客机实时探针', 'cage-registry': 'Cage 本地记录', cache: '节流缓存' };
        return '来源：' + (map[src] || src) + ' · 更新于 ' + ts;
      },
      secProviders: '模型供应商管理',
      providersGuide: '在 Cindy 的「设置 → 模型供应商 → Claude · Cage」中可查看模型列表、启用状态与任务额度。',
      providersOpen: '前往模型供应商管理',
      providersOpenFailed: '未能自动跳转，请按上方路径在 Cindy 设置中手动打开。',
      backgroundOff: '插件后台未运行，请确认 Claude · Cage 插件已启用后再重试。',
      timeout: '检测超时，请点击右上角按钮重试。',
      publishUnsupported: '当前 Cindy 版本暂不支持插件执行引擎（需 0.1.204 或更高版本）。',
      publishNotEnabled: '请在插件详情中确认授权后再重新检测。',
      publishFailed: function (code) { return '未能同步引擎状态给 Cindy' + (code ? '（HTTP ' + code + '）' : '') + '。'; },
      foot: 'Claude · Cage 遵循默认拒绝（fail-closed）策略：门禁关闭、代理断锁或租约超时时立即终止客机进程，绝不回退本机 Claude。',
      windowLabels: {
        '5h Session': '5 小时会话窗口',
        '7d Weekly': '7 天周窗口',
        '7d Opus': '7 天 Opus 窗口',
        '7d Sonnet': '7 天 Sonnet 窗口',
      },
    },
    en: {
      checking: 'Checking…',
      ready: 'Ready',
      offline: 'VM offline',
      unsafe: 'Gate closed',
      route: 'Route unlocked',
      locked: 'Account locked',
      noAccount: 'No account',
      unavailable: 'Service unavailable',
      unsupported: 'Unsupported OS',
      notInstalled: 'Not installed',
      notRunnable: 'Cannot run',
      customPathUnavailable: 'Path unavailable',
      checkFailed: 'Check failed',
      detectFailed: function (text) { return 'Detection failed' + (text ? ': ' + text : '.'); },
      recheckAria: 'Recheck Claude Cage status',
      secCli: 'Claude Cage Executable',
      sourceAuto: 'Auto-detected',
      sourceCustom: 'Custom override',
      version: 'Version',
      path: 'Location',
      customPath: 'Custom path',
      customPathPlaceholder: 'Leave blank to auto-detect cage.exe',
      save: 'Save',
      saving: 'Saving…',
      resetAuto: 'Auto-detect',
      pathSaved: 'Saved custom cage.exe path.',
      pathCleared: 'Switched back to auto-detect.',
      pathErrors: {
        'not-absolute': 'Enter a valid absolute Windows path.',
        'unsafe-path': 'Path contains unsupported characters.',
        'not-cage': 'Path must point to an .exe executable such as cage.exe.',
        'not-found': 'File not found. Check the path and try again.',
        'not-runnable': 'File exists, but running `cage version` failed.',
        'worker-failed': 'Worker did not respond. Please try again.',
        failed: 'Could not save path. Please try again.',
      },
      secSafety: 'VM & Safety Gate',
      gatePassed: function (p, total) { return 'Gate open · ' + p + '/' + total; },
      gateClosed: function (p, total) { return 'Gate closed · ' + p + '/' + total; },
      vmLabel: 'Debian VM',
      vmReady: 'Running & ready',
      vmOffline: 'Offline or not ready',
      vmLocked: 'Account locked',
      gateLabel: 'Safety gate',
      gateOpenText: 'open (policy verified)',
      gateClosedText: 'Closed or critical checks failed',
      routeLabel: 'Proxy route',
      routeLockedText: function (node) { return 'Locked (UDP & IPv6 blocked)' + (node ? ' · ' + node : ''); },
      routeUnlockedText: 'Not ready or UDP/IPv6 unblocked',
      exitIpLabel: 'Exit IP (masked)',
      checksSummary: function (p, total) { return 'Inspect 11 critical safety checks (' + p + '/' + total + ' passed)'; },
      secProjects: 'Shared Folders',
      projectsEmpty: 'No folders are shared with Claude Cage yet.',
      projectsPolicy: 'Unshared folders are strictly blocked before launch and never fall back to guest scratch or host Windows Claude.',
      secAccounts: 'Claude Account Binding',
      accountDefaultOption: 'Follow Cage default account',
      accountApply: 'Apply',
      accountApplying: 'Applying…',
      accountSaved: 'Updated bound Claude account.',
      accountCleared: 'Switched back to Cage default account.',
      accountError: 'Could not bind that account. Make sure it is ready in Claude Cage.',
      accountNoItems: 'No managed Claude accounts found in Claude Cage. Sign in inside Cage first.',
      accountActiveTag: 'Active',
      accountDefaultTag: 'Default',
      accountReadyTag: 'Ready',
      accountStaleOption: function (id) { return 'Previously bound account unavailable (' + id + ')'; },
      accountReasons: {
        'signed-out': 'Signed out',
        disabled: 'Disabled',
        'code-unlinked': 'Code unlinked',
        'dedicated-network': 'Dedicated network',
        unmanaged: 'Unmanaged',
        'invalid-metadata': 'Invalid metadata',
        unknown: 'Unknown',
      },
      checkLabels: {
        egress_policy: 'Egress policy',
        proxy_transport: 'Proxy transport',
        dns_transport: 'DNS transport',
        guest_settings: 'Guest locale & timezone',
        browser_settings: 'Browser locale & timezone',
        filesystem_boundary: 'Filesystem boundary',
        management_boundary: 'Management boundary',
        fail_closed: 'Proxy fail-closed',
        udp_policy: 'UDP outbound block',
        ipv6_policy: 'IPv6 outbound block',
        exit_consistency: 'Exit rule consistency',
      },
      secQuota: 'Subscription Quota',
      quotaRefresh: 'Refresh quota',
      quotaRefreshing: 'Refreshing…',
      quotaRemaining: function (pct) { return pct + '% remaining'; },
      quotaResets: function (str) { return 'Resets: ' + str; },
      quotaEmpty: 'No quota snapshot available yet (ensure the Cage VM is running and signed in).',
      quotaMeta: function (src, ts) {
        var map = { 'guest-probe': 'Live guest probe', 'cage-registry': 'Cage local snapshot', cache: 'Throttled cache' };
        return 'Source: ' + (map[src] || src) + ' · Updated ' + ts;
      },
      secProviders: 'Model Providers',
      providersGuide: 'Manage models, engine availability, and quota inside Cindy under Settings → Model Providers → Claude · Cage.',
      providersOpen: 'Manage in Model Providers',
      providersOpenFailed: 'Could not open directly. Follow the path above in Cindy Settings.',
      backgroundOff: 'Plugin background is not running. Make sure Claude · Cage is enabled, then retry.',
      timeout: 'Detection timed out. Click the refresh button to try again.',
      publishUnsupported: 'This version of Cindy does not support plugin engines yet (requires 0.1.204+).',
      publishNotEnabled: 'Confirm plugin permissions in plugin details, then recheck.',
      publishFailed: function (code) { return 'Failed to publish engine status to Cindy' + (code ? ' (HTTP ' + code + ')' : '') + '.'; },
      foot: 'Claude · Cage enforces fail-closed isolation: gate closures, proxy unlocks, or lease expiry immediately terminate the guest session and never fall back to host Claude.',
      windowLabels: {
        '5h Session': '5h Session Window',
        '7d Weekly': '7d Weekly Window',
        '7d Opus': '7d Opus Window',
        '7d Sonnet': '7d Sonnet Window',
      },
    },
  };

  var locale = 'en';
  var t = STRINGS.en;
  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  var snapshot = null;
  var usageDetail = null;
  var detectError = null;
  var pendingDetect = null;
  var pendingPath = null;
  var pendingAccount = null;
  var pendingUsage = null;
  var pathDirty = false;
  var accountDirty = false;
  var pathNote = null;
  var accountNote = null;
  var canOpenProviders = false;
  var openProvidersFailed = false;

  function $(id) { return document.getElementById(id); }
  function show(id, visible) { $(id).hidden = !visible; }

  function formatDateTime(ms) {
    if (!ms || typeof ms !== 'number') return '—';
    try {
      return new Date(ms).toLocaleString(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return new Date(ms).toISOString();
    }
  }

  function loadLocale() {
    return fetch('/app-context')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (body) {
        var ctx = body && body.context;
        var raw = ctx && (ctx.uiLocale || ctx.locale);
        locale = raw === 'zh-CN' ? 'zh-CN' : 'en';
      })
      .catch(function () { /* keep current */ })
      .then(function () {
        t = STRINGS[locale] || STRINGS.en;
        document.documentElement.lang = locale;
        render();
      });
  }

  function wake() {
    return fetch('/wake')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (body) { return body && typeof body.state === 'string' ? body.state : null; })
      .catch(function () { return null; });
  }

  function sendChannelRpc(type, extra, onAck, onFail, timeoutMs) {
    var reqId = type + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    var state = { reqId: reqId, acked: false, sends: 0, resend: null, deadline: null };
    if (!channel) {
      onFail('backgroundOff');
      return null;
    }
    state.deadline = setTimeout(function () {
      state.done = true;
      clearInterval(state.resend);
      onFail('timeout');
    }, timeoutMs || RESULT_TIMEOUT_MS);

    var send = function () {
      if (state.done || state.acked) return;
      if (state.sends >= MAX_SENDS) {
        state.done = true;
        clearInterval(state.resend);
        clearTimeout(state.deadline);
        onFail('backgroundOff');
        return;
      }
      state.sends += 1;
      channel.postMessage(Object.assign({ type: type, reqId: reqId }, extra || {}));
    };

    wake().then(function (st) {
      if (state.done) return;
      if (st === 'off' || st === 'fused') {
        clearTimeout(state.deadline);
        onFail('backgroundOff');
        return;
      }
      send();
      state.resend = setInterval(send, RESEND_INTERVAL_MS);
    });
    return state;
  }

  function clearRpc(state) {
    if (!state) return;
    state.done = true;
    clearInterval(state.resend);
    clearTimeout(state.deadline);
  }

  function requestDetect(refreshModels) {
    if (pendingDetect) return;
    pendingDetect = sendChannelRpc(
      'detect-request',
      { refreshModels: Boolean(refreshModels) },
      null,
      function (errKey) {
        pendingDetect = null;
        detectError = errKey;
        render();
      }
    );
    render();
  }

  function requestSetPath(value) {
    if (pendingPath) return;
    pathNote = null;
    pendingPath = sendChannelRpc(
      'path-request',
      { path: value },
      null,
      function (errKey) {
        pendingPath = null;
        pathNote = { tone: 'error', key: errKey || 'failed' };
        render();
      }
    );
    render();
  }

  function requestSetAccount(accountId) {
    if (pendingAccount) return;
    accountNote = null;
    pendingAccount = sendChannelRpc(
      'account-request',
      { accountId: accountId },
      null,
      function (errKey) {
        pendingAccount = null;
        accountNote = { tone: 'error', key: errKey || 'accountError' };
        render();
      }
    );
    render();
  }

  function requestUsage(force) {
    if (pendingUsage) return;
    pendingUsage = sendChannelRpc(
      'usage-request',
      { force: Boolean(force) },
      null,
      function () {
        pendingUsage = null;
        render();
      }
    );
    render();
  }

  function statusFor(res) {
    if (!res) {
      if (pendingDetect) return { label: t.checking, tone: 'neutral' };
      return { label: t.checkFailed, tone: 'error' };
    }
    if (res.available) return { label: t.ready, tone: 'success' };
    var r = res.reason;
    if (r === 'offline') return { label: t.offline, tone: 'warning' };
    if (r === 'unsafe') return { label: t.unsafe, tone: 'error' };
    if (r === 'route') return { label: t.route, tone: 'error' };
    if (r === 'locked') return { label: t.locked, tone: 'error' };
    if (r === 'no-account' || r === 'dedicated' || r === 'identity') return { label: t.noAccount, tone: 'warning' };
    if (r === 'unavailable') return { label: t.unavailable, tone: 'error' };
    if (r === 'unsupported') return { label: t.unsupported, tone: 'error' };
    if (r === 'custom-path-unavailable') return { label: t.customPathUnavailable, tone: 'error' };
    if (r === 'not-runnable') return { label: t.notRunnable, tone: 'error' };
    return { label: t.notInstalled, tone: 'neutral' };
  }

  function resolvePathNoteText(note) {
    if (!note) return '';
    if (note.key === 'saved') return t.pathSaved;
    if (note.key === 'cleared') return t.pathCleared;
    var base = (t.pathErrors && t.pathErrors[note.key]) || t[note.key] || t.pathErrors.failed;
    return note.detail ? base + ' (' + note.detail + ')' : base;
  }

  function resolveAccountNoteText(note) {
    if (!note) return '';
    if (note.key === 'saved') return t.accountSaved;
    if (note.key === 'cleared') return t.accountCleared;
    return t[note.key] || t.accountError;
  }

  function resolveDetectErrorText(errVal) {
    if (!errVal) return '';
    if (errVal === 'backgroundOff' || errVal === 'timeout') return t[errVal];
    if (errVal === 'checkFailed' || errVal === 'detect failed') return t.detectFailed('');
    return t.detectFailed(errVal);
  }

  function render() {
    var res = snapshot && snapshot.result;
    var badgeInfo = statusFor(res);
    var badge = $('badge');
    badge.textContent = badgeInfo.label;
    badge.setAttribute('data-tone', badgeInfo.tone);

    var recheckBtn = $('recheck');
    recheckBtn.disabled = Boolean(pendingDetect);
    recheckBtn.setAttribute('aria-label', t.recheckAria);

    // Global error / publish note
    var globalMsg = '';
    var globalTone = 'neutral';
    if (detectError) {
      globalMsg = resolveDetectErrorText(detectError);
      globalTone = 'error';
    } else if (res && !res.available && res.message) {
      var msgs = res.messages || {};
      globalMsg = msgs[locale] || msgs.en || res.message;
      globalTone = badgeInfo.tone === 'warning' ? 'warning' : 'error';
    } else if (snapshot && snapshot.publish && snapshot.publish.status !== 'published') {
      var pub = snapshot.publish;
      globalMsg = pub.status === 'unsupported'
        ? t.publishUnsupported
        : pub.status === 'not-enabled'
          ? t.publishNotEnabled
          : t.publishFailed(pub.httpStatus);
      globalTone = 'warning';
    }
    $('global-note').textContent = globalMsg;
    $('global-note').setAttribute('data-tone', globalTone);
    show('global-note', Boolean(globalMsg));

    var detailText = res && !res.available && res.detail ? res.detail : '';
    $('global-detail').textContent = detailText;
    show('global-detail', Boolean(detailText));

    // CLI section
    $('sec-cli-title').textContent = t.secCli;
    var sourcePill = $('cli-source-pill');
    if (res && res.path) {
      sourcePill.textContent = res.customPathConfigured ? t.sourceCustom : t.sourceAuto;
      show('cli-source-pill', true);
    } else {
      show('cli-source-pill', false);
    }
    $('label-version').textContent = t.version;
    var verParts = [];
    if (res && res.version) verParts.push('Cage ' + res.version);
    if (res && res.available && snapshot && snapshot.claudeVersion) verParts.push('Claude ' + snapshot.claudeVersion);
    $('version').textContent = verParts.length ? verParts.join(' · ') : '—';

    $('label-path').textContent = t.path;
    $('path').textContent = (res && res.path) || '—';

    $('label-custom-path').textContent = t.customPath;
    var pathInput = $('custom-path-input');
    pathInput.placeholder = t.customPathPlaceholder;
    var activeCustom = (res && res.customPath) || '';
    if (!pathDirty && !pendingPath) pathInput.value = activeCustom;
    pathInput.disabled = Boolean(pendingPath);

    var saveBtn = $('custom-path-save');
    saveBtn.textContent = pendingPath ? t.saving : t.save;
    saveBtn.disabled = Boolean(pendingPath) || (pathInput.value.trim() === activeCustom && !(res && res.customPathConfigured && !activeCustom));

    var resetBtn = $('custom-path-reset');
    resetBtn.textContent = t.resetAuto;
    resetBtn.disabled = Boolean(pendingPath);
    show('custom-path-reset', Boolean(res && res.customPathConfigured));

    var pNoteEl = $('custom-path-note');
    var pNoteText = resolvePathNoteText(pathNote);
    pNoteEl.textContent = pNoteText;
    pNoteEl.setAttribute('data-tone', pathNote ? pathNote.tone : 'neutral');
    show('custom-path-note', Boolean(pNoteText));

    // VM & Safety section
    $('sec-safety-title').textContent = t.secSafety;
    var safety = res && res.safety;
    var vm = res && res.vm;
    var safetyPill = $('safety-pill');
    if (safety) {
      safetyPill.textContent = safety.gateOpen
        ? t.gatePassed(safety.passedCount, safety.totalCount)
        : t.gateClosed(safety.passedCount, safety.totalCount);
      safetyPill.setAttribute('data-tone', safety.gateOpen && safety.routeLocked ? 'success' : 'error');
    } else {
      safetyPill.textContent = '—';
      safetyPill.setAttribute('data-tone', 'neutral');
    }

    $('label-vm').textContent = t.vmLabel;
    $('vm-status').textContent = !vm
      ? '—'
      : vm.accountLocked
        ? t.vmLocked
        : (vm.running && vm.ready ? t.vmReady : t.vmOffline);

    $('label-gate').textContent = t.gateLabel;
    $('gate-status').textContent = !safety
      ? '—'
      : (safety.gateOpen ? t.gateOpenText : t.gateClosedText);

    $('label-route').textContent = t.routeLabel;
    $('route-status').textContent = !safety
      ? '—'
      : (safety.routeLocked ? t.routeLockedText(safety.nodeName) : t.routeUnlockedText);

    $('label-exit-ip').textContent = t.exitIpLabel;
    $('exit-ip').textContent = (safety && safety.exitIpMasked) || '—';

    var checksDetails = $('checks-details');
    var checksList = $('checks-list');
    if (safety && Array.isArray(safety.checks) && safety.checks.length > 0) {
      $('checks-summary').textContent = t.checksSummary(safety.passedCount, safety.totalCount);
      checksList.innerHTML = '';
      safety.checks.forEach(function (chk) {
        var li = document.createElement('li');
        li.className = 'check-item';
        var dot = document.createElement('span');
        dot.className = 'check-dot';
        dot.setAttribute('data-passed', chk.passed ? 'true' : 'false');
        var label = document.createElement('span');
        var mappedLabel = t.checkLabels && t.checkLabels[chk.id];
        label.textContent = mappedLabel || (locale === 'zh-CN' ? (chk.title || chk.id) : chk.id);
        li.appendChild(dot);
        li.appendChild(label);
        checksList.appendChild(li);
      });
      show('checks-details', true);
    } else {
      show('checks-details', false);
    }

    // Shared folders
    $('sec-projects-title').textContent = t.secProjects;
    var projects = (res && Array.isArray(res.projects)) ? res.projects : [];
    $('projects-count').textContent = String(projects.length);
    var pList = $('projects-list');
    pList.innerHTML = '';
    projects.forEach(function (proj) {
      var li = document.createElement('li');
      li.className = 'list-item';
      var hostSpan = document.createElement('span');
      hostSpan.className = 'mono';
      hostSpan.textContent = proj.host;
      var guestSpan = document.createElement('span');
      guestSpan.className = 'mono muted';
      guestSpan.textContent = '→ ' + proj.guest;
      li.appendChild(hostSpan);
      li.appendChild(guestSpan);
      pList.appendChild(li);
    });
    $('projects-empty').textContent = t.projectsEmpty;
    show('projects-empty', projects.length === 0);
    $('projects-policy').textContent = t.projectsPolicy;

    // Accounts
    $('sec-accounts-title').textContent = t.secAccounts;
    var accounts = (res && Array.isArray(res.accounts)) ? res.accounts : [];
    $('accounts-count').textContent = String(accounts.length);
    var select = $('account-select');
    var currentBound = (res && res.boundAccountId) || '';
    var prevSelection = select.value;
    select.innerHTML = '';
    var defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = t.accountDefaultOption;
    select.appendChild(defOpt);
    var eligibleIds = [];
    accounts.forEach(function (acc) {
      if (!acc.eligible) return;
      eligibleIds.push(acc.rawId);
      var opt = document.createElement('option');
      opt.value = acc.rawId;
      opt.textContent = '#' + acc.displayNumber + ' · ' + (acc.label || acc.email) + (acc.email ? ' (' + acc.email + ')' : '');
      select.appendChild(opt);
    });
    if (currentBound && eligibleIds.indexOf(currentBound) === -1) {
      var staleOpt = document.createElement('option');
      staleOpt.value = currentBound;
      staleOpt.disabled = true;
      staleOpt.textContent = t.accountStaleOption(currentBound);
      select.appendChild(staleOpt);
    }
    var desired = (pendingAccount || accountDirty) ? prevSelection : currentBound;
    if (desired && Array.prototype.some.call(select.options, function (o) { return o.value === desired; })) {
      select.value = desired;
    } else {
      select.value = '';
    }
    select.disabled = Boolean(pendingAccount) || (eligibleIds.length === 0 && !currentBound);

    var accSave = $('account-save');
    accSave.textContent = pendingAccount ? t.accountApplying : t.accountApply;
    accSave.disabled = Boolean(pendingAccount) || select.disabled || (select.value === currentBound && !(currentBound && eligibleIds.indexOf(currentBound) === -1));

    var accNoteEl = $('account-note');
    var accNoteText = resolveAccountNoteText(accountNote);
    accNoteEl.textContent = accNoteText;
    accNoteEl.setAttribute('data-tone', accountNote ? accountNote.tone : 'neutral');
    show('account-note', Boolean(accNoteText));

    var accList = $('accounts-list');
    accList.innerHTML = '';
    if (accounts.length === 0) {
      var emptyLi = document.createElement('li');
      emptyLi.className = 'note';
      emptyLi.textContent = t.accountNoItems;
      accList.appendChild(emptyLi);
    } else {
      var activeId = res && res.activeAccount && res.activeAccount.rawId;
      accounts.forEach(function (acc) {
        var li = document.createElement('li');
        li.className = 'list-item';
        var left = document.createElement('span');
        left.textContent = '#' + acc.displayNumber + ' ' + (acc.label || acc.email || acc.rawId) + (acc.email ? ' · ' + acc.email : '');
        var right = document.createElement('span');
        right.className = 'muted';
        var tags = [];
        if (acc.plan) tags.push(acc.plan);
        if (acc.rawId === activeId) tags.push(t.accountActiveTag);
        if (acc.isDefault) tags.push(t.accountDefaultTag);
        var reasonKey = acc.ineligibleReason || acc.status;
        var localizedReason = (t.accountReasons && t.accountReasons[reasonKey]) || reasonKey;
        tags.push(acc.eligible ? t.accountReadyTag : localizedReason);
        right.textContent = tags.join(' · ');
        li.appendChild(left);
        li.appendChild(right);
        accList.appendChild(li);
      });
    }

    // Quota section
    $('sec-quota-title').textContent = t.secQuota;
    var qBtn = $('quota-refresh');
    qBtn.textContent = pendingUsage ? t.quotaRefreshing : t.quotaRefresh;
    qBtn.disabled = Boolean(pendingUsage) || !res || !res.available;

    var barsEl = $('quota-bars');
    barsEl.innerHTML = '';
    var currentUsage = (usageDetail && usageDetail.usage) || (snapshot && snapshot.usageDetail && snapshot.usageDetail.usage);
    var windows = currentUsage && Array.isArray(currentUsage.windows) ? currentUsage.windows : [];
    windows.forEach(function (win) {
      var row = document.createElement('div');
      row.className = 'quota-row';
      var head = document.createElement('div');
      head.className = 'quota-head';
      var nameSpan = document.createElement('span');
      nameSpan.textContent = (t.windowLabels && t.windowLabels[win.label]) || win.label;
      var pctSpan = document.createElement('span');
      pctSpan.className = 'muted';
      pctSpan.textContent = t.quotaRemaining(win.remainingPercent);
      head.appendChild(nameSpan);
      head.appendChild(pctSpan);

      var bar = document.createElement('div');
      bar.className = 'quota-bar';
      var fill = document.createElement('div');
      fill.className = 'quota-fill';
      fill.style.width = Math.max(0, Math.min(100, win.remainingPercent)) + '%';
      if (win.remainingPercent <= 15) fill.setAttribute('data-tone', 'error');
      else if (win.remainingPercent <= 35) fill.setAttribute('data-tone', 'warning');
      bar.appendChild(fill);

      row.appendChild(head);
      row.appendChild(bar);
      if (win.resetsAt) {
        var sub = document.createElement('div');
        sub.className = 'quota-sub';
        sub.textContent = t.quotaResets(formatDateTime(win.resetsAt));
        row.appendChild(sub);
      }
      barsEl.appendChild(row);
    });

    var qNote = $('quota-note');
    if (windows.length > 0) {
      var detailObj = usageDetail || (snapshot && snapshot.usageDetail);
      var updated = (currentUsage && currentUsage.updatedAt) || (detailObj && detailObj.fetchedAt);
      qNote.textContent = t.quotaMeta((detailObj && detailObj.source) || 'cache', formatDateTime(updated));
      show('quota-note', true);
    } else {
      qNote.textContent = t.quotaEmpty;
      show('quota-note', true);
    }

    // Model Providers section
    $('sec-providers-title').textContent = t.secProviders;
    $('providers-guide').textContent = t.providersGuide;
    $('providers-open').textContent = t.providersOpen;
    show('providers-open', canOpenProviders);
    $('providers-open-note').textContent = t.providersOpenFailed;
    show('providers-open-note', openProvidersFailed);

    $('foot').textContent = t.foot;
  }

  function probeOpenProviders() {
    return fetch(OPEN_PROVIDERS_PATH)
      .then(function (r) { canOpenProviders = Boolean(r) && r.status === 405; })
      .catch(function () { canOpenProviders = false; })
      .then(render);
  }

  function openProviders() {
    fetch(OPEN_PROVIDERS_PATH, {
      method: 'POST',
      body: JSON.stringify({ id: HARNESS_ID }),
    })
      .then(function (r) { return Boolean(r) && r.ok === true; }, function () { return false; })
      .then(function (opened) {
        openProvidersFailed = !opened;
        render();
      });
  }

  if (channel) {
    channel.onmessage = function (event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'detect-ack' && pendingDetect && data.reqId === pendingDetect.reqId) {
        pendingDetect.acked = true;
        clearInterval(pendingDetect.resend);
        return;
      }
      if (data.type === 'detect-result' && data.snapshot) {
        if (pendingDetect && data.reqId === pendingDetect.reqId) {
          clearRpc(pendingDetect);
          pendingDetect = null;
        }
        snapshot = data.snapshot;
        detectError = snapshot.ok ? null : (snapshot.error || 'checkFailed');
        usageDetail = snapshot.usageDetail || null;
        render();
        if (snapshot.result && snapshot.result.available && !usageDetail) {
          requestUsage(false);
        }
        return;
      }
      if (data.type === 'snapshot-updated' && data.snapshot) {
        snapshot = data.snapshot;
        detectError = snapshot.ok ? null : (snapshot.error || detectError);
        usageDetail = snapshot.usageDetail || null;
        render();
        return;
      }
      if (data.type === 'path-ack' && pendingPath && data.reqId === pendingPath.reqId) {
        pendingPath.acked = true;
        clearInterval(pendingPath.resend);
        return;
      }
      if (data.type === 'path-result') {
        var matchedPath = Boolean(pendingPath && data.reqId === pendingPath.reqId);
        if (matchedPath) {
          clearRpc(pendingPath);
          pendingPath = null;
        }
        var pr = data.result || {};
        if (pr.ok && data.snapshot) {
          snapshot = data.snapshot;
          detectError = snapshot.ok ? null : (snapshot.error || 'checkFailed');
          usageDetail = snapshot.usageDetail || null;
          if (matchedPath || !pendingPath) pathDirty = false;
          if (matchedPath) {
            pathNote = { tone: 'success', key: pr.customPath ? 'saved' : 'cleared' };
          }
          render();
          if (snapshot.result && snapshot.result.available && !usageDetail) requestUsage(false);
        } else if (matchedPath) {
          pathNote = { tone: 'error', key: pr.error || 'failed', detail: pr.detail };
          render();
        }
        return;
      }
      if (data.type === 'account-ack' && pendingAccount && data.reqId === pendingAccount.reqId) {
        pendingAccount.acked = true;
        clearInterval(pendingAccount.resend);
        return;
      }
      if (data.type === 'account-result') {
        var matchedAccount = Boolean(pendingAccount && data.reqId === pendingAccount.reqId);
        if (matchedAccount) {
          clearRpc(pendingAccount);
          pendingAccount = null;
        }
        var ar = data.result || {};
        if (ar.ok && data.snapshot) {
          snapshot = data.snapshot;
          detectError = snapshot.ok ? null : (snapshot.error || 'checkFailed');
          usageDetail = snapshot.usageDetail || null;
          if (matchedAccount || !pendingAccount) accountDirty = false;
          if (matchedAccount) {
            accountNote = { tone: 'success', key: ar.boundAccountId ? 'saved' : 'cleared' };
          }
          render();
          if (snapshot.result && snapshot.result.available && !usageDetail) requestUsage(false);
        } else if (matchedAccount) {
          accountNote = { tone: 'error', key: 'accountError' };
          render();
        }
        return;
      }
      if (data.type === 'usage-ack' && pendingUsage && data.reqId === pendingUsage.reqId) {
        pendingUsage.acked = true;
        clearInterval(pendingUsage.resend);
        return;
      }
      if (data.type === 'usage-result') {
        var matchedUsage = Boolean(pendingUsage && data.reqId === pendingUsage.reqId);
        if (matchedUsage) {
          clearRpc(pendingUsage);
          pendingUsage = null;
        }
        if (matchedUsage || !pendingUsage) {
          usageDetail = data.usageDetail || null;
          if (data.snapshot) snapshot = data.snapshot;
          render();
        }
        return;
      }
      if (data.type === 'locale-changed') {
        loadLocale();
      }
    };
  }

  $('recheck').addEventListener('click', function () {
    requestDetect(true);
  });

  $('custom-path-input').addEventListener('input', function () {
    pathDirty = true;
    pathNote = null;
    render();
  });

  $('custom-path-input').addEventListener('keydown', function (ev) {
    if (ev && ev.key === 'Enter' && !ev.isComposing && !$('custom-path-save').disabled) {
      requestSetPath($('custom-path-input').value || '');
    }
  });

  $('custom-path-save').addEventListener('click', function () {
    if (!$('custom-path-save').disabled) requestSetPath($('custom-path-input').value || '');
  });

  $('custom-path-reset').addEventListener('click', function () {
    if ($('custom-path-reset').disabled) return;
    $('custom-path-input').value = '';
    pathDirty = false;
    requestSetPath('');
  });

  $('account-select').addEventListener('change', function () {
    accountDirty = true;
    accountNote = null;
    render();
  });

  $('account-save').addEventListener('click', function () {
    if (!$('account-save').disabled) requestSetAccount($('account-select').value || '');
  });

  $('quota-refresh').addEventListener('click', function () {
    if (!$('quota-refresh').disabled) requestUsage(true);
  });

  $('providers-open').addEventListener('click', openProviders);

  loadLocale().then(function () { requestDetect(false); });
  probeOpenProviders();
})();
