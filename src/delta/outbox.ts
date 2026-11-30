import type { DeltaRecord, DeltaUpdate, Receipt } from './records.ts';
import type { AppendChannelLike } from './cli.ts';
import { deltaUnavailableReason } from './errors.ts';
import type { RecordSink, TurnWrite } from '../translate/updates.ts';

export interface OutboxSnapshot {
  nextSequence: number;
  queue: DeltaRecord[];
  discarded: DeltaRecord[];
}

export interface OutboxStore {
  load(): OutboxSnapshot | null;
  save(snapshot: OutboxSnapshot): void;
}

export interface OutboxOptions {
  store: OutboxStore;
  attach(handlers: { onReceipt(receipt: Receipt): void; onExit(code: number | null): void }): AppendChannelLike;
  log?: (message: string) => void;
  /** Backoff between reconnects, in milliseconds. */
  retryDelaysMs?: number[];
  /** How long `close()` waits for acknowledgements before it gives up, in milliseconds. */
  drainTimeoutMs?: number;
  /** Injected in tests so retries are synchronous. */
  schedule?: (run: () => void, delayMs: number) => unknown;
  cancelScheduled?: (handle: unknown) => void;
  /** Delta said it is unreachable or refusing connections; `reason` is the phrase it used. */
  onUnavailable?(reason: string): void;
  /** A record was acknowledged, so Delta is reachable again. */
  onAvailable?(): void;
}

const DEFAULT_RETRY_DELAYS = [250, 1_000, 2_500, 5_000];
const DEFAULT_DRAIN_TIMEOUT = 3_000;
const MAX_DISCARDED = 50;

/**
 * Durable queue in front of `delta thread append`.
 *
 * Rules this class exists to enforce, all confirmed against the CLI:
 * - sequences start at 1 and are never reused for different content, so they are persisted before
 *   they are sent;
 * - a record is only dropped from the queue once Delta reports `recorded` or `duplicate`;
 * - `fenced` means the turn was taken over: the sequence is spent, the record is not retried;
 * - a rejected record is non-retryable and poisons the append process, so the offending record is
 *   discarded, the process is restarted, and the records after it are resent at their own
 *   sequence numbers (which is safe: Delta did not consume the rejected sequence);
 * - records are applied in order, so the queue always stays contiguous: only an acknowledgement
 *   for the head of the queue removes anything.
 * - closing waits for acknowledgements, so a session that ends normally does not drop its tail.
 */
export class Outbox implements RecordSink {
  readonly #store: OutboxStore;
  readonly #attach: OutboxOptions['attach'];
  readonly #log: (message: string) => void;
  readonly #retryDelays: number[];
  readonly #schedule: (run: () => void, delayMs: number) => unknown;
  readonly #cancelScheduled: (handle: unknown) => void;
  readonly #drainTimeoutMs: number;
  readonly #onUnavailable: (reason: string) => void;
  readonly #onAvailable: () => void;
  readonly #queue: DeltaRecord[] = [];
  readonly #discarded: DeltaRecord[] = [];
  readonly #sent = new Set<number>();
  readonly #idleWaiters = new Set<() => void>();
  #nextSequence = 1;
  #channel: AppendChannelLike | null = null;
  #retryAttempt = 0;
  #retryHandle: unknown = null;
  #closed = false;

  constructor(options: OutboxOptions) {
    this.#store = options.store;
    this.#attach = options.attach;
    this.#log = options.log ?? (() => {});
    this.#retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
    this.#schedule = options.schedule ?? ((run, delayMs) => setTimeout(run, delayMs));
    this.#cancelScheduled = options.cancelScheduled ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.#drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT;
    this.#onUnavailable = options.onUnavailable ?? (() => {});
    this.#onAvailable = options.onAvailable ?? (() => {});
    const snapshot = this.#store.load();
    if (snapshot) {
      this.#nextSequence = snapshot.nextSequence;
      this.#queue.push(...snapshot.queue);
      this.#discarded.push(...snapshot.discarded);
    }
  }

  get pending(): number {
    return this.#queue.length;
  }

  get nextSequence(): number {
    return this.#nextSequence;
  }

  /** Queue a record and return its sequence number. */
  append(update: DeltaUpdate, turn: TurnWrite): number {
    const sequence = this.#nextSequence;
    this.#nextSequence += 1;
    // Delta requires the turn-opening record's own sequence to be its turnSequence.
    const turnSequence = turn.kind === 'start' ? sequence : turn.kind === 'in' ? turn.turnSequence : undefined;
    const record: DeltaRecord = {
      schemaVersion: 1,
      sequence,
      ...(turnSequence === undefined ? {} : { turnSequence }),
      update,
    };
    this.#queue.push(record);
    this.#persist();
    this.#send(record);
    return sequence;
  }

