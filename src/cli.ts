#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DeltaCli } from './delta/cli.ts';
import { childEnvironment } from './env.ts';
import { Proxy } from './proxy.ts';
import { DeltaSession } from './session.ts';
import { SessionStore } from './state.ts';
import { VERSION } from './version.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_SOURCE = 'agy-delta';
const DEFAULT_PRODUCER_NAME = 'Antigravity';
/** The Delta recording contract this translation layer is built against. */
const CONTRACT_VERSION = 8;

interface AcpOptions {
  cwd: string;
  source: string;
  producerName: string;
  organization?: string;
  visibility?: 'private' | 'organization';
  agyCommand?: string;
  files: 'auto' | 'off';
  /** Extra checkouts to share with every session's thread. */
  checkouts: string[];
}

const HELP = `agy-delta — record Antigravity (agy) sessions in Delta threads

Usage:
  agy-delta acp [options]     run the ACP proxy on stdio (editors start this)
  agy-delta doctor            check the Delta CLI, the recording contract and agy
  agy-delta version           print the version

Options for \`acp\`:
  --cwd DIR                  working directory for the agent (default: current directory)
  --source NAME              Delta producer name (default: ${DEFAULT_SOURCE})
  --producer-name NAME       name Delta shows for the agent (default: ${DEFAULT_PRODUCER_NAME})
  --organization ID          organization the thread uploads to (default: Delta's current one)
  --visibility MODE          private or organization (default: private)
  --files MODE               auto attaches this checkout's files to the thread (default),
                             off records the conversation only
  --checkout DIR             also share this checkout (repeat for a workspace of several
                             repositories); the session's own folder is always shared
  --agy-command PATH         the agy binary (default: agy)

In an ACP editor, add this as an agent server and run it instead of \`agy acp\`:
  { "agent_servers": { "Antigravity (Delta)": { "type": "custom",
      "command": "agy-delta", "args": ["acp"] } } }

Inside a session, \`/delta share\`, \`/delta unshare\`, \`/delta status\` and \`/delta stop\`
are handled by the proxy and never reach the agent.`;

const parseAcpOptions = (argv: string[]): AcpOptions => {
  const options: AcpOptions = {
    cwd: process.cwd(),
    source: process.env['AGY_DELTA_SOURCE'] ?? DEFAULT_SOURCE,
    producerName: process.env['AGY_DELTA_PRODUCER_NAME'] ?? DEFAULT_PRODUCER_NAME,
    files: process.env['AGY_DELTA_FILES'] === 'off' ? 'off' : 'auto',
    checkouts: [],
  };
  const organization = process.env['AGY_DELTA_ORGANIZATION'];
  if (organization !== undefined) options.organization = organization;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    const take = (name: string): string => {
      if (value === undefined) throw new Error(`${name} needs a value`);
      index += 1;
      return value;
    };
    switch (argument) {
      case '--cwd':
        options.cwd = take('--cwd');
        break;
      case '--source':
        options.source = take('--source');
        break;
      case '--producer-name':
        options.producerName = take('--producer-name');
        break;
      case '--organization':
        options.organization = take('--organization');
        break;
      case '--visibility': {
        const visibility = take('--visibility');
        if (visibility !== 'private' && visibility !== 'organization') {
          throw new Error('--visibility must be private or organization');
        }
        options.visibility = visibility;
        break;
      }
      case '--agy-command':
        options.agyCommand = take('--agy-command');
        break;
      case '--files': {
        const files = take('--files');
        if (files !== 'auto' && files !== 'off') throw new Error('--files must be auto or off');
        options.files = files;
        break;
      }
      case '--checkout':
        options.checkouts.push(take('--checkout'));
        break;
      case '--help':
      case '-h':
        console.log(HELP);
        process.exit(0);
        break;
      default:
        throw new Error(`unknown option: ${argument}`);
    }
  }
  return options;
};

