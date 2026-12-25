'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SAFETY_CHECK_IDS, CageError } = require('../plugin/lib/constants');
const {
  maskExitIp,
  evaluateCageGate,
  inspectCageAdmission,
  resolveSelectedAccount,
  detectCageExecutable,
  validateCustomCagePath,
  autoCageCandidates,
  sha256,
} = require('../plugin/lib/cage-guard');
const { buildGuestBootstrapScript } = require('../plugin/lib/guest-bootstrap');

function makePassingChecks() {
  return [
    ...SAFETY_CHECK_IDS.map((id) => ({
      id,
      title: id,
      state: 'passed',
      critical: true,
    })),
    {
      id: 'third_party_reputation',
      title: 'Third-party reputation',
      state: 'unknown',
      critical: false,
    },
  ];
}

function makeFixture(now = 1_800_000_000_000) {
  const checks = makePassingChecks();
  const report = {
    policy: 'cage-safety/3',
    id: 'rep-001',
    run_id: 'run-001',
    configuration: 'cfg-001',
    checks,
  };
  const statusData = {
    local_vm_storage: true,
    vm_running: true,
    ready: true,
    network_open: true,
    network_paused: false,
    network_error: '',
    environment_update_required: false,
    account_locked: false,
    projects: ['D:\\AI\\1000', 'D:\\AI\\work'],
    safety: {
      exit_ip: '203.0.113.34',
      gate: {
        mode: 'open',
        policy: 'cage-safety/3',
        policy_verified: true,
        run_id: 'run-001',
        configuration: 'cfg-001',
        fault: false,
        until: new Date(now + 60_000).toISOString(),
        report,
      },
      report,
    },
  };
  const proxyData = {
    running: true,
    active: true,
    network_open: true,
    state: 'ready',
    udp_blocked: true,
    ipv6_blocked: true,
    route_error: '',
    revision: 'rev-1',
    selected: 'node-us-1',
    route: ['node-us-1'],
    sources: [
      {
        id: 'src-1',
        name: 'Primary',
        nodes: [{ id: 'node-us-1', name: 'US West 1' }],
      },
    ],
  };
  const registry = {
    default_account: 'acc-1',
    accounts: [
      {
        id: 'acc-1',
        number: 1,
        name: 'primary',
        label: 'primary',
        source: 'managed',
        enabled: true,
        status: 'ready',
        email: 'Alice@Example.com',
        organization: 'org-uuid-1',
        plan: 'pro',
      },
      {
        id: 'acc-2',
        number: 2,
        name: 'secondary',
        label: 'secondary',
        source: 'managed',
        enabled: true,
        status: 'ready',
        email: 'bob@example.com',
        organization: 'org-uuid-2',
        plan: 'max',
      },
    ],
  };
  return { now, statusData, proxyData, registry };
}

test('maskExitIp masks IPv4 and IPv6 and rejects invalid values', () => {
  assert.equal(maskExitIp('198.51.100.99'), '198.51.*.*');
  assert.equal(maskExitIp('2001:db8:85a3::8a2e:370:7334'), '2001:db8::*');
  assert.equal(maskExitIp('::ffff:192.0.2.128'), '0:0::*');
  assert.equal(maskExitIp('not-an-ip'), undefined);
  assert.equal(maskExitIp(''), undefined);
});

test('inspectCageAdmission passes with valid cage-safety/3 gate, route lock, and account', () => {
  const { now, statusData, proxyData, registry } = makeFixture();
  const admission = inspectCageAdmission({ statusData, proxyData, registry, now });
  assert.equal(admission.account.rawId, 'acc-1');
  assert.equal(admission.account.subject, sha256('alice@example.com\norg-uuid-1'));
  assert.equal(admission.exitIpMasked, '203.0.*.*');
  assert.equal(admission.projects.length, 2);
  assert.equal(admission.safety.gateOpen, true);
  assert.equal(admission.safety.routeLocked, true);
  assert.equal(admission.safety.passedCount, SAFETY_CHECK_IDS.length);
});

