import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { startProxy, waitFor } from './support/harness.ts';

test('records a real turn into a Delta thread and answers /delta itself', async () => {
  const harness = await startProxy();
  try {
    const initialized = (await harness.peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'test-editor', version: '0.0.0' },
    })) as Record<string, unknown>;
    assert.deepEqual(initialized['agentInfo'], { name: 'Fake AGY', version: '0.0.1' });

    const session = (await harness.peer.request('session/new', { cwd: '/tmp', mcpServers: [] })) as Record<string, unknown>;
    const sessionId = session['sessionId'];
    assert.equal(sessionId, 'fake-agy-session-1');
    assert.ok(existsSync(harness.statePath), 'session state is saved next to the thread id');

    const result = (await harness.peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'run echo hi' }],
    })) as Record<string, unknown>;
    assert.equal(result['stopReason'], 'end_turn');

    // The editor still receives AGY's own stream, unchanged.
    const forwarded = harness.updates.map((params) => (params['update'] as Record<string, unknown>)['sessionUpdate']);
    assert.deepEqual(forwarded, [
      'session_info_update',
      'current_model_update',
      'agent_message_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
    ]);

    const records = await waitFor(harness.readRecords, (value) => value.length >= 7);
    assert.deepEqual(records.map((record) => record.sequence), [1, 2, 3, 4, 5, 6, 7]);

    const running = records[0];
    assert.equal(running?.update.sessionUpdate, 'state_update');
    assert.equal(running?.turnSequence, 1);
    if (running?.update.sessionUpdate === 'state_update') assert.equal(running.update.state, 'running');

    const sessionInfo = records.find((record) => record.update.sessionUpdate === 'session_info_update');
    assert.ok(sessionInfo);
    assert.equal('turnSequence' in (sessionInfo ?? {}), false, 'session_info_update must not carry a turn');

    const message = records.find((record) => record.update.sessionUpdate === 'agent_message');
    assert.ok(message);
    if (message?.update.sessionUpdate === 'agent_message') {
      assert.deepEqual(message.update.content, [{ type: 'text', text: 'Hello world' }]);
    }

    const toolCalls = records.filter((record) => record.update.sessionUpdate === 'tool_call_update');
    assert.equal(toolCalls.length, 2);
    assert.equal(toolCalls[1]?.update.sessionUpdate === 'tool_call_update' ? toolCalls[1].update.status : '', 'completed');

    const idle = records.at(-1);
    assert.equal(idle?.update.sessionUpdate, 'state_update');
    if (idle?.update.sessionUpdate === 'state_update') assert.equal(idle.update.state, 'idle');
    assert.equal(idle?.turnSequence, 1);

    // `/delta` is answered by the proxy: a notice, no prompt forwarded to the agent.
    const before = harness.updates.length;
    const command = (await harness.peer.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '/delta status' }],
    })) as Record<string, unknown>;
    assert.equal(command['stopReason'], 'end_turn');
    await waitFor(() => harness.updates.length, (count) => count > before);
    const notice = harness.updates.at(-1)?.['update'] as Record<string, unknown>;
    assert.equal(notice['sessionUpdate'], 'agent_message_chunk');
    const noticeText = String((notice['content'] as Record<string, unknown>)['text']);
    assert.match(noticeText, /thread_test_1/);
    // Delta cannot store a producer's model: no record field carries one, and
    // `thread create --model` is rejected together with `--source`. So the model AGY reports is
    // surfaced here instead.
    assert.match(noticeText, /model {6}fake-switched/);
    assert.deepEqual(harness.readAgxLog(), ['session/new {"cwd":"/tmp","mcpServers":[]}', 'prompt run echo hi']);
  } finally {
    await harness.stop();
  }
});
