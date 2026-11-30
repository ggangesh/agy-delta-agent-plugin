import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore, emptyOutbox } from '../src/state.ts';
import type { SessionFile } from '../src/state.ts';

const newStore = () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-delta-state-'));
  const logs: string[] = [];
  return { store: new SessionStore(directory, (message) => logs.push(message)), directory, logs };
};

const sessionFile = (): SessionFile => ({
  version: 1,
  source: 'agy-delta',
  externalId: 'session-1',
  threadId: 'thread_1',
  visibility: 'private',
  outbox: emptyOutbox(),
});

test('a session that was never saved loads as missing, not as broken', () => {
  const { store, logs } = newStore();
  assert.equal(store.load('agy-delta', 'session-1'), null);
  assert.deepEqual(logs, []);
});

test('saved state loads back with its outbox, and leaves no temporary file', () => {
  const { store, directory } = newStore();
  const file = sessionFile();
  file.outbox = { nextSequence: 3, queue: [], discarded: [] };
  store.save(file);
  const loaded = store.load('agy-delta', 'session-1');
  assert.equal(loaded?.threadId, 'thread_1');
  assert.equal(loaded?.outbox.nextSequence, 3);
  const leftovers = readdirSync(join(directory, 'agy-delta')).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('a corrupt state file is kept aside instead of silently starting a second thread', () => {
  const { store, directory, logs } = newStore();
  const path = store.pathFor('agy-delta', 'session-1');
  mkdirSync(join(directory, 'agy-delta'), { recursive: true });
  writeFileSync(path, '{"version": 1, "threadId": "thread_1"', 'utf8');

  assert.equal(store.load('agy-delta', 'session-1'), null);
  const kept = readdirSync(join(directory, 'agy-delta')).filter((name) => name.includes('.corrupt-'));
  assert.equal(kept.length, 1, 'the unusable file is preserved for recovery');
  assert.match(logs.join('\n'), /not valid JSON/);
});

test('a file that is present but is not a session is kept aside too', () => {
  const { store, directory, logs } = newStore();
  const path = store.pathFor('agy-delta', 'session-1');
  mkdirSync(join(directory, 'agy-delta'), { recursive: true });
  writeFileSync(path, '{"version": 1}', 'utf8');
  assert.equal(store.load('agy-delta', 'session-1'), null);
  assert.match(logs.join('\n'), /not a version 1 session file/);
});

test('state written by a newer version stops the session instead of duplicating a thread', () => {
  const { store, directory } = newStore();
  const path = store.pathFor('agy-delta', 'session-1');
  mkdirSync(join(directory, 'agy-delta'), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 2, threadId: 'thread_1' }), 'utf8');
  assert.throws(() => store.load('agy-delta', 'session-1'), /newer agy-delta/);
});

test('an unreadable state file is an error, not a new session', () => {
  const { store, directory } = newStore();
  // A directory where the state file should be: it exists, and it cannot be read.
  mkdirSync(store.pathFor('agy-delta', 'session-1'), { recursive: true });
  assert.ok(directory);
  assert.throws(() => store.load('agy-delta', 'session-1'), /cannot read session state/);
});
