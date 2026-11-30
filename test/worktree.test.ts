import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeltaCli } from '../src/delta/cli.ts';
import { WorktreeAttachment } from '../src/delta/worktree.ts';
import { waitFor } from './support/harness.ts';

const checkout = (): string => {
  const repo = mkdtempSync(join(tmpdir(), 'agy-delta-wt-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=T', 'commit', '--allow-empty', '-qm', 'init'], {
    cwd: repo,
  });
  return repo;
};

const withEnvironment = async (env: Record<string, string>, run: () => Promise<void>): Promise<void> => {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const attachment = (directory: string, log: string[], mountTimeoutMs = 2_000) =>
  new WorktreeAttachment({
    delta: new DeltaCli({ binary: join(import.meta.dirname, 'fixtures/fake-delta.mjs') }),
    threadId: 'thread_test_1',
    directory,
    mountTimeoutMs,
    log: (message) => log.push(message),
  });

const readIfExists = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

test('a mount that never becomes ready is stopped instead of left running', async () => {
  const log: string[] = [];
  const deltaLog = join(mkdtempSync(join(tmpdir(), 'agy-delta-mount-')), 'delta.log');
  await withEnvironment({ FAKE_DELTA_MOUNT_NEVER_READY: '1', FAKE_DELTA_LOG: deltaLog }, async () => {
    const files = attachment(checkout(), log, 2_000);
    try {
      const attaching = files.attach();
      // Wait for the mount process to exist first, so signalling it is what stops it.
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('worktree-mount'));
      assert.equal(await attaching, null, 'a mount that never becomes ready fails the attach');
      assert.equal(files.state, 'failed');
      assert.equal(files.running, false, 'the mount process is not left running');
      assert.match(log.join('\n'), /did not become ready/);
      // The fake logs when it is signalled, which is the proof the process is gone.
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('mount-stopped'));
    } finally {
      files.stop();
    }
  });
});

test('a session that ends while the checkout is mounting stops that mount', async () => {
  const log: string[] = [];
  const deltaLog = join(mkdtempSync(join(tmpdir(), 'agy-delta-mount-')), 'delta.log');
  await withEnvironment({ FAKE_DELTA_MOUNT_DELAY_MS: '400', FAKE_DELTA_LOG: deltaLog }, async () => {
    const files = attachment(checkout(), log, 5_000);
    try {
      const attaching = files.attach();
      // Stop while the mount is starting: after the mount process exists, before it is ready.
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('worktree-mount'));
      files.stop();

      assert.equal(await attaching, 'worktree_test_1', 'the attached worktree is still reported for a restart');
      assert.equal(files.state, 'stopped');
      assert.equal(files.running, false);
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('mount-stopped'));
    } finally {
      files.stop();
    }
  });
});
