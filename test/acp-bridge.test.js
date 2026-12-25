'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { HANDSHAKE_HELLO, HANDSHAKE_READY, CageError } = require('../plugin/lib/constants');
const { createAcpServer, classifyClaudeError } = require('../plugin/lib/claude-stream');

function createFakeGuest(onClaudeInput) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.frames = [];
  proc.claudeInputs = [];

  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 1;
    proc.stdout.end();
    proc.emit('close', 1);
  };

  let buf = '';
  proc.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      proc.frames.push(frame);
      if (frame.type === 'start') {
        setImmediate(() => proc.stdout.write(HANDSHAKE_READY + '\n'));
      } else if (frame.type === 'data') {
        const text = Buffer.from(frame.data, 'base64').toString('utf8');
        for (const subline of text.split('\n')) {
          if (!subline.trim()) continue;
          const claudeMsg = JSON.parse(subline);
          proc.claudeInputs.push(claudeMsg);
          if (onClaudeInput) onClaudeInput(claudeMsg, proc);
        }
      } else if (frame.type === 'end') {
        proc.exitCode = 0;
        proc.stdout.end();
        proc.emit('close', 0);
      }
    }
  });

  setImmediate(() => proc.stdout.write(HANDSHAKE_HELLO + '\n'));
  return proc;
}

function makeAdmission(overrides = {}) {
  return {
    exe: 'C:\\Cage\\cage.exe',
    env: {},
    version: '0.2.8',
    revision: 'rev-stable',
    lease: Date.now() + 60_000,
    projects: [{ host: 'D:\\AI\\1000', guest: '/d/AI/1000', label: '1000' }],
    account: {
      rawId: 'acc-1',
      digestId: 'dig-1',
      profile: 'acc-1',
      subject: 'a'.repeat(64),
      email: 'alice@example.com',
      plan: 'pro',
    },
    ...overrides,
  };
}

test('session/new strictly intercepts unshared directory without spawning guest', async () => {
  const sent = [];
  let spawnCount = 0;

  const server = createAcpServer({
    sendLine: (m) => sent.push(m),
    log: () => {},
    readState: () => ({ customCagePath: null, boundAccountId: null }),
    liveInspectCage: async () => makeAdmission(),
    resolveSharedCwd: () => {
      throw new CageError('unshared-directory', 'Directory is not shared with Claude Cage.');
    },
    spawnGuest: () => {
      spawnCount += 1;
      throw new Error('must not spawn');
    },
  });

  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: 'D:\\AI\\unshared-project' },
  });

  assert.equal(spawnCount, 0);
  const res = sent.find((m) => m.id === 2);
  assert.ok(res.error);
  assert.equal(res.error.code, -32603);
  assert.equal(res.error.data._meta.cindy.kind, 'action-required');
  assert.equal(res.error.data._meta.cindy.action, 'open-plugin-settings');
  assert.ok(res.error.data._meta.cindy.userMessages['zh-CN'].includes('未共享'));
  assert.ok(res.error.data._meta.cindy.userMessages.en.includes('not shared'));
  server.shutdown();
});

