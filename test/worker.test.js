'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorker } = require('../plugin/lib/worker-core');
const { CageError, HARNESS_ID } = require('../plugin/lib/constants');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cage-worker-'));
}

test('worker JSON-RPC handles detect, accountStatus, usage with preview, setBoundAccount, and unknown method', async () => {
  const dir = makeTempDir();
  const replies = [];
  let currentBound = null;

  const mockAdmission = {
    exe: 'C:\\Cage\\cage.exe',
    configPath: 'C:\\Users\\Admin\\.claude-cage\\config.json',
    env: {},
    lease: Date.now() + 60_000,
    account: {
      rawId: 'acc-1',
      digestId: 'dig-1',
      displayNumber: '01',
      label: 'ego',
      email: 'alice@example.com',
      plan: 'pro',
      fingerprint: '0123456789abcdef',
      profile: 'acc-1',
      subject: 'a'.repeat(64),
    },
  };

  const worker = createWorker({
    stateDir: dir,
    reply: (msg) => replies.push(msg),
    log: () => {},
    detectCageOverview: async ({ boundAccountId }) => {
      currentBound = boundAccountId;
      return {
        available: true,
        version: '0.2.8',
        path: 'C:\\Cage\\cage.exe',
        accounts: [
          { rawId: 'acc-1', digestId: 'dig-1', eligible: true, label: 'ego' },
          { rawId: 'acc-2', digestId: 'dig-2', eligible: false, ineligibleReason: 'signed-out' },
        ],
        boundAccountId,
        activeAccount: { rawId: 'acc-1', label: 'ego' },
      };
    },
    liveInspectCage: async () => mockAdmission,
    quotaService: {
      async readUsage(opts) {
        const snap = {
          updatedAt: 1800000000000,
          windows: [{ label: '5h Session', remainingPercent: 82, windowMinutes: 300 }],
        };
        if (opts && opts.onPreview) opts.onPreview(snap);
        return { ok: true, usage: snap, source: 'guest-probe', fetchedAt: 1800000000000, throttled: false };
      },
      clearCache() {},
    },
  });

  try {
    await worker.handleRequest({ jsonrpc: '2.0', id: 1, method: 'detect', params: { locale: 'zh-CN' } });
    assert.equal(replies.find((r) => r.id === 1).result.available, true);

    await worker.handleRequest({ jsonrpc: '2.0', id: 2, method: 'accountStatus', params: { harnessId: HARNESS_ID } });
    const status = replies.find((r) => r.id === 2).result;
    assert.equal(status.state, 'signed-in');
    assert.equal(status.identity.email, 'alice@example.com');
    assert.equal(status.plan, 'pro');
    assert.equal(status.fingerprint, '0123456789abcdef');

    await worker.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'usage',
      params: { harnessId: HARNESS_ID },
      cindy: { usagePreview: true },
    });
    const previewNotif = replies.find((r) => r.method === 'cindy/harness-usage-preview');
    assert.ok(previewNotif);
    assert.equal(previewNotif.params.requestId, 3);
    assert.equal(replies.find((r) => r.id === 3).result.windows[0].remainingPercent, 82);

    // Rejects binding an ineligible account
    await worker.handleRequest({ jsonrpc: '2.0', id: 4, method: 'setBoundAccount', params: { accountId: 'acc-2' } });
    assert.equal(replies.find((r) => r.id === 4).result.ok, false);
    assert.equal(replies.find((r) => r.id === 4).result.error, 'not-eligible');

    // Accepts binding an eligible account
    await worker.handleRequest({ jsonrpc: '2.0', id: 5, method: 'setBoundAccount', params: { accountId: 'acc-1' } });
    assert.equal(replies.find((r) => r.id === 5).result.ok, true);
    assert.equal(currentBound, 'acc-1');

    // Unknown method returns -32601
    await worker.handleRequest({ jsonrpc: '2.0', id: 6, method: 'noSuchMethod', params: {} });
    assert.equal(replies.find((r) => r.id === 6).error.code, -32601);
  } finally {
    worker.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker accountStatus returns signed-out when Cage reports no-account', async () => {
  const dir = makeTempDir();
  const replies = [];
  const worker = createWorker({
    stateDir: dir,
    reply: (m) => replies.push(m),
    liveInspectCage: async () => {
      throw new CageError('no-account', 'No account');
    },
  });
  try {
    await worker.handleRequest({ jsonrpc: '2.0', id: 1, method: 'accountStatus', params: { harnessId: HARNESS_ID } });
    assert.deepEqual(replies[0].result, { state: 'signed-out' });
  } finally {
    worker.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin manifest, locales, readme, and CSP-safe settingsHtml pass static contract checks', () => {
  const root = path.join(__dirname, '..', 'plugin');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'ghost.json'), 'utf8'));

  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'claude-cage-acp');
  assert.equal(manifest.minCindyVersion, '0.1.204');
  assert.equal(manifest.node.entry, 'worker.js');
  assert.ok(manifest.node.entries.includes('cage-acp.js'));
  assert.equal(manifest.harnesses[0].id, 'claude-cage');
  assert.equal(manifest.harnesses[0].protocol, 'acp');
  assert.equal(manifest.harnesses[0].entry, 'cage-acp.js');
  assert.equal(manifest.settingsHtml, 'settings.html');

  // Verify declared files exist
  for (const rel of [
    manifest.entry,
    manifest.settingsHtml,
    manifest.node.entry,
    ...manifest.node.entries,
    ...Object.values(manifest.locales),
    ...Object.values(manifest.readme),
  ]) {
    assert.ok(fs.existsSync(path.join(root, rel)), `Missing declared file: ${rel}`);
  }

  // Verify locales only translate declared manifest keys
  for (const [loc, rel] of Object.entries(manifest.locales)) {
    const data = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
    assert.ok(typeof data.name === 'string' && data.name.length > 0, `locale ${loc} name`);
    assert.ok(typeof data.description === 'string' && data.description.length > 0, `locale ${loc} description`);
    assert.deepEqual(Object.keys(data).sort(), ['description', 'name']);
  }

  // Verify settings.html satisfies Cindy CSP (no inline script, no inline event handlers)
  const html = fs.readFileSync(path.join(root, 'settings.html'), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'settings.html must not contain inline <script>');
  assert.doesNotMatch(html, /\bon[a-z]+\s*=/i, 'settings.html must not contain inline event handlers');
  assert.doesNotMatch(html, /color-scheme\s*:/i, 'settings.html must leave color-scheme to Cindy host');

  // Verify worker.js and cage-acp.js run unconditionally when required by Cindy Node bootstrap
  const workerSrc = fs.readFileSync(path.join(root, 'worker.js'), 'utf8');
  const acpSrc = fs.readFileSync(path.join(root, 'cage-acp.js'), 'utf8');
  assert.doesNotMatch(workerSrc, /require\.main\s*===\s*module/, 'worker.js must start when required by Cindy bootstrap');
  assert.doesNotMatch(acpSrc, /require\.main\s*===\s*module/, 'cage-acp.js must start when required by Cindy bootstrap');
});