test('inspectCageAdmission fails closed on any gate, check, lease, VM, or proxy violation', () => {
  const base = makeFixture();

  // Closed gate mode
  const closedGate = structuredClone(base.statusData);
  closedGate.safety.gate.mode = 'closed';
  assert.throws(
    () => inspectCageAdmission({ statusData: closedGate, proxyData: base.proxyData, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'unsafe',
  );

  // Expired gate lease
  const expiredGate = structuredClone(base.statusData);
  expiredGate.safety.gate.until = new Date(base.now - 1000).toISOString();
  assert.throws(
    () => inspectCageAdmission({ statusData: expiredGate, proxyData: base.proxyData, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'unsafe',
  );

  // Single critical safety check failed
  const failedCheck = structuredClone(base.statusData);
  failedCheck.safety.gate.report.checks[0].state = 'failed';
  assert.throws(
    () => inspectCageAdmission({ statusData: failedCheck, proxyData: base.proxyData, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'unsafe',
  );

  // Report run_id mismatch
  const mismatch = structuredClone(base.statusData);
  mismatch.safety.report.run_id = 'different-run';
  assert.throws(
    () => inspectCageAdmission({ statusData: mismatch, proxyData: base.proxyData, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'unsafe',
  );

  // Proxy UDP unblocked
  const udpOpen = structuredClone(base.proxyData);
  udpOpen.udp_blocked = false;
  assert.throws(
    () => inspectCageAdmission({ statusData: base.statusData, proxyData: udpOpen, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'route',
  );

  // Proxy IPv6 unblocked
  const ipv6Open = structuredClone(base.proxyData);
  ipv6Open.ipv6_blocked = false;
  assert.throws(
    () => inspectCageAdmission({ statusData: base.statusData, proxyData: ipv6Open, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'route',
  );

  // Proxy selected node blocked
  const blockedNode = structuredClone(base.proxyData);
  blockedNode.sources[0].nodes[0].blocked_reason = 'geo-blocked';
  assert.throws(
    () => inspectCageAdmission({ statusData: base.statusData, proxyData: blockedNode, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'route',
  );

  // VM offline
  const offlineVm = structuredClone(base.statusData);
  offlineVm.vm_running = false;
  assert.throws(
    () => inspectCageAdmission({ statusData: offlineVm, proxyData: base.proxyData, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'offline',
  );

  // Account locked
  const locked = structuredClone(base.statusData);
  locked.account_locked = true;
  assert.throws(
    () => inspectCageAdmission({ statusData: locked, proxyData: base.proxyData, registry: base.registry, now: base.now }),
    (err) => err instanceof CageError && err.issue === 'locked',
  );
});

test('account binding selects requested account and fails closed when bound account is missing', () => {
  const { registry } = makeFixture();
  const bound = resolveSelectedAccount(registry, 'acc-2');
  assert.equal(bound.selected.rawId, 'acc-2');
  assert.equal(bound.selected.email, 'bob@example.com');

  assert.throws(
    () => resolveSelectedAccount(registry, 'missing-account-id'),
    (err) => err instanceof CageError && err.issue === 'no-account',
  );

  // Dedicated-network only -> dedicated issue
  const dedicatedOnly = {
    accounts: [{ id: 'a1', number: 1, status: 'ready', source: 'managed', email: 'a@b.com', proxy_node_id: 'n1' }],
  };
  assert.throws(
    () => resolveSelectedAccount(dedicatedOnly, null),
    (err) => err instanceof CageError && err.issue === 'dedicated',
  );

  // Identity changed -> identity issue
  const identityChanged = {
    accounts: [{ id: 'a1', number: 1, status: 'signed_out', usage_status: 'identity_changed', source: 'managed', email: 'a@b.com' }],
  };
  assert.throws(
    () => resolveSelectedAccount(identityChanged, null),
    (err) => err instanceof CageError && err.issue === 'identity',
  );
});

test('detectCageExecutable fails closed on broken custom path without silently falling back to auto', async () => {
  const res = await detectCageExecutable('C:\\NonExistent\\cage.exe', {
    platform: 'win32',
    existsSync: () => true,
    execFile: async () => ({ stdout: '0.2.8\n' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'custom-path-unavailable');
  assert.equal(res.customPathConfigured, true);
});

test('validateCustomCagePath rejects UNC, drive-relative, ADS, and traversal paths; autoCageCandidates stays standard', () => {
  assert.equal(validateCustomCagePath('\\\\evil-host\\share\\cage.exe').ok, false);
  assert.equal(validateCustomCagePath('\\Windows\\cage.exe').ok, false);
  assert.equal(validateCustomCagePath('C:\\Cage\\foo:evil.exe').ok, false);
  assert.equal(validateCustomCagePath('C:\\Cage\\..\\cage.exe').ok, false);
  const candidates = autoCageCandidates({}, 'C:\\Users\\Test');
  assert.equal(candidates.some((p) => p.toLowerCase().includes('d:\\ai\\')), false);
});

test('guest bootstrap script parses cleanly and enforces Linux isolation invariants', () => {
  const script = buildGuestBootstrapScript();
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /\/etc\/workbench\/environment/);
  assert.match(script, /umask\(0o077\)/);
  assert.match(script, /delete env\.ANTHROPIC_API_KEY/);
  assert.match(script, /auth', 'status', '--json'/);
  assert.match(script, /process\.kill\(-proc\.pid/);
  assert.match(script, /msg && msg\.type === 'pulse'/);
  assert.match(script, /terminateChildGroup\(proc\)/);
  assert.match(script, /if \(real !== normalized\)/);
});
