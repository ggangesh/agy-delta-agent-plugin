import test from 'node:test';
import assert from 'node:assert/strict';
import type { DeltaCli } from '../src/delta/cli.ts';
import { ThreadWatcher } from '../src/delta/watch.ts';

interface StubStream {
  onStderr?: (message: string) => void;
  end: (code: number | null) => void;
  stopped: boolean;
}

/** A `delta` that hands out watch streams the test ends by hand. */
const stubDelta = () => {
  const streams: StubStream[] = [];
  const delta = {
    stream: (_args: string[], _onLine: (line: string) => void, onStderr?: (message: string) => void) => {
      let exit: (code: number | null) => void = () => {};
      const exited = new Promise<number | null>((resolve) => {
        exit = resolve;
      });
      const stream: StubStream = {
        ...(onStderr ? { onStderr } : {}),
        end: (code) => exit(code),
        stopped: false,
      };
      streams.push(stream);
      return {
        stop: () => {
          stream.stopped = true;
        },
        exited,
      };
    },
  };
  return { delta: delta as unknown as DeltaCli, streams };
};

test('a watch that keeps failing backs off instead of reconnecting every second', async () => {
  const { delta, streams } = stubDelta();
  const delays: number[] = [];
  const pending: Array<() => void> = [];
  const watcher = new ThreadWatcher({
    delta,
    threadId: 'thread_test_1',
    source: 'agy-delta',
    externalId: 'x',
    onEvent: () => {},
    restartDelaysMs: [10, 20, 40],
    healthyAfterMs: 60_000,
    schedule: (run, delayMs) => {
      delays.push(delayMs);
      pending.push(run);
      return delays.length;
    },
    cancelScheduled: () => {},
  });
  watcher.start();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    // The stream dies; the watcher schedules a restart, which the test runs instead of waiting.
    streams.at(-1)?.end(1);
    await new Promise((resolve) => setImmediate(resolve));
    const scheduled = pending.shift();
    assert.ok(scheduled, `restart ${attempt} was scheduled`);
    scheduled();
  }
  assert.deepEqual(delays, [10, 20, 40, 40], 'the longest delay is reused once it is reached');
  watcher.stop();
});

test('a connection the CLI cannot make is reported as Delta being unavailable', () => {
  const unavailable: string[] = [];
  const { delta, streams } = stubDelta();
  const watcher = new ThreadWatcher({
    delta,
    threadId: 'thread_test_1',
    source: 'agy-delta',
    externalId: 'x',
    onEvent: () => {},
    onUnavailable: (reason) => unavailable.push(reason),
    log: () => {},
    schedule: () => 1,
  });
  watcher.start();
  streams[0]?.onStderr?.('delta: cannot contact Delta app at /tmp/delta.sock');
  assert.deepEqual(unavailable, ['cannot contact delta app']);
  watcher.stop();
});

test('an ordinary stderr line is not reported as unavailability', () => {
  const unavailable: string[] = [];
  const { delta, streams } = stubDelta();
  const watcher = new ThreadWatcher({
    delta,
    threadId: 'thread_test_1',
    source: 'agy-delta',
    externalId: 'x',
    onEvent: () => {},
    onUnavailable: (reason) => unavailable.push(reason),
    log: () => {},
    schedule: () => 1,
  });
  watcher.start();
  streams[0]?.onStderr?.('thread watch: reconnecting');
  assert.deepEqual(unavailable, []);
  watcher.stop();
});
