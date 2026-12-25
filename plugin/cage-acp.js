'use strict';

/**
 * Cindy ACP execution engine entrypoint (`harnesses[].entry` -> `node.entries`).
 * Speaks newline-delimited ACP JSON-RPC 2.0 on stdin/stdout and logs diagnostics
 * exclusively to stderr. Drains stdout cleanly before exit so the final response
 * or error frame is never dropped.
 */

const readline = require('node:readline');
const { createAcpServer } = require('./lib/claude-stream');

function sendLine(obj) {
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

const server = createAcpServer({
  sendLine,
  log: (msg) => {
    try {
      process.stderr.write(`[claude-cage-acp] ${msg}\n`);
    } catch {
      // ignore stderr error
    }
  },
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let shuttingDown = false;
const inflightHandlers = new Set();

function finishProcess(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    rl.close();
  } catch {
    // ignore
  }
  server.shutdown();
  Promise.allSettled([...inflightHandlers]).finally(() => {
    drainStdoutAndExit(code);
  });
}

rl.on('line', (line) => {
  if (shuttingDown || !line.trim()) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    sendLine({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    return;
  }
  const task = Promise.resolve(server.handleMessage(parsed)).catch((err) => {
    try {
      process.stderr.write(`[claude-cage-acp] unhandled error: ${err && err.message ? err.message : err}\n`);
    } catch {
      // ignore
    }
  });
  inflightHandlers.add(task);
  task.finally(() => inflightHandlers.delete(task));
});

rl.on('close', () => finishProcess(0));
process.once('SIGTERM', () => finishProcess(0));
process.once('SIGINT', () => finishProcess(0));
process.stdout.on('error', () => finishProcess(1));
