import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeltaRecord } from '../../src/delta/records.ts';
import { JsonRpcPeer } from '../../src/jsonrpc.ts';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface Harness {
  peer: JsonRpcPeer;
  updates: Array<Record<string, unknown>>;
  readRecords(): DeltaRecord[];
  readAgxLog(): string[];
  /** Every command the scripted `delta` received, in order. */
  readDeltaLog(): string[];
  statePath: string;
  stop(): Promise<void>;
}

/**
 * Runs `agy-delta acp` the way an editor would, with scripted `agy` and `delta` binaries so the
 * test needs no account, no git remote and no model calls.
 */
export const startProxy = async (
  extraEnv: Record<string, string> = {},
  options: { cwd?: string; args?: string[]; stateDir?: string } = {},
): Promise<Harness> => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-delta-e2e-'));
  const sessionDirectory = options.cwd ?? directory;
  const deltaLog = join(directory, 'delta.log');
  const agyLog = join(directory, 'agy.log');
  const stateDir = options.stateDir ?? join(directory, 'state');
  const child = spawn(
    process.execPath,
    [join(repoRoot, 'src/cli.ts'), 'acp', '--cwd', sessionDirectory, ...(options.args ?? [])],
    {
    cwd: sessionDirectory,
    env: {
      ...process.env,
      AGY_DELTA_DELTA_BIN: join(repoRoot, 'test/fixtures/fake-delta.mjs'),
      AGY_DELTA_AGY_COMMAND: process.execPath,
      AGY_DELTA_AGY_ARGS: JSON.stringify([join(repoRoot, 'test/fixtures/fake-agy.mjs')]),
      AGY_DELTA_STATE_DIR: stateDir,
      FAKE_DELTA_LOG: deltaLog,
      FAKE_AGY_LOG: agyLog,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.setEncoding('utf8');
  const stderr: string[] = [];
  child.stderr.on('data', (chunk: string) => stderr.push(chunk));

  const peer = new JsonRpcPeer({ input: child.stdout, output: child.stdin, label: 'test editor' });
  const updates: Array<Record<string, unknown>> = [];
  peer.onNotification('session/update', (params) => {
    if (typeof params === 'object' && params !== null) updates.push(params as Record<string, unknown>);
  });

  const readLines = (path: string): string[] => {
    try {
      return readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0);
    } catch {
      return [];
    }
  };

  return {
    peer,
    updates,
    readRecords: () =>
      readLines(deltaLog)
        .filter((line) => line.startsWith('record '))
        .map((line) => JSON.parse(line.slice('record '.length)) as DeltaRecord),
    readAgxLog: () => readLines(agyLog),
    readDeltaLog: () => readLines(deltaLog),
    statePath: join(stateDir, 'agy-delta', 'fake-agy-session-1.json'),
    stop: async () => {
      peer.close();
      child.stdin.end();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3_000);
        child.on('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      assert.equal(stderr.join('').includes('Unhandled'), false);
    },
  };
};

export const waitFor = async <T>(read: () => T, done: (value: T) => boolean, timeoutMs = 5_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for the proxy');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
