import type { AppendChannelLike, DeltaCli } from './delta/cli.ts';
import { AppendChannel } from './delta/cli.ts';
import { Outbox } from './delta/outbox.ts';
import { createThread, shareThread, stopThread, threadStatus, unshareThread } from './delta/thread.ts';
import { ThreadWatcher } from './delta/watch.ts';
import type { WatchEvent } from './delta/watch.ts';
import { WorktreeAttachment } from './delta/worktree.ts';
import type { SessionFile } from './state.ts';
import { SessionStore, emptyOutbox } from './state.ts';
import { TurnRecorder } from './translate/updates.ts';
import type { ContentBlock, Receipt } from './delta/records.ts';

export interface DeltaSessionOptions {
  delta: DeltaCli;
  store: SessionStore;
  source: string;
  producerName: string;
  /** The AGY session id, which is also Delta's `--external-id` for this producer. */
  externalId: string;
  organization?: string;
  visibility?: 'private' | 'organization';
  /** The folder the session works in; its Git checkout is attached to the thread. */
  checkoutDirectory?: string;
  /** `auto` attaches the checkout, `off` records the conversation only. */
  files?: 'auto' | 'off';
  log?: (message: string) => void;
  /**
   * Someone else took the turn over, including through Delta's Stop button. The proxy cancels the
   * running AGY turn here.
   */
  onSuperseded?(turnSequence: number): void;
  /** Turned off in tests that do not exercise the watch stream. */
  watch?: boolean;
  /** Injection point so the outbox can be tested without running the CLI. */
  attachAppend?: (handlers: { onReceipt(receipt: Receipt): void; onExit(code: number | null): void }) => AppendChannelLike;
}

/**
 * One AGY session bound to one Delta thread: the thread, the outbox that feeds it, and the
 * recorder that turns AGY's update stream into records.
 */
export class DeltaSession {
  readonly threadId: string;
  readonly recorder: TurnRecorder;
  readonly #options: DeltaSessionOptions;
  readonly #file: SessionFile;
  readonly #outbox: Outbox;
  readonly #watcher: ThreadWatcher | null;
  readonly #worktree: WorktreeAttachment | null;

