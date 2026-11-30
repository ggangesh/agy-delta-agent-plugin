#!/usr/bin/env node
// Confirms what `delta thread append` accepts and how it reports receipts, so the plugin's record
// shapes come from evidence rather than from doc examples.
//
//   node spikes/delta-append-probe.mjs              # create, append, report, keep the thread
//   node spikes/delta-append-probe.mjs --delete     # also delete the probe thread afterwards
//
// It creates a PRIVATE thread with a recorded upload intent (the only way `append` is accepted for
// a thread nobody shared yet), then runs four appends: a whole turn, a duplicate resend, a record
// with an unknown field, and an update type Delta does not document. Each prints its raw receipt.
import { execFileSync, spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const shouldDelete = argv.includes('--delete');
const org = process.env.PROBE_ORG ?? 'org_01m8f4kamkjt42n3nbbnn8eme5';
const source = 'agy-delta-probe';
const externalId = `probe-${Date.now()}`;
const started = Date.now();
const ts = () => `${((Date.now() - started) / 1000).toFixed(2)}s`;
const json = (args) => JSON.parse(execFileSync('delta', ['--json', ...args], { encoding: 'utf8' }));

const created = json(['thread', 'create', '--source', source, '--external-id', externalId,
  '--organization', org, '--visibility', 'private']);
const threadId = created.thread_id;
console.log(`thread  ${threadId}`);
console.log(`source  ${source}   external-id ${externalId}\n`);

const record = (sequence, update, turnSequence) =>
  ({ schemaVersion: 1, sequence, ...(turnSequence ? { turnSequence } : {}), update });

// A whole turn. `session_info_update` is session-scoped and must NOT carry a turnSequence.
const turn = [
  record(1, { sessionUpdate: 'state_update', state: 'running' }, 1),
  record(2, { sessionUpdate: 'user_message', messageId: 'agy:msg:1', content: [{ type: 'text', text: 'Run `echo hi` please.' }] }, 1),
  record(3, { sessionUpdate: 'agent_thought', messageId: 'agy:thought:1', content: [{ type: 'text', text: 'The user wants a shell command run.' }] }, 1),
  record(4, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', title: 'echo hi', kind: 'execute', status: 'in_progress', locations: [{ path: '/tmp/x' }], rawInput: { CommandLine: 'echo hi' } }, 1),
  record(5, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', rawOutput: { output: 'hi' } }, 1),
  record(6, { sessionUpdate: 'agent_message', messageId: 'agy:msg:2', content: [{ type: 'text', text: 'It prints ' }] }, 1),
  record(7, { sessionUpdate: 'agent_message', messageId: 'agy:msg:2', content: [{ type: 'text', text: 'It prints `hi`.' }] }, 1),
  record(8, { sessionUpdate: 'session_info_update', title: 'Probe: echo hi' }),
  record(9, { sessionUpdate: 'state_update', state: 'idle' }, 1),
];

/** Run one `append` process. Keeps stdin open after the records to show receipts are streamed. */
async function append(label, records, { holdOpenMs = 1500 } = {}) {
  console.log(`\n=== ${label} (${records.length} record${records.length === 1 ? '' : 's'}) ===`);
  const child = spawn('delta', ['--json', 'thread', 'append', threadId, '--source', source,
    '--external-id', externalId, '--acknowledge', 'local', '--producer-name', 'Antigravity'],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let count = 0;
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      count += 1;
      console.log(`${ts()} receipt ${line}`);
    }
  });
  child.stderr.on('data', (chunk) => console.log(`${ts()} stderr ${chunk.toString().trim()}`));
  for (const item of records) child.stdin.write(`${JSON.stringify(item)}\n`);
  // Receipts should arrive while stdin is still open; that lets the plugin hold one process.
  await new Promise((resolve) => setTimeout(resolve, holdOpenMs));
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  console.log(`${ts()} append exited ${code} after ${count} receipt(s)`);
  return count;
}

await append('whole turn, stdin held open', turn);
await append('duplicate resend of sequence 1', [turn[0]]);
await append('record with an unknown field', [
  record(10, { sessionUpdate: 'agent_message', messageId: 'agy:msg:3', content: [{ type: 'text', text: 'unknown field' }], bogusField: 'kept?' }, 1),
]);
await append('undocumented update type', [record(11, { sessionUpdate: 'usage_update', used: 100, size: 1000 }, 1)]);

console.log(`\ntranscript:\n${execFileSync('delta', ['thread', 'show', threadId], { encoding: 'utf8' })}`);

if (shouldDelete) {
  console.log(execFileSync('delta', ['thread', 'delete', threadId, '--force'], { encoding: 'utf8' }));
} else {
  console.log(`\nkept thread ${threadId} — delete it with: delta thread delete ${threadId} --force`);
}
