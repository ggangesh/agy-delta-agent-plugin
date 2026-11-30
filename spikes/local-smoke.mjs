#!/usr/bin/env node
//
// Drives the installed `agy-delta acp` exactly as an editor does, with the real `agy` and `delta`.
//
//   npm run smoke              # one real turn, then delete the thread it created
//   npm run smoke -- --keep    # keep the thread and print the id to inspect
//
// This is the end-to-end check that fixtures cannot give you: a real AGY session, a real Delta
// thread, a real worktree mount and a real upload. It needs a logged-in `delta`, `agy` on PATH and
// a git checkout to run in; it never touches the state directory of your normal sessions.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const keep = process.argv.includes('--keep');
const binary = process.env['AGY_DELTA_BIN'] ?? 'agy-delta';
const prompt = 'Run the shell command `echo delta-local-smoke` with your shell tool, then reply with its output and nothing else.';

const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8' }).trim();

const directory = mkdtempSync(join(tmpdir(), 'agy-delta-smoke-'));
// Delta builds a worktree from HEAD, so the checkout needs one commit to attach files.
run('git', ['init', '-q'], directory);
writeFileSync(join(directory, 'README.md'), '# local smoke\n');
run('git', ['add', '.'], directory);
run('git', ['-c', 'user.email=smoke@example.com', '-c', 'user.name=Smoke', 'commit', '-qm', 'smoke'], directory);
try {
  run('git', ['remote', 'add', 'origin', 'https://github.com/ggangesh/agy-delta-agent-plugin.git'], directory);
} catch {
  // A remote is optional; without one Delta records the conversation and skips the files.
}

const child = spawn(binary, ['acp', '--cwd', directory], { cwd: directory, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write(chunk));

let nextId = 1;
let threadId = null;
const pending = new Map();
let buffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method === 'session/update') {
      const update = message.params?.update ?? {};
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        console.log(`[agent] ${update.content.text.trim()}`);
        const match = /thread\s+(\S+)/.exec(update.content.text);
        if (match) threadId = match[1];
      }
    } else if (message.method === 'session/request_permission') {
      // Nobody is here to answer, so deny: the smoke test never approves a tool on your behalf.
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } })}\n`);
    }
  }
});

const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 180_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${JSON.stringify(message.error)}`));
      else resolve(message.result);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

let exitCode = 0;
try {
  const agent = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'agy-delta smoke test', version: '0' },
  });
  console.log(`agent: ${agent.agentInfo?.name ?? '?'} ${agent.agentInfo?.version ?? ''}`.trim());

  const session = await request('session/new', { cwd: directory, mcpServers: [] });
  console.log(`session: ${session.sessionId}`);

  const turn = await request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: prompt }] });
  if (turn.stopReason !== 'end_turn') throw new Error(`the turn ended with ${turn.stopReason}`);

  await request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: '/delta status' }] });
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  exitCode = 1;
} finally {
  // Closing stdin is how an editor ends the session; it also exercises the outbox drain.
  child.stdin.end();
  const code = await Promise.race([
    new Promise((resolve) => child.on('close', resolve)),
    new Promise((resolve) => setTimeout(() => resolve('timed out'), 60_000)),
  ]);
  console.log(`proxy exit: ${code}`);
  if (code === 'timed out') exitCode = 1;
}

if (threadId === null) {
  console.error('no thread id was printed by /delta status');
  exitCode = 1;
} else if (keep) {
  console.log(`kept thread ${threadId}: delta thread show ${threadId}`);
} else {
  try {
    run('delta', ['--json', 'thread', 'delete', threadId, '--force'], directory);
    console.log(`deleted thread ${threadId}`);
  } catch (error) {
    console.error(`could not delete ${threadId}: ${error.message}`);
    exitCode = 1;
  }
}

rmSync(directory, { recursive: true, force: true });
process.exit(exitCode);
