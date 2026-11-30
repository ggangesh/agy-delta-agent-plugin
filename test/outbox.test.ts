import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppendChannelLike } from '../src/delta/cli.ts';
import { Outbox } from '../src/delta/outbox.ts';
import type { OutboxSnapshot, OutboxStore } from '../src/delta/outbox.ts';
import type { DeltaRecord, Receipt } from '../src/delta/records.ts';

class FakeStore implements OutboxStore {
  snapshot: OutboxSnapshot | null = null;
  saves = 0;

  load(): OutboxSnapshot | null {
    return this.snapshot;
  }

  save(snapshot: OutboxSnapshot): void {
    this.snapshot = structuredClone(snapshot);
    this.saves += 1;
  }
}

class FakeChannel implements AppendChannelLike {
  readonly written: DeltaRecord[] = [];
  closed = false;
  exitCode: number | null = null;

  write(record: DeltaRecord): void {
    this.written.push(record);
  }

  close(): void {
    this.closed = true;
  }
}

interface Handlers {
  onReceipt(receipt: Receipt): void;
  onExit(code: number | null): void;
}

const harness = (seed?: OutboxSnapshot) => {
  const store = new FakeStore();
  if (seed) store.snapshot = seed;
  const channels: Array<{ channel: FakeChannel; handlers: Handlers }> = [];
  const outbox = new Outbox({
    store,
    attach: (handlers) => {
      const channel = new FakeChannel();
      channels.push({ channel, handlers });
      return channel;
    },
    schedule: (run) => {
      queueMicrotask(run);
      return null;
    },
  });
  return { outbox, store, channels };
};

const recorded = (sequence: number, nextSequence: number): Receipt => ({
  operation: 'appended',
  sequence,
  next_sequence: nextSequence,
  duplicate: false,
  disposition: 'recorded',
});

const agentMessage = (text: string) =>
  ({ sessionUpdate: 'agent_message' as const, messageId: 'm1', content: [{ type: 'text' as const, text }] });

test('assigns sequences from 1 and sends each record once', () => {
  const { outbox, channels } = harness();
  assert.equal(outbox.append(agentMessage('a'), { kind: 'none' }), 1);
  assert.equal(outbox.append(agentMessage('b'), { kind: 'none' }), 2);
  assert.deepEqual(channels[0]?.channel.written.map((record) => record.sequence), [1, 2]);
  assert.equal(outbox.pending, 2);
});

test('the record that opens a turn carries its own sequence as turnSequence', () => {
  const { outbox, channels } = harness();
  const sequence = outbox.append({ sessionUpdate: 'state_update', state: 'running' }, { kind: 'start' });
  const record = channels[0]?.channel.written[0];
  assert.equal(record?.turnSequence, sequence);
});

test('session-scoped records carry no turnSequence', () => {
  const { outbox, channels } = harness();
  outbox.append({ sessionUpdate: 'session_info_update', title: 'T' }, { kind: 'none' });
  assert.equal('turnSequence' in (channels[0]?.channel.written[0] ?? {}), false);
});

test('a recorded receipt clears the record and follows next_sequence', () => {
  const { outbox, channels } = harness();
  outbox.append(agentMessage('a'), { kind: 'none' });
  channels[0]?.handlers.onReceipt(recorded(1, 2));
  assert.equal(outbox.pending, 0);
  assert.equal(outbox.nextSequence, 2);
});

test('a duplicate receipt clears the record: resending is safe', () => {
  const { outbox, channels } = harness();
  outbox.append(agentMessage('a'), { kind: 'none' });
  channels[0]?.handlers.onReceipt({ sequence: 1, next_sequence: 2, duplicate: true, disposition: 'duplicate' });
  assert.equal(outbox.pending, 0);
});

test('a fenced record is dropped without retry: the turn was taken over', () => {
  const { outbox, channels } = harness();
  outbox.append(agentMessage('late'), { kind: 'in', turnSequence: 1 });
  channels[0]?.handlers.onReceipt({ sequence: 1, next_sequence: 2, disposition: 'fenced' });
  assert.equal(outbox.pending, 0);
  assert.equal(outbox.nextSequence, 2);
});

test('a rejected record is discarded and the rest are resent at their own sequences', () => {
  const { outbox, store, channels } = harness();
  outbox.append(agentMessage('one'), { kind: 'none' });
  outbox.append({ sessionUpdate: 'usage_update' } as never, { kind: 'none' });
  outbox.append(agentMessage('three'), { kind: 'none' });

  const first = channels[0];
  assert.ok(first);
  first.handlers.onReceipt(recorded(1, 2));
  first.handlers.onReceipt({ error: { code: 'invalid_record', retryable: false, message: 'unsupported ACP update' } });

  assert.equal(store.snapshot?.discarded.length, 1);
  assert.equal(store.snapshot?.discarded[0]?.sequence, 2);
  assert.deepEqual(store.snapshot?.queue.map((record) => record.sequence), [3]);

  return Promise.resolve().then(() => {
    const second = channels[1];
    assert.ok(second, 'the append process is restarted');
    assert.deepEqual(second.channel.written.map((record) => record.sequence), [3]);
  });
});

test('a dead append process is restarted and the queue resent', async () => {
  const { outbox, channels } = harness();
  outbox.append(agentMessage('a'), { kind: 'none' });
  channels[0]?.handlers.onExit(1);
  await Promise.resolve();
  assert.equal(channels.length, 2);
  assert.deepEqual(channels[1]?.channel.written.map((record) => record.sequence), [1]);
});

test('state saved by a previous run is resumed', () => {
  const seed: OutboxSnapshot = {
    nextSequence: 4,
    queue: [{ schemaVersion: 1, sequence: 4, update: agentMessage('queued') }],
    discarded: [],
  };
  const { outbox, channels } = harness(seed);
  assert.equal(outbox.nextSequence, 4);
  outbox.flush();
  assert.deepEqual(channels[0]?.channel.written.map((record) => record.sequence), [4]);
});

test('a retryable error does not drop the record', async () => {
  const { outbox, store, channels } = harness();
  outbox.append(agentMessage('a'), { kind: 'none' });
  channels[0]?.handlers.onReceipt({ error: { code: 'unavailable', retryable: true, retry_after_ms: 10 } });
  await Promise.resolve();
  assert.deepEqual(store.snapshot?.queue.map((record) => record.sequence), [1]);
  assert.deepEqual(store.snapshot?.discarded, []);
});