const log = (message: string): void => {
  process.stderr.write(`agy-delta: ${message}\n`);
};

async function runAcp(options: AcpOptions): Promise<number> {
  const delta = new DeltaCli();
  const store = new SessionStore(undefined, log);
  const proxy = new Proxy({
    input: process.stdin,
    output: process.stdout,
    cwd: options.cwd,
    ...(options.agyCommand === undefined ? {} : { agyCommand: options.agyCommand }),
    ...(options.checkouts.length === 0 ? {} : { checkouts: options.checkouts }),
    openDeltaSession: (agySessionId, hooks) =>
      DeltaSession.open({
        delta,
        store,
        source: options.source,
        producerName: options.producerName,
        externalId: agySessionId,
        onSuperseded: hooks.onSuperseded,
        checkoutDirectories: hooks.checkoutDirectories,
        ...(hooks.model === undefined ? {} : { model: hooks.model }),
        files: options.files,
        ...(options.organization === undefined ? {} : { organization: options.organization }),
        ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
        log,
      }),
    log,
  });
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    // `close` drains the outbox, so the tail of the last turn reaches Delta before this exits.
    void proxy
      .close()
      .catch(() => {})
      .finally(() => process.exit(0));
  };
  process.stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // The proxy runs until the editor closes the connection.
  await new Promise<never>(() => {});
  return 0;
}

async function runDoctor(): Promise<number> {
  let failures = 0;
  const report = (ok: boolean, label: string, detail: string): void => {
    if (!ok) failures += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(24)} ${detail}\n`);
  };

  const delta = new DeltaCli();
  try {
    const contract = await delta.json<{ min?: number; max?: number }>(['thread', 'contract']);
    const min = contract.min ?? 0;
    const max = contract.max ?? 0;
    const ok = min <= CONTRACT_VERSION && max >= CONTRACT_VERSION;
    report(ok, 'delta recording contract', `min ${min}, max ${max} (built for ${CONTRACT_VERSION})`);
  } catch (error) {
    report(false, 'delta recording contract', error instanceof Error ? error.message : String(error));
  }
  try {
    const version = await execFileAsync(delta.binary, ['--version'], { env: childEnvironment() });
    report(true, 'delta cli', version.stdout.trim().split('\n')[0] ?? '');
  } catch (error) {
    report(false, 'delta cli', error instanceof Error ? error.message : String(error));
  }
  try {
    const org = await delta.json<{ organization?: { id?: string; name?: string } }>(['org', 'current']);
    const name = org.organization?.name ?? '(unnamed)';
    report(org.organization?.id !== undefined, 'current organization', `${name} ${org.organization?.id ?? ''}`.trim());
  } catch (error) {
    report(false, 'current organization', error instanceof Error ? error.message : String(error));
  }
  const agy = process.env['AGY_DELTA_AGY_COMMAND'] ?? 'agy';
  try {
    const version = await execFileAsync(agy, ['--version'], { env: childEnvironment() });
    report(true, 'agy', version.stdout.trim().split('\n')[0] ?? '');
  } catch (error) {
    report(false, 'agy', error instanceof Error ? error.message : String(error));
  }
  process.stdout.write(
    failures === 0
      ? '\nAll checks passed. An editor can now run `agy-delta acp` as an agent server.\n'
      : `\n${failures} check(s) failed. Fix them before recording sessions.\n`,
  );
  return failures === 0 ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'acp':
      return runAcp(parseAcpOptions(rest));
    case 'doctor':
      return runDoctor();
    case 'version':
    case '--version':
      process.stdout.write(`agy-delta ${VERSION}\n`);
      return 0;
    case 'help':
    case '--help':
    case undefined:
      process.stdout.write(`${HELP}\n`);
      return 0;
    default:
      process.stderr.write(`agy-delta: unknown command: ${command}\n\n${HELP}\n`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    // `acp` never resolves; the others exit normally.
    if (code !== 0) process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`agy-delta: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
