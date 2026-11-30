import type { DeltaCli } from './cli.ts';

/** One JSON line from `delta thread watch`; new types may appear, so allow unknown ones. */
export type WatchEvent = Record<string, unknown> & { type: string };

export interface ThreadWatcherOptions {
  delta: DeltaCli;
  threadId: string;
  source: string;
  externalId: string;
  /** Name collaborators see for this participant while the watch runs. */
  participate?: string;
  onEvent(event: WatchEvent): void;
  log?: (message: string) => void;
  /** Watch processes end when the app restarts; the watcher reconnects unless stopped. */
  autoRestart?: boolean;
  restartDelayMs?: number;
}

/**
 * Keeps a `thread watch` running next to a session.
 *
 * Two things this is for: learning that someone else took the turn over (`producer.turn` reports
 * `superseded`, which is also what Delta's Stop button produces), and noticing that the thread's
 * worktrees changed. It also ends the producer's turn if this process dies, so a crash does not
 * leave a thread busy.
 */
export class ThreadWatcher {
  readonly #options: ThreadWatcherOptions;
  #stream: { stop(): void; exited: Promise<number | null> } | null = null;
  #restartHandle: NodeJS.Timeout | null = null;
  #stopped = false;

  constructor(options: ThreadWatcherOptions) {
    this.#options = options;
  }

  start(): void {
    if (this.#stopped || this.#stream) return;
    const { delta, threadId, source, externalId, participate } = this.#options;
    const args = [
      '--json',
      'thread',
      'watch',
      threadId,
      '--source',
      source,
      '--external-id',
      externalId,
      ...(participate === undefined ? [] : ['--participate', participate]),
    ];
    const stream = delta.stream(
      args,
      (line) => {
        let event: WatchEvent;
        try {
          event = JSON.parse(line) as WatchEvent;
        } catch {
          this.#options.log?.(`unparsed watch event: ${line.slice(0, 200)}`);
          return;
        }
        if (typeof event.type !== 'string') return;
        this.#options.onEvent(event);
      },
      (message) => this.#options.log?.(`thread watch: ${message}`),
    );
    this.#stream = stream;
    void stream.exited.then((code) => {
      if (this.#stream !== stream) return;
      this.#stream = null;
      if (this.#stopped) return;
      this.#options.log?.(`thread watch ended (${code ?? 'signal'})`);
      if (this.#options.autoRestart === false) return;
      this.#restartHandle = setTimeout(() => {
        this.#restartHandle = null;
        this.start();
      }, this.#options.restartDelayMs ?? 1_000);
      this.#restartHandle.unref();
    });
  }

  stop(): void {
    this.#stopped = true;
    if (this.#restartHandle !== null) {
      clearTimeout(this.#restartHandle);
      this.#restartHandle = null;
    }
    this.#stream?.stop();
    this.#stream = null;
  }
}
