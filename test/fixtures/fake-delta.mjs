#!/usr/bin/env node
// A scripted `delta` CLI for tests: same commands, same JSON shapes, no app or network.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2).filter((argument) => argument !== '--json');
const command = args.join(' ');
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const log = (line) => {
  const path = process.env['FAKE_DELTA_LOG'];
  if (path) appendFileSync(path, `${line}\n`);
};
const flag = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

log(`invoke ${command}`);

// Registered before anything else so a mount that is signalled during startup still says so.
if (command.startsWith('worktree mount')) {
  process.on('SIGTERM', () => {
    log('mount-stopped');
    process.exit(0);
  });
}

if (command.startsWith('org current')) {
  out({ operation: 'current', organization: { id: 'org_test', name: 'Test Org', current: true } });
} else if (command.startsWith('org list')) {
  out({ operation: 'listed', organizations: [{ id: 'org_test', name: 'Test Org', current: true }] });
} else if (command.startsWith('thread create')) {
  out({
    operation: 'created',
    thread_id: 'thread_test_1',
    url: 'https://delta.dev/join/thread_test_1',
    external_id: flag('--external-id'),
  });
} else if (command.startsWith('thread append')) {
  // Keep reading until stdin closes, reporting one receipt per record, like the real CLI.
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    const record = JSON.parse(line);
    log(`record ${JSON.stringify(record)}`);
    out({
      operation: 'appended',
      thread_id: 'thread_test_1',
      sequence: record.sequence,
      next_sequence: record.sequence + 1,
      duplicate: false,
      disposition: 'recorded',
      turn_sequence: record.turnSequence ?? null,
    });
  });
} else if (command.startsWith('thread share')) {
  out({ operation: 'shared', url: 'https://delta.dev/join/thread_test_1' });
} else if (command.startsWith('thread invite')) {
  out({ operation: 'invited', url: 'https://delta.dev/join/thread_test_1', results: [] });
} else if (command.startsWith('worktree create')) {
  log(`worktree-create ${args.slice(2).join(' ')}`);
  out({ operation: 'created', worktree_id: 'worktree_test_1', reference: 'worktree_test_1' });
} else if (command.startsWith('worktree attach')) {
  log(`worktree-attach ${args.slice(2).join(' ')}`);
  out({ operation: 'attached', reference: 'worktree_test_1', thread_id: 'thread_test_1' });
} else if (command.startsWith('worktree mount')) {
  log(`worktree-mount ${args.slice(2).join(' ')}`);
  // Tests steer the mount: a delayed readiness line, or none at all, exercises attach timeouts.
  if (process.env['FAKE_DELTA_MOUNT_NEVER_READY'] !== '1') {
    const delay = Number(process.env['FAKE_DELTA_MOUNT_DELAY_MS'] ?? '0');
    setTimeout(() => out({ operation: 'mounted', reference: 'worktree_test_1', directory: '/mount' }), delay);
  }
  setInterval(() => {}, 60_000);
} else if (command.startsWith('thread watch')) {
  // Same shape as the real CLI; tests control when a turn is taken over.
  out({ type: 'ready', thread_id: 'thread_test_1', producer: { source: 'agy-delta', external_id: 'x', next_sequence: 1, turn: null } });
  out({ type: 'live' });
  out({ type: 'turn', state: 'idle', turn_id: null, user: null });
  const supersedeAfter = Number(process.env['FAKE_DELTA_SUPERSEDE_AFTER_MS'] ?? '0');
  if (supersedeAfter > 0) {
    setTimeout(() => out({ type: 'producer.turn', sequence: 1, status: 'superseded' }), supersedeAfter);
  }
  setInterval(() => {}, 60_000);
} else if (command.startsWith('thread status')) {
  out({
    operation: 'status',
    thread_id: 'thread_test_1',
    url: 'https://delta.dev/join/thread_test_1',
    visibility: 'private',
    upload: { state: 'uploaded', error: null },
    producer: { next_sequence: 1 },
  });
} else if (command.startsWith('thread unshare') || command.startsWith('thread stop') || command.startsWith('thread delete')) {
  out({ operation: 'ok', thread_id: 'thread_test_1' });
} else if (command === '--version' || command === 'version') {
  process.stdout.write('delta 0.0.0-test\n');
} else {
  out({ operation: 'unknown', command });
}