test('worker.js loaded via require() handles malformed JSON, drains async reply before stdin EOF exit, and cleans up quota children on shutdown', async () => {
  const dir = makeTempDir();
  try {
    // 1. Live require() bootstrap test over stdio with immediate EOF
    const workerEntry = path.join(__dirname, '..', 'plugin', 'worker.js');
    const child = spawn(process.execPath, ['-e', `require(${JSON.stringify(workerEntry)})`], {
      env: { ...process.env, CINDY_CLAUDE_CAGE_STATE_DIR: dir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stdin.write('{bad json\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'unknownMethod', params: {} }) + '\n');
    child.stdin.end();
    const exitCode = await new Promise((resolve) => child.once('close', resolve));
    assert.equal(exitCode, 0);
    const lines = stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].error.code, -32700);
    assert.equal(lines[1].id, 99);
    assert.equal(lines[1].error.code, -32601);

    // 2. worker.shutdown() kills in-flight quota-probe child spawned via forwarded spawnGuest + tolerates EPIPE
    let spawnedChild = null;
    const w = createWorker({
      stateDir: dir,
      reply: () => {},
      log: () => {},
      liveInspectCage: async () => ({
        exe: 'C:\\Cage\\cage.exe',
        configPath: 'C:\\Users\\Admin\\.claude-cage\\config.json',
        env: {},
        lease: Date.now() + 60_000,
        account: { rawId: 'a1', digestId: 'd1', profile: 'a1', subject: 'a'.repeat(64) },
      }),
      spawnGuest: () => {
        const proc = new EventEmitter();
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.exitCode = null;
        proc.signalCode = null;
        proc.killed = false;
        proc.kill = () => {
          proc.killed = true;
          proc.exitCode = 1;
          proc.stdout.end();
          proc.emit('close', 1);
        };
        spawnedChild = proc;
        return proc;
      },
    });
    const usagePromise = w.handlers.usage({ harnessId: HARNESS_ID });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(spawnedChild, 'createQuotaService must forward deps.spawnGuest');
    // Emitting stdin EPIPE must not throw uncaughtException
    spawnedChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    w.shutdown();
    await usagePromise;
    assert.equal(spawnedChild.killed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
