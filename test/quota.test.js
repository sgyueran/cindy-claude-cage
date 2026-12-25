'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  parseCageRegistryQuota,
  parseGuestGetUsageResponse,
  currentUsageTtlMs,
  createQuotaService,
} = require('../plugin/lib/quota');
const { USAGE_ACTIVE_TTL_MS, USAGE_ERROR_COOLDOWN_MS, USAGE_IDLE_TTL_MS } = require('../plugin/lib/constants');
const { touchActivity } = require('../plugin/lib/state-store');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cage-quota-'));
}

test('parseCageRegistryQuota converts Cage Unix seconds and used_percentage to Cindy remainingPercent', () => {
  const usage = parseCageRegistryQuota({
    quota: {
      five_hour: { used_percentage: 15, resets_at: 1798197600, observed_at: 1798184267 },
      seven_day: { used_percentage: 16.4, resets_at: 1798358400, observed_at: 1798184267 },
      observed_at: 1798184267,
    },
  });
  assert.equal(usage.updatedAt, 1798184267000);
  assert.equal(usage.windows.length, 2);
  assert.deepEqual(usage.windows[0], {
    label: '5h Session',
    remainingPercent: 85,
    resetsAt: 1798197600000,
    windowMinutes: 300,
  });
  assert.deepEqual(usage.windows[1], {
    label: '7d Weekly',
    remainingPercent: 83.6,
    resetsAt: 1798358400000,
    windowMinutes: 10080,
  });
});

test('parseGuestGetUsageResponse prefers utilization_precise and parses ISO reset timestamps', () => {
  const now = 1_800_000_000_000;
  const usage = parseGuestGetUsageResponse(
    {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 16, utilization_precise: 15.4, resets_at: '2026-12-25T11:20:00+00:00' },
        seven_day: { utilization: 17, utilization_precise: 16.1, resets_at: '2026-12-27T08:00:00+00:00' },
      },
    },
    now,
  );
  assert.equal(usage.updatedAt, now);
  assert.equal(usage.windows[0].remainingPercent, 84.6);
  assert.equal(usage.windows[1].remainingPercent, 83.9);
  assert.equal(usage.windows[0].resetsAt, Date.parse('2026-12-25T11:20:00+00:00'));
});

test('createQuotaService enforces active/idle persistent TTL and coalesces in-flight probes', async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_800_000_000_000;
    let probeCount = 0;
    const previews = [];

    const admission = {
      exe: 'C:\\Cage\\cage.exe',
      configPath: 'C:\\Users\\Admin\\.claude-cage\\config.json',
      env: {},
      account: {
        rawId: 'acc-1',
        digestId: 'dig-1',
        label: 'ego',
        email: 'a@b.com',
        plan: 'pro',
        quota: {
          five_hour: { used_percentage: 20, resets_at: 1800010000, observed_at: 1799999000 },
        },
      },
    };

    const makeService = () =>
      createQuotaService({
        stateDir: dir,
        now: () => clock,
        liveInspectCage: async () => admission,
        refreshCageAccount: async () => ({}),
        probeGuestUsage: async () => {
          probeCount += 1;
          await new Promise((r) => setTimeout(r, 25));
          return {
            updatedAt: clock,
            windows: [{ label: '5h Session', remainingPercent: 84, windowMinutes: 300 }],
          };
        },
      });

    // Idle mode uses 60-minute TTL
    assert.equal(currentUsageTtlMs(0, clock), USAGE_IDLE_TTL_MS);

    const svc1 = makeService();
    // Concurrent reads coalesce into ONE probe
    const [r1, r2] = await Promise.all([
      svc1.readUsage({ onPreview: (u) => previews.push(u) }),
      svc1.readUsage(),
    ]);
    assert.equal(probeCount, 1);
    assert.equal(previews.length, 1);
    assert.equal(previews[0].windows[0].remainingPercent, 80);
    assert.equal(r1.usage.windows[0].remainingPercent, 84);
    assert.equal(r2.usage.windows[0].remainingPercent, 84);

    // Simulate worker restart after 10 minutes while idle: MUST still hit persisted 60m throttle!
    clock += 10 * 60_000;
    const svc2 = makeService();
    const r3 = await svc2.readUsage();
    assert.equal(probeCount, 1);
    assert.equal(r3.throttled, true);

    // Touch activity -> switches to 5-minute active TTL, so 10-minute-old cache now expires!
    touchActivity(clock, dir);
    assert.equal(currentUsageTtlMs(clock, clock), USAGE_ACTIVE_TTL_MS);
    const r4 = await svc2.readUsage();
    assert.equal(probeCount, 2);
    assert.equal(r4.throttled, false);

    // Within 5m active TTL -> throttled again
    clock += 2 * 60_000;
    const r5 = await svc2.readUsage();
    assert.equal(probeCount, 2);
    assert.equal(r5.throttled, true);

    // force: true bypasses throttle
    const r6 = await svc2.readUsage({ force: true });
    assert.equal(probeCount, 3);
    assert.equal(r6.throttled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createQuotaService uses short errorAt cooldown on failed live probe and shuts down tracked guest children', async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_800_000_000_000;
    let probeCalls = 0;
    let failLive = true;
    const admission = {
      exe: 'C:\\Cage\\cage.exe',
      configPath: 'C:\\Users\\Admin\\.claude-cage\\config.json',
      env: {},
      lease: clock + 60_000,
      account: {
        rawId: 'acc-1',
        digestId: 'dig-err',
        label: 'ego',
        email: 'a@b.com',
        plan: 'pro',
        quota: { five_hour: { used_percentage: 25, resets_at: 1800010000, observed_at: 1799999000 } },
      },
    };
    const svc = createQuotaService({
      stateDir: dir,
      now: () => clock,
      liveInspectCage: async () => admission,
      probeGuestUsage: async () => {
        probeCalls += 1;
        if (failLive) throw new Error('temporary guest failure');
        return { updatedAt: clock, windows: [{ label: '5h Session', remainingPercent: 90, windowMinutes: 300 }] };
      },
    });

    // Live probe fails -> transiently returns cage-registry fallback, caches errorAt
    const r1 = await svc.readUsage();
    assert.equal(probeCalls, 1);
    assert.equal(r1.source, 'cage-registry');
    assert.equal(r1.usage.windows[0].remainingPercent, 75);

    // Within 2-minute error cooldown -> throttled
    clock += 60_000;
    const r2 = await svc.readUsage();
    assert.equal(probeCalls, 1);
    assert.equal(r2.throttled, true);

    // After 2-minute error cooldown (still far below 60-minute idle TTL!) -> retries live probe
    clock += USAGE_ERROR_COOLDOWN_MS + 1000;
    failLive = false;
    const r3 = await svc.readUsage();
    assert.equal(probeCalls, 2);
    assert.equal(r3.source, 'guest-probe');
    assert.equal(r3.usage.windows[0].remainingPercent, 90);
    svc.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
