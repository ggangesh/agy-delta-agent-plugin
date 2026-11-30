import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, waitFor } from './support/harness.ts';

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
      () => JSON.parse(readFileSync(harness.statePath, 'utf8')) as { worktree?: { reference: string; directory: string } },
      (value) => value.worktree !== undefined,
    );
    assert.equal(state.worktree?.reference, 'worktree_test_1');
    // `git rev-parse` resolves symlinks, so compare real paths (/var -> /private/var on macOS).
    assert.equal(state.worktree?.directory, realpathSync(repo));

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
