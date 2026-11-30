import test from 'node:test';
import assert from 'node:assert/strict';
import type { DeltaUpdate, ToolCallUpdate } from '../src/delta/records.ts';
import { TurnRecorder } from '../src/translate/updates.ts';
import type { RecordSink, TurnWrite } from '../src/translate/updates.ts';

interface Write {
  sequence: number;
  update: DeltaUpdate;
  turn: TurnWrite;
}

const harness = () => {
  const writes: Write[] = [];
  let counter = 0;
  const sink: RecordSink = {
    append(update, turn) {
      counter += 1;
      writes.push({ sequence: counter, update, turn });
      return counter;
    },
  };
  // A long interval keeps the timer out of the way; tests call flush() explicitly.
  const recorder = new TurnRecorder({ sink, sessionId: 'sess-1', flushIntervalMs: 60_000 });
  return { recorder, writes };
};

const chunk = (text: string, kind = 'agent_message_chunk') => ({ sessionUpdate: kind, content: { type: 'text', text } });

const messagesOf = (writes: Write[], variant: string) =>
  writes.filter((write) => write.update.sessionUpdate === variant);

test('accumulates chunks into one upsert carrying the full text', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'do it' }]);
  recorder.handleUpdate(chunk('Hel'));
  recorder.handleUpdate(chunk('lo'));
  recorder.flush();

  const messages = messagesOf(writes, 'agent_message');
  assert.equal(messages.length, 1);
  const update = messages[0]?.update;
  assert.equal(update?.sessionUpdate, 'agent_message');
  if (update?.sessionUpdate === 'agent_message') {
    assert.deepEqual(update.content, [{ type: 'text', text: 'Hello' }]);
    assert.match(update.messageId, /^agy:sess-1:agent_message:\d+$/);
  }
});

test('keeps a second message distinct once a tool call interrupts the stream', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'do it' }]);
  recorder.handleUpdate(chunk('before'));
  recorder.handleUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'echo', kind: 'execute', status: 'in_progress' });
  recorder.handleUpdate(chunk('after'));
  recorder.flush();

  const messages = messagesOf(writes, 'agent_message');
  assert.equal(messages.length, 2);
  const ids = messages.map((write) => (write.update.sessionUpdate === 'agent_message' ? write.update.messageId : ''));
  assert.notEqual(ids[0], ids[1]);
  // The tool call is flushed between them, in order.
  const order = writes.map((write) => write.update.sessionUpdate);
  assert.deepEqual(order, ['state_update', 'user_message', 'agent_message', 'tool_call_update', 'agent_message']);
});

test('opens a turn with running and the user message, and keeps the turn sequence', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'hello' }]);
  recorder.handleUpdate(chunk('hi'));
  recorder.flush();
  recorder.turnEnded('end_turn');

  const [running, user] = writes;
  assert.equal(running?.turn.kind, 'start');
  assert.equal(running?.update.sessionUpdate, 'state_update');
  assert.equal(user?.update.sessionUpdate, 'user_message');
  assert.deepEqual(user?.turn, { kind: 'in', turnSequence: running?.sequence });

  const message = messagesOf(writes, 'agent_message')[0];
  assert.deepEqual(message?.turn, { kind: 'in', turnSequence: running?.sequence });

  const idle = writes.at(-1);
  assert.equal(idle?.update.sessionUpdate, 'state_update');
  if (idle?.update.sessionUpdate === 'state_update') assert.equal(idle.update.state, 'idle');
  assert.deepEqual(idle?.turn, { kind: 'in', turnSequence: running?.sequence });
});

test('each turn gets its own turn sequence', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'one' }]);
  recorder.turnEnded('end_turn');
  recorder.turnStarted([{ type: 'text', text: 'two' }]);
  recorder.turnEnded('end_turn');

  const turnSequences = writes
    .filter((write) => write.turn.kind === 'start')
    .map((write) => write.sequence);
  assert.equal(turnSequences.length, 2);
  assert.notDeepEqual(turnSequences[0], turnSequences[1]);
  const secondTurnContent = writes.filter((write) => write.turn.kind === 'in' && write.turn.turnSequence === turnSequences[1]);
  assert.ok(secondTurnContent.length >= 2);
});

test('session_info_update is session-scoped: Delta rejects a turn sequence on it', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'title me' }]);
  recorder.handleUpdate({ sessionUpdate: 'session_info_update', title: 'Probe title' });

  const info = messagesOf(writes, 'session_info_update')[0];
  assert.deepEqual(info?.turn, { kind: 'none' });
  if (info?.update.sessionUpdate === 'session_info_update') assert.equal(info.update.title, 'Probe title');
});

test('tool calls map onto tool_call_update with the fields Delta accepts', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'run it' }]);
  recorder.handleUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'call_9',
    title: 'echo hi',
    kind: 'execute',
    status: 'in_progress',
    locations: [{ path: '/tmp/x' }],
    rawInput: { CommandLine: 'echo hi' },
  });

  const update = messagesOf(writes, 'tool_call_update')[0]?.update as ToolCallUpdate | undefined;
  assert.equal(update?.toolCallId, 'call_9');
  assert.equal(update?.title, 'echo hi');
  assert.equal(update?.kind, 'execute');
  assert.equal(update?.status, 'in_progress');
  assert.deepEqual(update?.rawInput, { CommandLine: 'echo hi' });
});

test('a tool call outside a turn is recorded as history, not as turn content', () => {
  const { recorder, writes } = harness();
  recorder.handleUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call_2', status: 'completed' });
  assert.deepEqual(writes[0]?.turn, { kind: 'none' });
});

test('drops updates Delta cannot store', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'x' }]);
  const before = writes.length;
  recorder.handleUpdate({ sessionUpdate: 'usage_update', used: 1, size: 2 });
  recorder.handleUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [] });
  recorder.handleUpdate({ sessionUpdate: 'plan', entries: [] });
  recorder.handleUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'default' });
  recorder.handleUpdate({ sessionUpdate: 'config_option_update', configOptions: [] });
  recorder.handleUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } });
  recorder.flush();
  assert.equal(writes.length, before);
});

test('a prompt arriving mid-turn closes the previous turn first', () => {
  const { recorder, writes } = harness();
  recorder.turnStarted([{ type: 'text', text: 'one' }]);
  recorder.turnStarted([{ type: 'text', text: 'two' }]);

  const idle = writes.filter((write) => write.update.sessionUpdate === 'state_update' && write.update.state === 'idle');
  assert.equal(idle.length, 1);
  const starts = writes.filter((write) => write.turn.kind === 'start');
  assert.equal(starts.length, 2);
});
