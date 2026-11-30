import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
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

const attachment = (directories: string[], log: string[], mountTimeoutMs = 2_000) =>
  new WorktreeAttachment({
    delta: new DeltaCli({ binary: join(import.meta.dirname, 'fixtures/fake-delta.mjs') }),
    threadId: 'thread_test_1',
    directories,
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
    const files = attachment([checkout()], log, 2_000);
    try {
      const attaching = files.attach();
      // Wait for the mount process to exist first, so signalling it is what stops it.
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('worktree-mount'));
      const outcomes = await attaching;
      assert.equal(outcomes[0]?.state, 'failed');
      assert.match(outcomes[0]?.reason ?? '', /did not become ready/);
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
    const files = attachment([checkout()], log, 5_000);
    try {
      const attaching = files.attach();
      // Stop while the mount is starting: after the mount process exists, before it is ready.
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('worktree-mount'));
      files.stop();

      const outcomes = await attaching;
      assert.equal(outcomes[0]?.reference, 'worktree_test_1', 'the attached worktree is still reported for a restart');
      assert.equal(outcomes[0]?.state, 'stopped');
      assert.equal(files.running, false);
      await waitFor(() => readIfExists(deltaLog), (text) => text.includes('mount-stopped'));
    } finally {
      files.stop();
    }
  });
});

test('a mount that fails says why, and does not wait out the timeout', async () => {
  const log: string[] = [];
  const deltaLog = join(mkdtempSync(join(tmpdir(), 'agy-delta-mount-')), 'delta.log');
  await withEnvironment({ FAKE_DELTA_MOUNT_FAIL: '1', FAKE_DELTA_LOG: deltaLog }, async () => {
    const files = attachment([checkout()], log, 20_000);
    const started = Date.now();
    try {
      const outcomes = await files.attach();
      assert.ok(Date.now() - started < 5_000, 'an exit is failure, not a reason to wait 20s');
      assert.equal(outcomes[0]?.state, 'failed');
      assert.match(outcomes[0]?.reason ?? '', /worktree_sync_failed: failed to watch mount directory: Permission denied/);
      assert.equal(files.running, false);
    } finally {
      files.stop();
    }
  });
});

test('a worktree Delta no longer knows is replaced instead of leaving the thread without files', async () => {
  const log: string[] = [];
  const deltaLog = join(mkdtempSync(join(tmpdir(), 'agy-delta-mount-')), 'delta.log');
  const repo = checkout();
  await withEnvironment(
    { FAKE_DELTA_STALE_REFERENCES: 'worktree_test_1', FAKE_DELTA_WORKTREE_SEED: '7', FAKE_DELTA_LOG: deltaLog },
    async () => {
      const files = attachment([repo], log);
      try {
        const outcomes = await files.attach([{ reference: 'worktree_test_1', directory: realpathSync(repo) }]);
        assert.equal(outcomes[0]?.state, 'mounted');
        assert.equal(outcomes[0]?.reference, 'worktree_test_8', 'a fresh reference replaces the stale one');
        assert.match(log.join('\n'), /no longer usable.*attaching .* again/);
        const deltaLog_text = readIfExists(deltaLog);
        assert.ok(deltaLog_text.includes('worktree-attach-failed worktree_test_1'), 'the stale reference was refused');
        assert.ok(deltaLog_text.includes('worktree-create'), 'a new worktree was created');
      } finally {
        files.stop();
      }
    },
  );
});

test('a folder that is not a checkout is reported as off next to the one that is', async () => {
  const log: string[] = [];
  const deltaLog = join(mkdtempSync(join(tmpdir(), 'agy-delta-mount-')), 'delta.log');
  const repo = checkout();
  const nested = mkdtempSync(join(tmpdir(), 'agy-delta-nested-'));
  await withEnvironment({ FAKE_DELTA_LOG: deltaLog }, async () => {
    const files = attachment([repo, nested], log);
    try {
      const outcomes = await files.attach();
      assert.equal(outcomes.length, 2);
      assert.equal(outcomes[0]?.state, 'mounted');
      assert.equal(outcomes[1]?.state, 'off', 'a folder that is not a checkout is reported, not ignored');
      assert.equal(outcomes[1]?.reason, 'not a Git checkout');
      const mounts = readIfExists(deltaLog).split('\n').filter((line) => line.startsWith('worktree-mount'));
      assert.equal(mounts.length, 1, 'one mount for one checkout');
    } finally {
      files.stop();
    }
  });
});
