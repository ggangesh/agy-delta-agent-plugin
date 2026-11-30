import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { JsonRpcPeer } from '../jsonrpc.ts';
import type { ContentBlock } from '../delta/records.ts';
import { childEnvironment } from '../env.ts';

export interface PermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface PermissionRequest {
  sessionId?: string;
  toolCall?: unknown;
  options?: PermissionOption[];
}

export type PermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export interface AgyClientOptions {
  cwd: string;
  /** Overrides the `agy` on PATH. */
  command?: string;
  /** Replaces the default `acp` argument; tests point this at a scripted server. */
  baseArgs?: string[];
  extraArgs?: string[];
  additionalDirectories?: string[];
  /** Injected through AGY's `_meta` extension; AGY 1.5.20 honours it. */
  systemPromptAppend?: string;
  onUpdate(params: { sessionId: string; update: unknown }): void;
  onPermission(request: PermissionRequest): Promise<PermissionOutcome>;
  onExit?(code: number | null): void;
  log?: (message: string) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** `AGY_DELTA_AGY_ARGS` lets tests replace the `acp` argument, e.g. with a scripted server. */
const baseArgsFromEnvironment = (): string[] | undefined => {
  const raw = process.env['AGY_DELTA_AGY_ARGS'];
  if (raw === undefined || raw.length === 0) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
    throw new Error('AGY_DELTA_AGY_ARGS must be a JSON array of strings');
  }
  return parsed;
};

/** ACP client for the `agy acp` server: one agent process, ordinary JSON-RPC over stdio. */
export class AgyClient {
  readonly #peer: JsonRpcPeer;
  readonly #child: ChildProcess;
  readonly #options: AgyClientOptions;
  #initializeResult: Record<string, unknown> | null = null;

  constructor(options: AgyClientOptions) {
    this.#options = options;
    const command = options.command ?? process.env['AGY_DELTA_AGY_COMMAND'] ?? 'agy';
    const args = [...(options.baseArgs ?? baseArgsFromEnvironment() ?? ['acp']), ...(options.extraArgs ?? [])];
    this.#child = spawn(command, args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: childEnvironment() });
    if (!this.#child.stdin || !this.#child.stdout) {
      throw new Error(`failed to start \`${command} acp\`: no stdio`);
    }
    this.#peer = new JsonRpcPeer({ input: this.#child.stdout, output: this.#child.stdin, label: 'agy acp' });
    this.#child.stderr?.setEncoding('utf8');
    this.#child.stderr?.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) options.log?.(`agy: ${text}`);
    });
    this.#child.on('error', (error) => options.log?.(`agy acp failed to start: ${error.message}`));
    this.#child.on('close', (code) => {
      this.#peer.close();
      options.onExit?.(code);
    });

    this.#peer.onNotification('session/update', (params) => {
      if (!isRecord(params) || typeof params['sessionId'] !== 'string') return;
      options.onUpdate({ sessionId: params['sessionId'], update: params['update'] });
    });
    this.#peer.onRequest('session/request_permission', async (params) => {
      const request = isRecord(params) ? (params as PermissionRequest) : {};
      const outcome = await options.onPermission(request);
      return { outcome };
    });
    // Nothing else is offered to the agent: it runs its own tools and filesystem access.
    this.#peer.onRequest('fs/read_text_file', () => {
      throw Object.assign(new Error('agy-delta does not serve fs/read_text_file'), { code: -32601 });
    });
    this.#peer.onRequest('fs/write_text_file', () => {
      throw Object.assign(new Error('agy-delta does not serve fs/write_text_file'), { code: -32601 });
    });
  }

  async initialize(): Promise<Record<string, unknown>> {
    if (this.#initializeResult) return this.#initializeResult;
    const result = await this.#peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'agy-delta', version: '0.0.0' },
    });
    if (!isRecord(result)) throw new Error('agy acp returned an unexpected initialize result');
    this.#initializeResult = result;
    return result;
  }

  /** Open a session. The AGY session id is the producer's `--external-id` and the editor's session id. */
  async newSession(overrides: { cwd?: string; additionalDirectories?: string[] } = {}): Promise<Record<string, unknown>> {
    await this.initialize();
    const options = this.#options;
    const params: Record<string, unknown> = {
      cwd: overrides.cwd ?? options.cwd,
      mcpServers: [],
    };
    const additionalDirectories = overrides.additionalDirectories ?? options.additionalDirectories;
    if (additionalDirectories && additionalDirectories.length > 0) {
      params['additionalDirectories'] = additionalDirectories;
    }
    if (options.systemPromptAppend) {
      params['_meta'] = { antigravity: { systemPrompt: { append: options.systemPromptAppend } } };
    }
    const result = await this.#peer.request('session/new', params);
    if (!isRecord(result) || typeof result['sessionId'] !== 'string') {
      throw new Error('agy acp returned no session id');
    }
    return result;
  }

  async prompt(sessionId: string, content: ContentBlock[]): Promise<{ stopReason: string; raw: Record<string, unknown> }> {
    const result = await this.#peer.request('session/prompt', { sessionId, prompt: content });
    const raw = isRecord(result) ? result : {};
    const stopReason = typeof raw['stopReason'] === 'string' ? raw['stopReason'] : 'end_turn';
    return { stopReason, raw };
  }

  cancel(sessionId: string): void {
    this.#peer.notify('session/cancel', { sessionId });
  }

  /** Anything else the editor asks for, passed to AGY untouched. */
  async forward(method: string, params: unknown): Promise<unknown> {
    return this.#peer.request(method, params);
  }

  close(): void {
    this.#peer.close();
    this.#child.kill('SIGTERM');
  }
}
