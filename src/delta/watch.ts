import type { DeltaCli } from './cli.ts';
import { deltaUnavailableReason } from './errors.ts';

/** One JSON line from `delta thread watch`; new types may appear, so allow unknown ones. */
export type WatchEvent = Record<string, unknown> & { type: string };

/** Waits between restarts of a watch stream, in milliseconds. The last one is reused. */
const DEFAULT_RESTART_DELAYS = [1_000, 2_000, 5_000, 15_000, 30_000];

/** A stream that stayed up this long counts as healthy, so the backoff starts over. */
const DEFAULT_HEALTHY_AFTER_MS = 30_000;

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
  /** Restart delays, so a broken connection does not turn into a once-a-second loop. */
  restartDelaysMs?: number[];
  /** How long a stream must live before a failure counts as a fresh start. */
  healthyAfterMs?: number;
  /** Delta reported itself unreachable; `reason` is the phrase it used. */
  onUnavailable?(reason: string): void;
  /** Injected in tests so restarts are synchronous. */
  schedule?(run: () => void, delayMs: number): unknown;
  cancelScheduled?(handle: unknown): void;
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
  readonly #restartDelays: number[];
  readonly #schedule: (run: () => void, delayMs: number) => unknown;
  readonly #cancelScheduled: (handle: unknown) => void;
  #stream: { stop(): void; exited: Promise<number | null> } | null = null;
  #restartHandle: unknown = null;
  #attempt = 0;
  #startedAt = 0;
  #stopped = false;

  constructor(options: ThreadWatcherOptions) {
    this.#options = options;
    this.#restartDelays = options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS;
    this.#schedule = options.schedule ?? ((run, delayMs) => setTimeout(run, delayMs).unref());
    this.#cancelScheduled = options.cancelScheduled ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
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
    this.#startedAt = Date.now();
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
      (message) => {
        this.#options.log?.(`thread watch: ${message}`);
        const reason = deltaUnavailableReason(message);
        if (reason !== null) this.#options.onUnavailable?.(reason);
      },
    );
    this.#stream = stream;
    void stream.exited.then((code) => {
      if (this.#stream !== stream) return;
      this.#stream = null;
      if (this.#stopped) return;
      this.#options.log?.(`thread watch ended (${code ?? 'signal'})`);
      if (this.#options.autoRestart === false) return;
      const lived = Date.now() - this.#startedAt;
      if (lived >= (this.#options.healthyAfterMs ?? DEFAULT_HEALTHY_AFTER_MS)) this.#attempt = 0;
      const index = Math.min(this.#attempt, this.#restartDelays.length - 1);
      const delay = this.#restartDelays[index] ?? 1_000;
      this.#attempt += 1;
      this.#restartHandle = this.#schedule(() => {
        this.#restartHandle = null;
        this.start();
      }, delay);
    });
  }

  stop(): void {
    this.#stopped = true;
    if (this.#restartHandle !== null) {
      this.#cancelScheduled(this.#restartHandle);
      this.#restartHandle = null;
    }
    this.#stream?.stop();
    this.#stream = null;
  }
}
