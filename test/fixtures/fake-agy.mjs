#!/usr/bin/env node
// A scripted `agy acp` for tests: same handshake, deterministic updates, no network.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (line) => {
  const path = process.env['FAKE_AGY_LOG'];
  if (path) appendFileSync(path, `${line}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

const sessionId = 'fake-agy-session-1';
const slowMs = Number(process.env['FAKE_AGY_SLOW_MS'] ?? '0');
let pendingPromptId = null;

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const { id, method, params } = message;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
          promptCapabilities: { image: true },
        },
        agentInfo: { name: 'Fake AGY', version: '0.0.1' },
        authMethods: [],
      },
    });
    return;
  }

  if (method === 'session/new') {
    log(`session/new ${JSON.stringify(params)}`);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        models: { availableModels: [{ modelId: 'fake', name: 'Fake' }], currentModelId: 'fake' },
        modes: { currentModeId: 'default', availableModes: [] },
      },
    });
    return;
  }

  if (method === 'session/prompt') {
    const text = (params?.prompt ?? [])
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .join(' ');
    log(`prompt ${text}`);
    pendingPromptId = id;
    const finish = () => {
      // A cancelled turn must not keep going.
      if (pendingPromptId !== id) return;
      pendingPromptId = null;
      const update = (payload) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: payload } });
      update({ sessionUpdate: 'session_info_update', title: 'Fake title' });
      // AGY may switch models mid-session; the editor sees it, Delta has no record for it.
      update({ sessionUpdate: 'current_model_update', modelId: 'fake-switched' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'echo hi', kind: 'execute', status: 'in_progress' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', rawOutput: { output: 'hi' } });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    };
    if (slowMs > 0) setTimeout(finish, slowMs);
    else finish();
    return;
  }

  if (method === 'session/cancel') {
    log(`cancel openTurn=${pendingPromptId !== null}`);
    if (pendingPromptId !== null) {
      const cancelled = pendingPromptId;
      pendingPromptId = null;
      send({ jsonrpc: '2.0', id: cancelled, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
});
