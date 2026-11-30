import type { Readable, Writable } from 'node:stream';
import { AgyClient } from './agy/client.ts';
import type { PermissionOutcome, PermissionRequest } from './agy/client.ts';
import { JsonRpcPeer } from './jsonrpc.ts';
import type { DeltaSession } from './session.ts';
import type { ContentBlock } from './delta/records.ts';

export interface ProxyOptions {
  input: Readable;
  output: Writable;
  cwd: string;
  agyCommand?: string;
  agyArgs?: string[];
  /** Extra folders to share as checkouts, on top of each session's `cwd`. */
  checkouts?: string[];
  openDeltaSession(
    agySessionId: string,
    hooks: { onSuperseded(turnSequence: number): void; checkoutDirectories: string[]; model?: string },
  ): Promise<DeltaSession>;
  log?: (message: string) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isContentBlock = (value: unknown): value is ContentBlock =>
  isRecord(value) && typeof value['type'] === 'string';

/** The model AGY says it is using, from the `session/new` result. */
const modelOf = (result: Record<string, unknown>): string | undefined => {
  const models = result['models'];
  return isRecord(models) && typeof models['currentModelId'] === 'string' ? models['currentModelId'] : undefined;
};

const contentOf = (prompt: unknown): ContentBlock[] => {
  if (!Array.isArray(prompt)) return [];
  return prompt.filter(isContentBlock);
};

const textOf = (prompt: unknown): string => {
  if (!Array.isArray(prompt)) return '';
  return prompt
    .map((block) => (isRecord(block) && typeof block['text'] === 'string' ? block['text'] : ''))
    .join('\n');
};

const USAGE = [
  'Delta commands for this session:',
  '  /delta share [email ...]  share this thread, or invite people to it',
  '  /delta unshare           make the thread private again (recording continues)',
  '  /delta status            thread id, visibility, upload state, queued records',
  '  /delta stop              stop the turn running in this thread',
].join('\n');

/**
 * Speaks ACP to the editor on one side and to `agy acp` on the other.
 *
 * Everything is forwarded, so the editor sees AGY's real capabilities, models and updates. The
 * proxy only steps in to record a turn into Delta, to cancel AGY when the turn is taken over, and
 * to answer `/delta` itself.
 */
export class Proxy {
  readonly #peer: JsonRpcPeer;
  readonly #agy: AgyClient;
  readonly #options: ProxyOptions;
  readonly #sessions = new Map<string, DeltaSession>();
  #noticeCounter = 0;

  constructor(options: ProxyOptions) {
    this.#options = options;
    this.#peer = new JsonRpcPeer({ input: options.input, output: options.output, label: 'editor' });
    this.#agy = new AgyClient({
      cwd: options.cwd,
      ...(options.agyCommand === undefined ? {} : { command: options.agyCommand }),
      ...(options.agyArgs === undefined ? {} : { extraArgs: options.agyArgs }),
      onUpdate: ({ sessionId, update }) => {
        const session = this.#sessions.get(sessionId);
        session?.agentUpdate(update);
        // AGY advertises its models in the handshake and may change one mid-session. Delta has no
        // field for a producer's model, so it is kept here for `/delta status` only.
        if (isRecord(update) && update['sessionUpdate'] === 'current_model_update' && typeof update['modelId'] === 'string') {
          session?.modelChanged(update['modelId']);
        }
        this.#peer.notify('session/update', { sessionId, update });
      },
      onPermission: (request) => this.#forwardPermission(request),
      onExit: (code) => options.log?.(`agy acp exited (${code ?? 'signal'})`),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    this.#register();
  }

  get sessionCount(): number {
    return this.#sessions.size;
  }

  async close(): Promise<void> {
    // Stop the agent first: its pending prompt rejects, which closes the open turn, so the last
    // records are the same ones a completed turn would have written.
    this.#agy.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(sessions.map(async (session) => await session.close()));
    this.#peer.close();
  }

  #register(): void {
    this.#peer.onRequest('initialize', async () => this.#agy.initialize());
    this.#peer.onRequest('session/new', async (params) => this.#newSession(params));
    this.#peer.onRequest('session/prompt', async (params) => this.#prompt(params));
    this.#peer.onNotification('session/cancel', (params) => this.#cancel(params));
    // Everything else belongs to AGY; the proxy is transparent.
    for (const method of [
      'authenticate',
      'logout',
      'session/load',
      'session/resume',
      'session/list',
      'session/close',
      'session/set_mode',
      'session/set_config_option',
    ]) {
      this.#peer.onRequest(method, async (params) => this.#forward(method, params));
    }
  }

