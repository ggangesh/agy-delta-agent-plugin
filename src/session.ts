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

/** How long a closing session waits for a checkout that is still mounting. */
const ATTACH_CLOSE_TIMEOUT = 5_000;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export interface DeltaSessionOptions {
  delta: DeltaCli;
  store: SessionStore;
  source: string;
  producerName: string;
  /** The AGY session id, which is also Delta's `--external-id` for this producer. */
  externalId: string;
  organization?: string;
  visibility?: 'private' | 'organization';
  /** The folders the session works in; their Git checkouts are attached to the thread. */
  checkoutDirectories?: string[];
  /** `auto` attaches the checkout, `off` records the conversation only. */
  files?: 'auto' | 'off';
  /** The model AGY reports for this session. Delta has no field for it; this is for display. */
  model?: string;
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
  #model: string | null;
  /** Set while Delta is unreachable or refusing connections, so `/delta status` can say so. */
  #unavailable: string | null = null;
  #attaching: Promise<void> | null = null;
  #closed = false;

  private constructor(options: DeltaSessionOptions, file: SessionFile) {
    this.#options = options;
    this.#file = file;
    this.threadId = file.threadId;
    this.#model = options.model ?? null;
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
      onUnavailable: (reason) => {
        this.#unavailable = reason;
      },
      onAvailable: () => {
        this.#unavailable = null;
      },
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
            onUnavailable: (reason) => {
              this.#unavailable = reason;
            },
            ...(options.log === undefined ? {} : { log: options.log }),
          });
    this.#watcher?.start();

    this.#worktree =
      options.files === 'off'
        ? null
        : new WorktreeAttachment({
            delta: options.delta,
            threadId: file.threadId,
            directories: options.checkoutDirectories ?? [process.cwd()],
            ...(options.log === undefined ? {} : { log: options.log }),
          });
    if (this.#worktree) this.#attaching = this.#attachFiles();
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

  /** AGY changed model mid-session. */
  modelChanged(model: string): void {
    this.#model = model;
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
      `model      ${this.#model ?? 'unknown (Antigravity did not report one)'}`,
      // A thread that is still uploading can report neither of these yet; what we created it as is
      // more useful than "unknown".
      `visibility ${status.visibility ?? this.#file.visibility}`,
      `upload     ${status.upload?.state ?? 'unknown'}`,
      ...this.#describeFiles().map((files) => `files      ${files}`),
      `queued     ${this.#outbox.pending} record(s)`,
    ];
    // Only says something when it is true: a healthy session needs no line about itself.
    if (this.#unavailable !== null) lines.push(`delta      unavailable (${this.#unavailable})`);
    const url = status.url ?? this.#file.url;
    if (url !== undefined) lines.push(`link       ${url}`);
    return lines.join('\n');
  }

  /** Upload what is queued, then stop feeding the thread. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#watcher?.stop();
    this.recorder.stop();
    const drained = await this.#outbox.close();
    if (!drained) {
      this.#options.log?.(
        `${this.#outbox.pending} record(s) still queued for ${this.threadId}; they stay in the saved state and are resent when the thread reopens`,
      );
    }
    // An attach that is still starting owns no mount yet; `stop()` makes it stop the mount it starts.
    if (this.#attaching) await Promise.race([this.#attaching, delay(ATTACH_CLOSE_TIMEOUT)]);
    this.#worktree?.stop();
  }

  /** Attach this session's checkouts, and remember the references for a restart. */
  async #attachFiles(): Promise<void> {
    if (!this.#worktree) return;
    try {
      const outcomes = await this.#worktree.attach(this.#file.worktrees ?? []);
      const attached = outcomes.flatMap((outcome) =>
        outcome.reference === null || outcome.directory === null
          ? []
          : [{ reference: outcome.reference, directory: outcome.directory }],
      );
      if (attached.length === 0) return;
      this.#file.worktrees = attached;
      this.#options.store.save(this.#file);
    } catch (error) {
      // Attaching is best-effort, but a failure must be visible rather than swallowed by a promise
      // nothing awaits.
      this.#options.log?.(`file sharing failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One line per checkout: its state, its reference, where it is, and why it is not attached. */
  #describeFiles(): string[] {
    if (!this.#worktree || this.#options.files === 'off') return ['off'];
    const outcomes = this.#worktree.outcomes;
    if (outcomes.length === 0) return ['attaching'];
    return outcomes.map((outcome) => {
      const reference = outcome.reference === null ? '' : ` (${outcome.reference})`;
      const where = outcome.directory ?? outcome.requested;
      const reason = outcome.reason === undefined ? '' : `: ${outcome.reason}`;
      return `${outcome.state}${reference} ${where}${reason}`;
    });
  }

  /** Delta ends a turn when someone takes it over; stop the local turn to match. */
  #onWatchEvent(event: WatchEvent): void {
    if (process.env['AGY_DELTA_DEBUG'] !== undefined) {
      this.#options.log?.(`watch ${JSON.stringify(event).slice(0, 240)}`);
    }
    // An event arriving means the watch stream is alive again.
    this.#unavailable = null;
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
