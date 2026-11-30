import test from 'node:test';
import assert from 'node:assert/strict';
import { startProxy, waitFor } from './support/harness.ts';

test('someone taking the turn over cancels the running AGY turn', async () => {
  // The fake AGY holds the turn open, and the fake watch reports the takeover shortly after the
  // prompt starts, which is what Delta's Stop button does to a real thread.
  const harness = await startProxy({ FAKE_AGY_SLOW_MS: '4000', FAKE_DELTA_SUPERSEDE_AFTER_MS: '300' });
  try {
    await harness.peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'test-editor', version: '0.0.0' },
    });
    const session = (await harness.peer.request('session/new', { cwd: '/tmp', mcpServers: [] })) as Record<string, unknown>;
    const result = (await harness.peer.request('session/prompt', {
      sessionId: session['sessionId'],
      prompt: [{ type: 'text', text: 'a long job' }],
    })) as Record<string, unknown>;

    assert.equal(result['stopReason'], 'cancelled');

    const agyLog = await waitFor(harness.readAgxLog, (lines) => lines.some((line) => line.startsWith('cancel')));
    assert.ok(agyLog.includes('cancel openTurn=true'), agyLog.join('\n'));

    const records = await waitFor(harness.readRecords, (value) => value.length >= 2);
    const states = records.filter((record) => record.update.sessionUpdate === 'state_update');
    assert.equal(states.length, 1, 'an abandoned turn writes running only, never a late idle');
    const running = states[0];
    if (running?.update.sessionUpdate === 'state_update') assert.equal(running.update.state, 'running');
    assert.equal(
      records.some((record) => record.update.sessionUpdate === 'agent_message'),
      false,
      'late output from the taken-over turn is dropped',
    );
  } finally {
    await harness.stop();
  }
});