test('full ACP lifecycle: contextSnapshot, configOptions, streaming, permission, cancel, usage', async () => {
  const sent = [];
  let guestProc;
  let capturedInitAppend = null;
  let capturedUpdatedInput = null;
  let sawInterrupt = false;
  let touchedActivity = false;

  const server = createAcpServer({
    sendLine: (m) => {
      sent.push(m);
      // Auto-answer reverse permission request from Cindy client
      if (m.method === 'session/request_permission') {
        setImmediate(() => {
          void server.handleMessage({
            jsonrpc: '2.0',
            id: m.id,
            result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
          });
        });
      }
    },
    log: () => {},
    readState: () => ({ customCagePath: null, boundAccountId: null }),
    touchActivity: () => { touchedActivity = true; },
    liveInspectCage: async () => makeAdmission(),
    resolveSharedCwd: (cwd) => ({
      hostRoot: 'D:\\AI\\1000',
      guestRoot: '/d/AI/1000',
      hostCwd: cwd,
      guestCwd: '/d/AI/1000',
    }),
    spawnGuest: () => {
      guestProc = createFakeGuest((msg, proc) => {
        if (msg.type === 'control_request') {
          const st = msg.request.subtype;
          if (st === 'initialize') {
            capturedInitAppend = msg.request.appendSystemPrompt;
            proc.stdout.write(JSON.stringify({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: msg.request_id,
                response: {
                  models: [
                    {
                      value: 'default',
                      displayName: 'Default (recommended)',
                      supportedEffortLevels: ['low', 'medium', 'high', 'max'],
                    },
                    {
                      value: 'sonnet',
                      displayName: 'Sonnet 5.6',
                      supportedEffortLevels: ['low', 'high'],
                    },
                  ],
                },
              },
            }) + '\n');
          } else if (st === 'set_model' || st === 'set_permission_mode' || st === 'set_max_thinking_tokens') {
            proc.stdout.write(JSON.stringify({
              type: 'control_response',
              response: { subtype: 'success', request_id: msg.request_id, response: {} },
            }) + '\n');
          } else if (st === 'set_effort') {
            // Simulate older Claude CLI rejecting set_effort so fallback to set_max_thinking_tokens is exercised.
            proc.stdout.write(JSON.stringify({
              type: 'control_response',
              response: { subtype: 'error', request_id: msg.request_id, error: 'unsupported subtype' },
            }) + '\n');
          } else if (st === 'interrupt') {
            sawInterrupt = true;
            proc.stdout.write(JSON.stringify({
              type: 'control_response',
              response: { subtype: 'success', request_id: msg.request_id, response: {} },
            }) + '\n');
          }
        } else if (msg.type === 'user') {
          // Simulate thinking -> tool_use -> permission request -> tool_result -> text -> result
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 50 } } },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking file...' } },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'assistant',
            message: {
              content: [
                { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/d/AI/1000/hello.txt', offset: 1 } },
                { type: 'tool_use', id: 'tu-plan', name: 'TodoWrite', input: { todos: [{ content: 'Read file', status: 'in_progress', priority: 'high' }] } },
              ],
            },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'control_request',
            request_id: 'perm-1',
            request: {
              subtype: 'can_use_tool',
              tool_use_id: 'tu-1',
              tool_name: 'Read',
              input: { file_path: '/d/AI/1000/hello.txt' },
            },
          }) + '\n');
        } else if (msg.type === 'control_response' && msg.response.request_id === 'perm-1') {
          capturedUpdatedInput = msg.response.response.updatedInput;
          proc.stdout.write(JSON.stringify({
            type: 'user',
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'Contents of /d/AI/1000/hello.txt: hi' }],
            },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Read /d/AI/1000/hello.txt OK.' } },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'message_delta', usage: { output_tokens: 24 } },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 100,
              output_tokens: 24,
              cache_read_input_tokens: 50,
              cache_creation_input_tokens: 10,
            },
          }) + '\n');
        }
      });
      return guestProc;
    },
  });

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { _meta: { cindy: { contextSnapshot: { version: 1 } } } },
  });
  const initRes = sent.find((m) => m.id === 1).result;
  assert.equal(initRes.protocolVersion, 1);
  assert.equal(initRes._meta.cindy.contextSnapshot.version, 1);
  assert.deepEqual(initRes.agentCapabilities.sessionCapabilities.systemPrompt, {});

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: {
      cwd: 'D:\\AI\\1000',
      _meta: { cindy: { contextSnapshot: { version: 1, snapshotId: 'snap-42', text: 'Custom Cindy snapshot' } } },
    },
  });
  const newRes = sent.find((m) => m.id === 2).result;
  assert.ok(newRes.sessionId);
  assert.equal(newRes._meta.cindy.contextSnapshot.snapshotId, 'snap-42');
  assert.ok(capturedInitAppend.includes('Custom Cindy snapshot'));
  assert.ok(capturedInitAppend.includes('/d/AI/1000'));
  assert.equal(newRes.configOptions.length, 3);

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/set_config_option',
    params: { sessionId: newRes.sessionId, configId: 'model', value: 'sonnet' },
  });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/set_config_option',
    params: { sessionId: newRes.sessionId, configId: 'mode', value: 'accept-edits' },
  });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'session/set_config_option',
    params: { sessionId: newRes.sessionId, configId: 'thought_level', value: 'high' },
  });
  const cfgAfter = sent.find((m) => m.id === 5).result.configOptions;
  assert.equal(cfgAfter.find((c) => c.id === 'model').currentValue, 'sonnet');
  assert.equal(cfgAfter.find((c) => c.id === 'mode').currentValue, 'acceptEdits');
  assert.equal(cfgAfter.find((c) => c.id === 'thought_level').currentValue, 'high');

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'session/prompt',
    params: { sessionId: newRes.sessionId, prompt: [{ type: 'text', text: 'Read hello.txt' }] },
  });

  assert.equal(touchedActivity, true);
  // Permission input was remapped to Windows for Cindy, then remapped back to Linux for guest Claude!
  const permReq = sent.find((m) => m.method === 'session/request_permission');
  assert.equal(permReq.params.toolCall.rawInput.file_path, 'D:\\AI\\1000\\hello.txt');
  assert.deepEqual(capturedUpdatedInput, { file_path: '/d/AI/1000/hello.txt' });

  const updates = sent.filter((m) => m.method === 'session/update').map((m) => m.params.update);
  assert.ok(updates.some((u) => u.sessionUpdate === 'agent_thought_chunk'));
  assert.ok(updates.some((u) => u.sessionUpdate === 'tool_call' && u.kind === 'read' && u.locations[0].path === 'D:\\AI\\1000\\hello.txt'));
  assert.ok(updates.some((u) => u.sessionUpdate === 'plan' && u.entries[0].content === 'Read file'));
  assert.ok(updates.some((u) => u.sessionUpdate === 'tool_call_update' && u.status === 'completed' && u.content[0].content.text.includes('D:\\AI\\1000\\hello.txt')));
  assert.ok(updates.some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes('D:\\AI\\1000\\hello.txt')));
  assert.ok(updates.some((u) => u.sessionUpdate === 'usage_update' && u._meta && u._meta.cindy.requestUsage.outputTokens === 24));

  const promptRes = sent.find((m) => m.id === 6).result;
  assert.equal(promptRes.stopReason, 'end_turn');
  assert.deepEqual(promptRes.usage, {
    inputTokens: 100,
    outputTokens: 24,
    cachedReadTokens: 50,
    cachedWriteTokens: 10,
    totalTokens: 184,
  });

  await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'session/cancel', params: { sessionId: newRes.sessionId } });
  assert.equal(sawInterrupt, true);

  await server.handleMessage({ jsonrpc: '2.0', id: 8, method: 'session/close', params: { sessionId: newRes.sessionId } });
  assert.equal(server.getSessionCount(), 0);
});