  private constructor(options: DeltaSessionOptions, file: SessionFile) {
    this.#options = options;
    this.#file = file;
    this.threadId = file.threadId;
    this.#outbox = new Outbox({
      store: options.store.outboxStore(file),
      attach: options.attachAppend
        ? (handlers) => options.attachAppend!(handlers)
        : (handlers) =>
            new AppendChannel({
              binary: options.delta.binary,
              threadId: file.threadId,
              source: options.source,
              externalId: options.externalId,
              producerName: options.producerName,
              onReceipt: handlers.onReceipt,
              onExit: handlers.onExit,
              onLog: options.log ?? (() => {}),
            }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    this.recorder = new TurnRecorder({
      sink: this.#outbox,
      sessionId: options.externalId,
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    // Anything left queued from a previous run is resent now; duplicates are harmless.
    this.#outbox.flush();
    this.#watcher =
      options.watch === false
        ? null
        : new ThreadWatcher({
            delta: options.delta,
            threadId: file.threadId,
            source: options.source,
            externalId: options.externalId,
            participate: options.producerName,
            onEvent: (event) => this.#onWatchEvent(event),
            ...(options.log === undefined ? {} : { log: options.log }),
          });
    this.#watcher?.start();

    this.#worktree =
      options.files === 'off'
        ? null
        : new WorktreeAttachment({
            delta: options.delta,
            threadId: file.threadId,
            directory: options.checkoutDirectory ?? process.cwd(),
            ...(options.log === undefined ? {} : { log: options.log }),
          });
    if (this.#worktree) void this.#attachFiles();
  }

  get url(): string | undefined {
    return this.#file.url;
  }

  /** Load this session's thread, or create one with an upload intent so appends are accepted. */
  static async open(options: DeltaSessionOptions): Promise<DeltaSession> {
    const existing = options.store.load(options.source, options.externalId);
    if (existing) return new DeltaSession(options, existing);
    const thread = await createThread(options.delta, {
      source: options.source,
      externalId: options.externalId,
      ...(options.organization === undefined ? {} : { organization: options.organization }),
      ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
    });
    const file: SessionFile = {
      version: 1,
      source: options.source,
      externalId: options.externalId,
      threadId: thread.threadId,
      organization: thread.organization,
      visibility: thread.visibility,
      ...(thread.url === undefined ? {} : { url: thread.url }),
      outbox: emptyOutbox(),
    };
    options.store.save(file);
    options.log?.(`recording into Delta thread ${thread.threadId}`);
    return new DeltaSession(options, file);
  }

  promptStarted(content: ContentBlock[]): void {
    this.recorder.turnStarted(content);
  }

  agentUpdate(update: unknown): void {
    this.recorder.handleUpdate(update);
  }

  promptFinished(stopReason?: string): void {
    this.recorder.turnEnded(stopReason);
  }

  async share(emails: string[] = []): Promise<string> {
    const result = await shareThread(this.#options.delta, this.threadId, {
      ...(emails.length > 0 ? { emails } : {}),
    });
    if (result.url !== undefined) {
      this.#file.url = result.url;
      this.#options.store.save(this.#file);
    }
    if (emails.length > 0) {
      return `Invited ${emails.join(', ')} to ${this.threadId}${result.url ? `: ${result.url}` : ''}`;
    }
    return `Shared with your organization${result.url ? `: ${result.url}` : ''}`;
  }

  async unshare(): Promise<string> {
    await unshareThread(this.#options.delta, this.threadId);
    return `Thread ${this.threadId} is private again. Recording continues.`;
  }

  async stop(): Promise<string> {
    await stopThread(this.#options.delta, this.threadId);
    return `Stopped the current turn in ${this.threadId}.`;
  }

  async status(): Promise<string> {
    const status = await threadStatus(this.#options.delta, this.threadId, this.#options.source, this.#options.externalId);
    const lines = [
      `thread     ${this.threadId}`,
      `visibility ${status.visibility ?? 'unknown'}`,
      `upload     ${status.upload?.state ?? 'unknown'}`,
      `files      ${this.#describeFiles()}`,
      `queued     ${this.#outbox.pending} record(s)`,
    ];
    const url = status.url ?? this.#file.url;
    if (url !== undefined) lines.push(`link       ${url}`);
    return lines.join('\n');
  }

  /** Upload what is queued, then stop feeding the thread. */
  close(): void {
    this.#watcher?.stop();
    this.recorder.stop();
    this.#outbox.flush();
    this.#outbox.close();
    // Last: stopping the mount is what makes Delta finish uploading the checkout.
    this.#worktree?.stop();
  }

  /** Attach this session's checkout, and remember the reference for a restart. */
  async #attachFiles(): Promise<void> {
    if (!this.#worktree) return;
    const reference = await this.#worktree.attach(this.#file.worktree?.reference);
    const directory = this.#worktree.directory;
    if (reference === null || directory === null) return;
    this.#file.worktree = { reference, directory };
    this.#options.store.save(this.#file);
  }

  #describeFiles(): string {
    if (!this.#worktree || this.#options.files === 'off') return 'off';
    const reference = this.#worktree.reference ?? this.#file.worktree?.reference;
    return reference === undefined ? this.#worktree.state : `${this.#worktree.state} (${reference})`;
  }

  /** Delta ends a turn when someone takes it over; stop the local turn to match. */
  #onWatchEvent(event: WatchEvent): void {    if (process.env['AGY_DELTA_DEBUG'] !== undefined) {
      this.#options.log?.(`watch ${JSON.stringify(event).slice(0, 240)}`);
    }
    if (event.type !== 'producer.turn' || event['status'] !== 'superseded') return;
    const sequence = typeof event['sequence'] === 'number' ? event['sequence'] : undefined;
    const current = this.recorder.turnSequence;
    if (current === null) return;
    // A late event for an older turn must not cancel the turn running now.
    if (sequence !== undefined && sequence !== current) return;
    this.#options.log?.(`turn ${current} was taken over; stopping the local turn`);
    this.recorder.turnAbandoned();
    this.#options.onSuperseded?.(current);
  }
}
