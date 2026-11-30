import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, waitFor } from './support/harness.ts';
import type { Harness } from './support/harness.ts';

const makeRepo = (prefix: string): string => {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'init'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/repo.git'], { cwd: repo });
  return repo;
};

const openSession = async (harness: Harness, cwd: string): Promise<string> => {
  await harness.peer.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'test-editor', version: '0.0.0' },
  });
  const session = (await harness.peer.request('session/new', { cwd, mcpServers: [] })) as Record<string, unknown>;
  return String(session['sessionId']);
};

const deltaStatus = async (harness: Harness, sessionId: string): Promise<string> => {
  await harness.peer.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '/delta status' }],
  });
  const update = harness.updates.at(-1)?.['update'] as Record<string, unknown>;
  return String((update['content'] as Record<string, unknown>)['text']);
};

test('attaches and mounts the session checkout, and stops the mount on exit', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'agy-delta-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'init'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/repo.git'], { cwd: repo });

  const harness = await startProxy({}, { cwd: repo });
  try {
    await harness.peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'test-editor', version: '0.0.0' },
    });
    const session = (await harness.peer.request('session/new', { cwd: repo, mcpServers: [] })) as Record<string, unknown>;
    const log = await waitFor(harness.readDeltaLog, (lines) => lines.some((line) => line.startsWith('worktree-mount')));
    assert.ok(
      log.some((line) => line.startsWith('worktree-create')),
      'a worktree identity is created for the checkout',
    );
    assert.ok(
      log.includes('worktree-attach worktree_test_1 --thread thread_test_1'),
      'the worktree is attached to the session thread',
    );
    assert.ok(
      log.some((line) => line.startsWith('worktree-mount worktree_test_1 ') && line.endsWith('--existing-checkout')),
      'the existing checkout is mounted, not imported',
    );

    const state = await waitFor(
      () => JSON.parse(readFileSync(harness.statePath, 'utf8')) as { worktrees?: Array<{ reference: string; directory: string }> },
      (value) => (value.worktrees?.length ?? 0) > 0,
    );
    assert.equal(state.worktrees?.[0]?.reference, 'worktree_test_1');
    // `git rev-parse` resolves symlinks, so compare real paths (/var -> /private/var on macOS).
    assert.equal(state.worktrees?.[0]?.directory, realpathSync(repo));

    const status = (await harness.peer.request('session/prompt', {
      sessionId: session['sessionId'],
      prompt: [{ type: 'text', text: '/delta status' }],
    })) as Record<string, unknown>;
    assert.equal(status['stopReason'], 'end_turn');
    const notice = harness.updates.at(-1)?.['update'] as Record<string, unknown>;
    assert.match(String((notice['content'] as Record<string, unknown>)['text']), /files {6}mounted \(worktree_test_1\)/);
  } finally {
    await harness.stop();
  }
});

test('records the conversation without files when the folder is not a Git checkout', async () => {
  const harness = await startProxy();
  try {
    await harness.peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'test-editor', version: '0.0.0' },
    });
    await harness.peer.request('session/new', { cwd: '/tmp', mcpServers: [] });
    await waitFor(harness.readDeltaLog, (lines) => lines.some((line) => line.startsWith('invoke thread watch')));
    const log = harness.readDeltaLog();
    assert.equal(
      log.some((line) => line.startsWith('worktree-')),
      false,
      'no worktree commands run for a folder that is not a checkout',
    );
  } finally {
    await harness.stop();
  }
});

test('a second checkout is shared when the workspace spans repositories', async () => {
  const primary = makeRepo('agy-delta-repo-a-');
  const secondary = makeRepo('agy-delta-repo-b-');
  const harness = await startProxy({}, { cwd: primary, args: ['--checkout', secondary] });
  try {
    const sessionId = await openSession(harness, primary);
    await waitFor(
      harness.readDeltaLog,
      (lines) => lines.filter((line) => line.startsWith('worktree-mount')).length === 2,
    );
    const state = await waitFor(
      () => JSON.parse(readFileSync(harness.statePath, 'utf8')) as { worktrees?: Array<{ reference: string; directory: string }> },
      (value) => (value.worktrees?.length ?? 0) === 2,
    );
    assert.deepEqual(
      (state.worktrees ?? []).map((entry) => entry.directory).sort(),
      [realpathSync(primary), realpathSync(secondary)].sort(),
      'both repositories are remembered for a restart',
    );
    const status = await deltaStatus(harness, sessionId);
    assert.equal(
      (status.match(/^files /gm) ?? []).length,
      2,
      `one status line per checkout:\n${status}`,
    );
    assert.match(status, /mounted \(worktree_test_1\) .*agy-delta-repo-a/);
    assert.match(status, /mounted \(worktree_test_2\) .*agy-delta-repo-b/);
  } finally {
    await harness.stop();
  }
});

test('a checkout that cannot be mounted says why in /delta status', async () => {
  const repo = makeRepo('agy-delta-repo-');
  const harness = await startProxy({ FAKE_DELTA_MOUNT_FAIL: '1' }, { cwd: repo });
  try {
    const sessionId = await openSession(harness, repo);
    await waitFor(harness.readDeltaLog, (lines) => lines.some((line) => line.startsWith('worktree-mount')));
    const status = await deltaStatus(harness, sessionId);
    assert.match(status, /files {6}failed/, `the failure is on the status line:\n${status}`);
    assert.match(status, /worktree_sync_failed/);
    assert.match(status, /Permission denied/);
  } finally {
    await harness.stop();
  }
});