test('lease drift or gate closure immediately kills guest process and aborts active prompt', async () => {
  const sent = [];
  let inspectCalls = 0;
  let guestProc;

  const server = createAcpServer({
    sendLine: (m) => sent.push(m),
    log: () => {},
    readState: () => ({ customCagePath: null, boundAccountId: null }),
    touchActivity: () => {},
    leaseLimitMs: 400,
    leaseRenewMaxMs: 120,
    liveInspectCage: async () => {
      inspectCalls += 1;
      if (inspectCalls === 1) return makeAdmission({ lease: Date.now() + 500 });
      // Second check simulates proxy route / gate drift!
      return makeAdmission({ revision: 'rev-drifted', lease: Date.now() + 500 });
    },
    resolveSharedCwd: (cwd) => ({
      hostRoot: 'D:\\AI\\1000',
      guestRoot: '/d/AI/1000',
      hostCwd: cwd,
      guestCwd: '/d/AI/1000',
    }),
    spawnGuest: () => {
      guestProc = createFakeGuest((msg, proc) => {
        if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
          proc.stdout.write(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [] } },
          }) + '\n');
        }
        // Intentionally never finish prompt so lease drift must abort it.
      });
      return guestProc;
    },
  });

  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: 'D:\\AI\\1000' } });
  const sid = sent.find((m) => m.id === 2).result.sessionId;

  await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: sid, prompt: [{ type: 'text', text: 'Long running turn' }] },
  });

  const promptErr = sent.find((m) => m.id === 3).error;
  assert.ok(promptErr);
  assert.equal(promptErr.code, -32603);
  assert.equal(promptErr.data._meta.cindy.kind, 'action-required');
  assert.equal(guestProc.killed, true);
  assert.equal(server.getSessionCount(), 0);
});

