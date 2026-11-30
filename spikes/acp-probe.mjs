#!/usr/bin/env node
// Reproduces the AGY ACP facts recorded in PLAN.md section 2 against whatever `agy` is on PATH.
//
//   node spikes/acp-probe.mjs
//   node spikes/acp-probe.mjs --prompt "say hi"
//   node spikes/acp-probe.mjs --system-append "End every reply with WARMUP-OK" --prompt "hello"
//
// It starts `agy acp`, negotiates protocol version 1, opens a session in --cwd (default: the
// current folder), optionally sends one prompt, and prints every message it receives. Permission
// requests are denied unless --allow-permissions is passed. Nothing is written to disk.
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : (argv[i + 1] ?? true);
};
const prompt = flag('prompt');
const cwd = flag('cwd', process.cwd());
const systemAppend = flag('system-append');
const allowPermissions = argv.includes('--allow-permissions');
const timeoutMs = Number(flag('timeout', '90000'));

const log = (...parts) => console.log(...parts);
const brief = (value, limit = 320) => {
  const text = JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

const agent = spawn('agy', ['acp', '--disable-telemetry'], {
  cwd,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: process.env,
});

const send = (message) => agent.stdin.write(`${JSON.stringify(message)}\n`);
const stop = (code = 0) => {
  agent.kill('SIGTERM');
  setTimeout(() => process.exit(code), 200);
};

let buffer = '';
let sessionId = null;
let announcedInitialize = false;
let announcedSession = false;

const onUpdate = (update) => {
  if (update.sessionUpdate === 'available_commands_update') {
    log(`  update available_commands_update  (${update.availableCommands?.length ?? 0} entries, first: ${update.availableCommands?.[0]?.name ?? '—'})`);
    return;
  }
  const { sessionUpdate, ...rest } = update;
  if (rest.content && typeof rest.content === 'object') {
    rest.content = rest.content.text ?? brief(rest.content);
  }
  log(`  update ${sessionUpdate} ${brief(rest)}`);
};

const onRequest = (message) => {
  log(`  request ${message.method} ${brief(message.params)}`);
  if (message.method === 'session/request_permission') {
    const options = message.params?.options ?? [];
    const chosen = allowPermissions
      ? (options.find((o) => /allow/i.test(`${o.optionId} ${o.name}`)) ?? options[0])
      : (options.find((o) => /reject|deny/i.test(`${o.optionId} ${o.name}`)) ?? options[options.length - 1]);
    log(`    answering with ${chosen?.optionId}`);
    send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: chosen?.optionId } } });
    return;
  }
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'probe does not implement this method' } });
};

const onResponse = (message) => {
  if (message.error) {
    log(`  response id=${message.id} error ${brief(message.error)}`);
    if (message.id === 1 || message.id === 2) stop(1);
    return;
  }
  const result = message.result ?? {};
  if (message.id === 1) {
    announcedInitialize = true;
    log(`  response initialize protocolVersion=${result.protocolVersion} agent=${result.agentInfo?.name} ${result.agentInfo?.version}`);
    log(`    loadSession=${result.agentCapabilities?.loadSession}`);
    log(`    sessionCapabilities=${Object.keys(result.agentCapabilities?.sessionCapabilities ?? {}).join(',') || '—'}`);
    log(`    promptCapabilities=${Object.keys(result.agentCapabilities?.promptCapabilities ?? {}).filter((k) => result.agentCapabilities.promptCapabilities[k]).join(',') || '—'}`);
    log(`    authMethods=${(result.authMethods ?? []).map((m) => m.id).join(',') || '—'}`);
    log(`    _meta=${brief(result.agentCapabilities?._meta)}`);
    return;
  }
  if (message.id === 2) {
    announcedSession = true;
    sessionId = result.sessionId;
    log(`  response session/new sessionId=${sessionId}`);
    log(`    models=${(result.models?.availableModels ?? []).length} current=${result.models?.currentModelId}`);
    log(`    configOptions=${(result.configOptions ?? []).map((o) => o.id).join(',') || '—'}`);
    if (prompt) {
      log(`\n→ session/prompt ${JSON.stringify(prompt)}`);
      send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: prompt }] } });
    } else {
      log('\nNo --prompt given; both phases answered. Stopping.');
      stop(0);
    }
    return;
  }
  if (message.id === 3) {
    log(`\n  response session/prompt stopReason=${result.stopReason} usage=${brief(result.usage)}`);
    log('\nProbe complete.');
    stop(0);
  }
};

agent.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log(`  unparsed stdout ${brief(line, 200)}`);
      continue;
    }
    if (message.method === 'session/update') onUpdate(message.params?.update ?? {});
    else if (message.method) onRequest(message);
    else onResponse(message);
  }
});

agent.stderr.on('data', (chunk) => log(`  stderr ${chunk.toString().trim().slice(0, 300)}`));
agent.on('exit', (code, signal) => log(`  agy acp exited code=${code} signal=${signal}`));

const systemPrompt = systemAppend
  ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } }
  : {};

log(`agy acp in ${cwd}`);
log('→ initialize');
send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agy-delta-probe', version: '0.0.0' } },
});

const openSession = () => {
  if (!announcedInitialize || sessionId) return;
  log('\n→ session/new');
  if (systemAppend) log(`  system prompt append: ${systemAppend}`);
  send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [], ...systemPrompt } });
};

const ticker = setInterval(() => {
  if (!announcedInitialize) return;
  clearInterval(ticker);
  openSession();
}, 250);

setTimeout(() => {
  log(`\nTimed out after ${timeoutMs}ms (initialize=${announcedInitialize} session=${announcedSession}).`);
  stop(announcedSession ? 0 : 1);
}, timeoutMs);