  /** Resend anything still queued. Safe: Delta treats a repeated sequence as a duplicate. */
  flush(): void {
    if (this.#closed) return;
    if (this.#queue.length === 0) {
      this.#closeChannel();
      return;
    }
    this.#ensureChannel();
    for (const record of this.#queue) this.#send(record);
  }

  /**
   * Resolve once every queued record is acknowledged, or when `deadlineMs` passes.
   *
   * Records that are still queued stay in the saved state, so a restart of the same thread resends
   * them; the value says whether this run managed to hand everything over before it ended.
   */
  async drain(deadlineMs: number): Promise<boolean> {
    if (this.#queue.length === 0) return true;
    return await new Promise<boolean>((resolve) => {
      const settle = (drained: boolean): void => {
        clearTimeout(timer);
        this.#idleWaiters.delete(onIdle);
        resolve(drained);
      };
      const onIdle = (): void => settle(true);
      const timer = setTimeout(() => settle(false), deadlineMs);
      timer.unref();
      this.#idleWaiters.add(onIdle);
    });
  }

  /** Upload what is queued, then stop feeding the thread. Returns false if records are left over. */
  async close(deadlineMs = this.#drainTimeoutMs): Promise<boolean> {
    if (this.#closed) return this.#queue.length === 0;
    this.flush();
    const drained = await this.drain(deadlineMs);
    this.#closed = true;
    if (this.#retryHandle !== null) this.#cancelScheduled(this.#retryHandle);
    this.#retryHandle = null;
    this.#closeChannel();
    return drained;
  }

  #send(record: DeltaRecord): void {
    if (this.#closed) return;
    this.#ensureChannel();
    if (!this.#channel || this.#sent.has(record.sequence)) return;
    this.#sent.add(record.sequence);
    this.#channel.write(record);
  }

  #ensureChannel(): void {
    if (this.#channel || this.#closed) return;
    this.#sent.clear();
    this.#channel = this.#attach({
      onReceipt: (receipt) => this.#onReceipt(receipt),
      onExit: (code) => this.#onExit(code),
    });
  }

  #closeChannel(): void {
    const channel = this.#channel;
    this.#channel = null;
    this.#sent.clear();
    channel?.close();
  }

  #onReceipt(receipt: Receipt): void {
    if (receipt.error) {
      this.#onRejected(receipt);
      return;
    }
    const sequence = receipt.sequence;
    if (sequence === undefined) {
      this.#log(`receipt without a sequence: ${JSON.stringify(receipt)}`);
      return;
    }
    const head = this.#queue[0]?.sequence;
    // Already acknowledged: a resent record can be acknowledged twice. Nothing to remove.
    if (head === undefined || sequence < head) return;
    // Delta applies records in order, so this cannot happen; removing it anyway would leave a gap
    // that blocks every later record, so keep the queue contiguous and say so.
    if (sequence > head) {
      this.#log(`receipt for ${sequence} while ${head} is still queued; keeping the queue contiguous`);
      return;
    }
    const disposition = receipt.disposition ?? (receipt.duplicate ? 'duplicate' : 'recorded');
    if (disposition === 'fenced') {
      this.#log(`discarding fenced record ${sequence}: the turn was taken over`);
    }
    this.#acknowledge(sequence);
    if (receipt.next_sequence !== undefined) {
      this.#nextSequence = Math.max(this.#nextSequence, receipt.next_sequence);
    }
    this.#retryAttempt = 0;
    this.#onAvailable();
    this.#persist();
  }

  #onRejected(receipt: Receipt): void {
    const error = receipt.error ?? { code: 'unknown' };
    const retryable = error.retryable === true;
    if (retryable) {
      this.#log(`append failed (retryable ${error.code}): ${error.message ?? ''}`);
      const reason = deltaUnavailableReason(`${error.code} ${error.message ?? ''}`);
      if (reason !== null) this.#onUnavailable(reason);
      // Delta says how long to wait; only fall back to our own backoff when it does not.
      const after = error.retry_after_ms;
      this.#retryLater(typeof after === 'number' && after >= 0 ? after : undefined);
      return;
    }
    // Delta does not say which record failed, but it applies records in order, so the head of the
    // queue is the one it rejected. Discard it and resend the rest at their own sequences.
    const rejected = this.#queue.shift();
    if (rejected) {
      this.#discarded.push(rejected);
      while (this.#discarded.length > MAX_DISCARDED) this.#discarded.shift();
      this.#log(
        `discarding rejected record ${rejected.sequence} (${error.code}): ` +
          `${error.message ?? 'no message'} — update ${rejected.update.sessionUpdate}`,
      );
    }
    this.#persist();
    this.#closeChannel();
    if (this.#queue.length > 0) this.#scheduleRetry(0);
  }

  #acknowledge(sequence: number): void {
    if (this.#queue[0]?.sequence === sequence) this.#queue.shift();
    this.#sent.delete(sequence);
  }

  #onExit(code: number | null): void {
    this.#channel = null;
    this.#sent.clear();
    if (this.#closed) return;
    if (this.#queue.length === 0) return;
    this.#log(`append process exited (${code ?? 'signal'}) with ${this.#queue.length} record(s) queued`);
    this.#retryLater();
  }

  #retryLater(retryAfterMs?: number): void {
    const index = Math.min(this.#retryAttempt, this.#retryDelays.length - 1);
    const delay = retryAfterMs ?? this.#retryDelays[index] ?? 1_000;
    this.#retryAttempt += 1;
    this.#scheduleRetry(delay);
  }

  #scheduleRetry(delayMs: number): void {
    if (this.#retryHandle !== null) return;
    this.#retryHandle = this.#schedule(() => {
      this.#retryHandle = null;
      this.flush();
    }, delayMs);
  }

  #persist(): void {
    this.#store.save({ nextSequence: this.#nextSequence, queue: this.#queue, discarded: this.#discarded });
    if (this.#queue.length === 0) {
      for (const waiter of [...this.#idleWaiters]) waiter();
      this.#idleWaiters.clear();
    }
  }
}