test('session/resume validates sessionId strictly and shutdown during inspect never spawns orphan guest', async () => {
  const sent = [];
  let spawnCount = 0;
  let resolveInspect;

  const server = createAcpServer({
    sendLine: (m) => sent.push(m),
    log: () => {},
    readState: () => ({ customCagePath: null, boundAccountId: null }),
    touchActivity: () => {},
    liveInspectCage: () => new Promise((resolve) => { resolveInspect = resolve; }),
    resolveSharedCwd: (cwd) => ({
      hostRoot: 'D:\\AI\\1000',
      guestRoot: '/d/AI/1000',
      hostCwd: cwd,
      guestCwd: '/d/AI/1000',
    }),
    spawnGuest: () => {
      spawnCount += 1;
      return createFakeGuest();
    },
  });

  // Invalid / CLI-flag resume sessionId rejected with -32602
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/resume',
    params: { cwd: 'D:\\AI\\1000', sessionId: '--dangerously-skip-permissions' },
  });
  assert.equal(sent.find((m) => m.id === 1).error.code, -32602);
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/resume',
    params: { cwd: 'D:\\AI\\1000', sessionId: '' },
  });
  assert.equal(sent.find((m) => m.id === 2).error.code, -32602);

  // Start session/new, trigger shutdown while inspect is in-flight -> must NOT spawn guest
  const startPromise = server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/new',
    params: { cwd: 'D:\\AI\\1000' },
  });
  server.shutdown();
  resolveInspect(makeAdmission());
  await startPromise;
  assert.equal(spawnCount, 0);
  assert.equal(sent.find((m) => m.id === 3).error.code, -32603);
});

test('classifyClaudeError maps usage-limit, auth-required, overloaded, and network-error', () => {
  assert.equal(classifyClaudeError('You have hit your usage limit (429)', 'opus').data._meta.cindy.kind, 'usage-limit');
  const auth = classifyClaudeError('Not logged in: OAuth token expired');
  assert.equal(auth.code, -32000);
  assert.equal(auth.data._meta.cindy.kind, 'auth-required');
  assert.equal(classifyClaudeError('529 overloaded').data._meta.cindy.kind, 'overloaded');
  assert.equal(classifyClaudeError('fetch failed ECONNREFUSED').data._meta.cindy.kind, 'network-error');
});

