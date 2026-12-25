'use strict';

/**
 * Cindy main Node worker entrypoint (`node.entry`, protocol: `json-rpc-stdio`).
 * Runs unconditionally on load because Cindy's Node runtime bootstrap loads the
 * entry via require() rather than as require.main.
 */

const readline = require('node:readline');
const { createWorker } = require('./lib/worker-core');

function safeWrite(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch {
    // stdout broken
  }
}

function drainStdoutAndExit(code) {
  if (process.stdout.writableFinished || process.stdout.destroyed) {
    process.exit(code);
    return;
  }
  const done = () => process.exit(code);
  const timer = setTimeout(done, 1500);
  if (timer.unref) timer.unref();
  process.stdout.write('', () => {
    clearTimeout(timer);
    done();
  });
}

const worker = createWorker({ reply: safeWrite });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const inflight = new Set();
let shuttingDown = false;

rl.on('line', (line) => {
  if (shuttingDown || !line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    safeWrite({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    return;
  }
  const task = Promise.resolve(worker.handleRequest(parsed)).catch((err) => {
    try {
      process.stderr.write(`[claude-cage-worker] unhandled error: ${err && err.message ? err.message : err}\n`);
    } catch {
      // ignore
    }
  });
  inflight.add(task);
  task.finally(() => inflight.delete(task));
});

function stopImmediately(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    rl.close();
  } catch {
    // ignore
  }
  worker.shutdown();
  drainStdoutAndExit(code);
}

rl.on('close', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  Promise.allSettled([...inflight]).finally(() => {
    worker.shutdown();
    drainStdoutAndExit(0);
  });
});

process.once('SIGTERM', () => stopImmediately(0));
process.once('SIGINT', () => stopImmediately(0));
process.stdout.on('error', () => stopImmediately(1));