  async #newSession(params: unknown): Promise<unknown> {
    const cwd = isRecord(params) && typeof params['cwd'] === 'string' ? params['cwd'] : this.#options.cwd;
    const additionalDirectories =
      isRecord(params) && Array.isArray(params['additionalDirectories'])
        ? params['additionalDirectories'].filter((entry): entry is string => typeof entry === 'string')
        : undefined;
    const result = await this.#agy.newSession({
      cwd,
      ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
    });
    const sessionId = result['sessionId'];
    if (typeof sessionId !== 'string') throw new Error('agy acp returned no session id');
    // agy normally returns a fresh id per session; if it hands back one we already record, reuse it
    // rather than opening a second thread and a second mount for the same conversation.
    if (this.#sessions.has(sessionId)) return result;
    try {
      const session = await this.#options.openDeltaSession(sessionId, {
        onSuperseded: () => this.#agy.cancel(sessionId),
        checkoutDirectories: [cwd, ...(this.#options.checkouts ?? [])],
        ...(modelOf(result) === undefined ? {} : { model: modelOf(result)! }),
      });
      this.#sessions.set(sessionId, session);
    } catch (error) {
      // Recording is the point of the plugin, so surface the failure instead of silently running
      // an unrecorded session. `agy-delta doctor` explains what is missing.
      void this.close();
      throw new Error(
        `agy-delta could not open a Delta thread for this session: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return result;
  }

  async #prompt(params: unknown): Promise<unknown> {
    if (!isRecord(params)) throw new Error('session/prompt needs params');
    const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : undefined;
    if (sessionId === undefined) throw new Error('session/prompt is missing a sessionId');
    const session = this.#sessions.get(sessionId);
    const text = textOf(params['prompt']);
    if (text.trimStart().startsWith('/delta')) {
      return this.#handleDeltaCommand(sessionId, session, text);
    }
    const content = contentOf(params['prompt']);
    session?.promptStarted(content);
    try {
      const { raw } = await this.#agy.prompt(sessionId, content);
      session?.promptFinished(typeof raw['stopReason'] === 'string' ? (raw['stopReason'] as string) : undefined);
      return raw;
    } catch (error) {
      session?.promptFinished('error');
      throw error;
    }
  }

  #cancel(params: unknown): void {
    const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : undefined;
    if (sessionId === undefined) return;
    this.#agy.cancel(sessionId);
    this.#sessions.get(sessionId)?.promptFinished('cancelled');
  }

  async #forward(method: string, params: unknown): Promise<unknown> {
    const result = await this.#agy.forward(method, params);
    // Loading or resuming a session hands us an existing AGY session, which still needs a thread.
    if (method === 'session/load' || method === 'session/resume') {
      const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : undefined;
      if (sessionId !== undefined && !this.#sessions.has(sessionId)) {
        const cwd = isRecord(params) && typeof params['cwd'] === 'string' ? params['cwd'] : this.#options.cwd;
        this.#sessions.set(
          sessionId,
          await this.#options.openDeltaSession(sessionId, {
            onSuperseded: () => this.#agy.cancel(sessionId),
            checkoutDirectories: [cwd, ...(this.#options.checkouts ?? [])],
          }),
        );
      }
    }
    return result;
  }

  async #forwardPermission(request: PermissionRequest): Promise<PermissionOutcome> {
    try {
      const result = await this.#peer.request('session/request_permission', request);
      if (isRecord(result) && isRecord(result['outcome']) && result['outcome']['outcome'] === 'selected') {
        const optionId = result['outcome']['optionId'];
        if (typeof optionId === 'string') return { outcome: 'selected', optionId };
      }
      return { outcome: 'cancelled' };
    } catch {
      // The editor cannot answer (or went away): deny rather than hang the agent.
      return { outcome: 'cancelled' };
    }
  }

  async #handleDeltaCommand(sessionId: string, session: DeltaSession | undefined, text: string): Promise<unknown> {
    if (!session) {
      this.#notice(sessionId, 'This conversation has no Delta thread attached.');
      return { stopReason: 'end_turn' };
    }
    const [command, ...rest] = text.trim().split(/\s+/);
    const sub = rest[0] ?? 'help';
    try {
      switch (sub) {
        case 'share':
          this.#notice(sessionId, await session.share(rest.slice(1)));
          break;
        case 'unshare':
          this.#notice(sessionId, await session.unshare());
          break;
        case 'status':
          this.#notice(sessionId, await session.status());
          break;
        case 'stop':
          this.#notice(sessionId, await session.stop());
          break;
        default:
          this.#notice(sessionId, USAGE);
      }
    } catch (error) {
      this.#notice(sessionId, `Delta command failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { stopReason: 'end_turn' };
  }

  #notice(sessionId: string, text: string): void {
    this.#noticeCounter += 1;
    this.#peer.notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: `agy-delta:notice:${this.#noticeCounter}`,
        content: { type: 'text', text },
      },
    });
  }
}
