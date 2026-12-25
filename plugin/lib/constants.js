'use strict';

const PLUGIN_ID = 'claude-cage-acp';
const HARNESS_ID = 'claude-cage';
const PLUGIN_VERSION = '1.0.0';
const CHANNEL_NAME = 'claude-cage-acp';

const LEASE_LIMIT_MS = 15_000;
const LEASE_RENEW_MAX_MS = 4_000;
const LEASE_RENEW_MIN_MS = 150;
const GUEST_WATCHDOG_MS = 200;
const GUEST_STARTUP_TIMEOUT_MS = 30_000;

const HANDSHAKE_HELLO = 'CINDY_CAGE/1';
const HANDSHAKE_READY = 'CINDY_CAGE/READY';
const GUEST_STDERR_PREFIX = 'CINDY_CAGE:';

const CONTEXT_SNAPSHOT_MAX_BYTES = 32_768;

const SAFETY_CHECK_IDS = Object.freeze([
  'egress_policy',
  'proxy_transport',
  'dns_transport',
  'guest_settings',
  'browser_settings',
  'filesystem_boundary',
  'management_boundary',
  'fail_closed',
  'udp_policy',
  'ipv6_policy',
  'exit_consistency',
]);

const HARNESS_MODES = Object.freeze(['default', 'acceptEdits', 'auto', 'plan']);
const DEFAULT_MODE = 'default';
const CINDY_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const USAGE_ACTIVE_WINDOW_MS = 30 * 60_000;
const USAGE_ACTIVE_TTL_MS = 5 * 60_000;
const USAGE_IDLE_TTL_MS = 60 * 60_000;
const USAGE_ERROR_COOLDOWN_MS = 2 * 60_000;

const FIVE_HOUR_MINUTES = 300;
const SEVEN_DAY_MINUTES = 10_080;

const FALLBACK_MODELS = Object.freeze([
  {
    id: 'default',
    name: 'Default (recommended)',
    description: 'Claude default model inside Cage',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
  },
  {
    id: 'opus',
    name: 'Claude Opus',
    description: 'For complex work and everyday tasks',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
  },
  {
    id: 'sonnet',
    name: 'Claude Sonnet',
    description: 'Fast and efficient for everyday tasks',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
  },
  {
    id: 'haiku',
    name: 'Claude Haiku',
    description: 'Fastest for quick answers',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
]);

class CageError extends Error {
  constructor(issue, message, details) {
    super(message || issue);
    this.name = 'CageError';
    this.issue = issue;
    if (details !== undefined) this.details = details;
  }
}

module.exports = {
  PLUGIN_ID,
  HARNESS_ID,
  PLUGIN_VERSION,
  CHANNEL_NAME,
  LEASE_LIMIT_MS,
  LEASE_RENEW_MAX_MS,
  LEASE_RENEW_MIN_MS,
  GUEST_WATCHDOG_MS,
  GUEST_STARTUP_TIMEOUT_MS,
  HANDSHAKE_HELLO,
  HANDSHAKE_READY,
  GUEST_STDERR_PREFIX,
  CONTEXT_SNAPSHOT_MAX_BYTES,
  SAFETY_CHECK_IDS,
  HARNESS_MODES,
  DEFAULT_MODE,
  CINDY_EFFORTS,
  USAGE_ACTIVE_WINDOW_MS,
  USAGE_ACTIVE_TTL_MS,
  USAGE_IDLE_TTL_MS,
  USAGE_ERROR_COOLDOWN_MS,
  FIVE_HOUR_MINUTES,
  SEVEN_DAY_MINUTES,
  FALLBACK_MODELS,
  CageError,
};