test('ACP streaming remaps split guest paths without duplication and flushes buffered roots before tool_call and result', async () => {
  const sent = [];
  let turnCount = 0;

  const server = createAcpServer({
    sendLine: (m) => sent.push(m),
    log: () => {},
    readState: () => ({ customCagePath: null, boundAccountId: null }),
    touchActivity: () => {},
    liveInspectCage: async () => makeAdmission(),
    resolveSharedCwd: (cwd) => ({
      hostRoot: 'D:\\AI\\1000',
      guestRoot: '/d/AI/1000',
      hostCwd: cwd,
      guestCwd: '/d/AI/1000',
    }),
    spawnGuest: () => createFakeGuest((msg, proc) => {
      if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
        proc.stdout.write(JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: msg.request_id, response: { models: [] } },
        }) + '\n');
        return;
      }
      if (msg.type !== 'user') return;
      turnCount += 1;

      if (turnCount === 1) {
        // Turn 1: split root & subpath across text_delta chunks, followed by content_block_stop + full assistant
        proc.stdout.write(JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        }) + '\n');
        for (const text of ['`/d/AI/1', '000`, ', '`/d/AI/1000/hel', 'lo.txt`']) {
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
          }) + '\n');
        }
        proc.stdout.write(JSON.stringify({
          type: 'stream_event',
          event: { type: 'content_block_stop', index: 0 },
        }) + '\n');
        proc.stdout.write(JSON.stringify({
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: '`/d/AI/1000`, `/d/AI/1000/hello.txt`' }],
          },
        }) + '\n');
        proc.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: 'end_turn',
        }) + '\n');
      } else if (turnCount === 2) {
        // Turn 2: buffered guest root flushes BEFORE tool_call in assistant (with no content_block_stop),
        // and another buffered guest root flushes BEFORE result completes (with no content_block_stop).
        proc.stdout.write(JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_start', message: { usage: { input_tokens: 20 } } },
        }) + '\n');
        for (const text of ['Checking ', '/d/AI/1', '000']) {
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
          }) + '\n');
        }
        // Intentionally omit content_block_stop before assistant with tool_use
        proc.stdout.write(JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Checking /d/AI/1000' },
              { type: 'tool_use', id: 'tu-flush', name: 'Read', input: { file_path: '/d/AI/1000/hello.txt' } },
            ],
          },
        }) + '\n');
        proc.stdout.write(JSON.stringify({
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu-flush', content: 'ok' }],
          },
        }) + '\n');
        proc.stdout.write(JSON.stringify({
          type: 'stream_event',
          event: { type: 'message_start', message: { usage: { input_tokens: 30 } } },
        }) + '\n');
        for (const text of ['Done in /d/AI/1', '000']) {
          proc.stdout.write(JSON.stringify({
            type: 'stream_event',
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
          }) + '\n');
        }
        // Intentionally omit content_block_stop and assistant before result
        proc.stdout.write(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          stop_reason: 'end_turn',
        }) + '\n');
      }
    }),
  });

  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: 'D:\\AI\\1000' } });
  const sid = sent.find((m) => m.id === 2).result.sessionId;

  // Turn 1 assertions
  const startIdx1 = sent.length;
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: sid, prompt: [{ type: 'text', text: 'Show paths' }] },
  });
  const turn1Updates = sent
    .slice(startIdx1)
    .filter((m) => m.method === 'session/update')
    .map((m) => m.params.update);
  const turn1Text = turn1Updates
    .filter((u) => u.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.content.text)
    .join('');
  assert.equal(turn1Text, '`D:\\AI\\1000`, `D:\\AI\\1000\\hello.txt`');

  // Turn 2 assertions
  const startIdx2 = sent.length;
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: sid, prompt: [{ type: 'text', text: 'Check then finish' }] },
  });
  const turn2Updates = sent
    .slice(startIdx2)
    .filter((m) => m.method === 'session/update')
    .map((m) => m.params.update);

  const toolCallIdx = turn2Updates.findIndex((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tu-flush');
  assert.ok(toolCallIdx > 0, 'tool_call must appear after flushed pre-tool text');

  const preToolText = turn2Updates
    .slice(0, toolCallIdx)
    .filter((u) => u.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.content.text)
    .join('');
  assert.equal(preToolText, 'Checking D:\\AI\\1000');

  const toolResultIdx = turn2Updates.findIndex(
    (u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tu-flush',
  );
  assert.ok(toolResultIdx > toolCallIdx);

  const postToolText = turn2Updates
    .slice(toolResultIdx + 1)
    .filter((u) => u.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.content.text)
    .join('');
  assert.equal(postToolText, 'Done in D:\\AI\\1000');

  assert.equal(sent.find((m) => m.id === 4).result.stopReason, 'end_turn');
  server.shutdown();
});
