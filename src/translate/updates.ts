import type { ContentBlock, DeltaUpdate, ToolCallUpdate } from '../delta/records.ts';

/** How a record relates to a turn: session-scoped, opening one, or inside one. */
export type TurnWrite =
  | { kind: 'none' }
  | { kind: 'start' }
  | { kind: 'in'; turnSequence: number };

export interface RecordSink {
  /** Queue a record and return the sequence number assigned to it. */
  append(update: DeltaUpdate, turn: TurnWrite): number;
}

export interface TurnRecorderOptions {
  sink: RecordSink;
  /** AGY session id, used to keep synthesised message ids stable and unique. */
  sessionId: string;
  /** How often accumulated message text is written. Delta rejects chunk updates. */
  flushIntervalMs?: number;
  log?: (message: string) => void;
}

type StreamKind = 'agent_message' | 'agent_thought';

interface Stream {
  messageId: string;
  text: string;
  dirty: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** ACP content blocks arrive as a single block on v1 chunks and as an array on messages. */
const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('');
  if (isRecord(content) && typeof content.text === 'string') return content.text;
  return '';
};

/**
 * Translates Antigravity's ACP v1 update stream into Delta records.
 *
 * AGY streams chunks without `messageId` and never reports turn state, so this class owns both:
 * it accumulates chunk text into upserts with synthesised ids, and it opens and closes each turn
 * around `session/prompt`.
 */
export class TurnRecorder {
  readonly #sink: RecordSink;
  readonly #sessionId: string;
  readonly #log: (message: string) => void;
  readonly #timer: NodeJS.Timeout;
  readonly #streams = new Map<StreamKind, Stream>();
  #turnSequence: number | null = null;
  #messageCounter = 0;

  constructor(options: TurnRecorderOptions) {
    this.#sink = options.sink;
    this.#sessionId = options.sessionId;
    this.#log = options.log ?? (() => {});
    this.#timer = setInterval(() => this.flush(), options.flushIntervalMs ?? 250);
    this.#timer.unref();
  }

  get turnSequence(): number | null {
    return this.#turnSequence;
  }

  /** A prompt reached the agent: open a turn and record the user's message. */
  turnStarted(content: ContentBlock[]): void {
    this.#flushStreams(true);
    if (this.#turnSequence !== null) {
      this.#log('a new prompt arrived while a turn was open; closing the previous turn');
      this.turnEnded();
    }
    // The running record's own sequence becomes the turn sequence, as Delta requires.
    const sequence = this.#sink.append({ sessionUpdate: 'state_update', state: 'running' }, { kind: 'start' });
    this.#turnSequence = sequence;
    this.#sink.append(
      { sessionUpdate: 'user_message', messageId: this.#nextMessageId('user'), content },
      { kind: 'in', turnSequence: sequence },
    );
  }

  /** The prompt response arrived: flush output and record the turn as finished. */
  turnEnded(stopReason?: string): void {
    if (this.#turnSequence === null) return;
    this.#flushStreams(true);
    const turnSequence = this.#turnSequence;
    this.#turnSequence = null;
    this.#sink.append(
      stopReason === undefined
        ? { sessionUpdate: 'state_update', state: 'idle' }
        : { sessionUpdate: 'state_update', state: 'idle', stopReason },
      { kind: 'in', turnSequence },
    );
  }

  /**
   * Someone else took the turn over: drop buffered text and close locally without recording.
   * Delta already ended the turn, so an `idle` record here would be late output.
   */
  turnAbandoned(): void {
    if (this.#turnSequence === null) return;
    this.#streams.clear();
    this.#turnSequence = null;
  }

  /** One `session/update` notification from the agent. */
  handleUpdate(update: unknown): void {
    if (!isRecord(update) || typeof update.sessionUpdate !== 'string') return;
    const variant = update.sessionUpdate;
    switch (variant) {
      case 'agent_message_chunk':
        this.#appendChunk('agent_message', textOf(update.content));
        return;
      case 'agent_thought_chunk':
        this.#appendChunk('agent_thought', textOf(update.content));
        return;
      case 'tool_call':
      case 'tool_call_update':
        // A tool call ends the current message: the next chunk starts a new one.
        this.#flushStreams(true);
        this.#recordToolCall(update);
        return;
      case 'session_info_update':
        if (typeof update.title === 'string' && update.title.length > 0) {
          // Session-scoped: a turn sequence here is rejected by Delta.
          this.#sink.append({ sessionUpdate: 'session_info_update', title: update.title }, { kind: 'none' });
        }
        return;
      // `user_message_chunk` is deliberately ignored: the prompt itself was already recorded.
      // `available_commands_update`, `usage_update`, `plan`, mode and config updates have no
      // Delta equivalent; sending them is rejected, so they are dropped here.
      default:
        return;
    }
  }

  /** Write accumulated message text now. */
  flush(): void {
    this.#flushStreams();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  #appendChunk(kind: StreamKind, text: string): void {
    if (text.length === 0) return;
    const existing = this.#streams.get(kind);
    if (existing) {
      existing.text += text;
      existing.dirty = true;
      return;
    }
    this.#streams.set(kind, { messageId: this.#nextMessageId(kind), text, dirty: true });
  }

  #flushStreams(endStreams = false): void {
    for (const [kind, stream] of this.#streams) {
      if (!stream.dirty || stream.text.length === 0) continue;
      stream.dirty = false;
      this.#sink.append(
        { sessionUpdate: kind, messageId: stream.messageId, content: [{ type: 'text', text: stream.text }] },
        this.#turnWrite(),
      );
    }
    // AGY sends no message ids, so a new message starts only after the previous one is closed.
    if (endStreams) this.#streams.clear();
  }

  #recordToolCall(update: Record<string, unknown>): void {
    if (typeof update.toolCallId !== 'string') return;
    const borrowed = update as {
      title?: unknown;
      kind?: unknown;
      status?: unknown;
      locations?: unknown;
      rawInput?: unknown;
      rawOutput?: unknown;
    };
    const record: ToolCallUpdate = {
      sessionUpdate: 'tool_call_update',
      toolCallId: update.toolCallId,
      ...(typeof borrowed.title === 'string' ? { title: borrowed.title } : {}),
      ...(typeof borrowed.kind === 'string' ? { kind: borrowed.kind } : {}),
      ...(typeof borrowed.status === 'string' ? { status: borrowed.status } : {}),
      ...(Array.isArray(borrowed.locations) ? { locations: borrowed.locations } : {}),
      ...(borrowed.rawInput === undefined ? {} : { rawInput: borrowed.rawInput }),
      ...(borrowed.rawOutput === undefined ? {} : { rawOutput: borrowed.rawOutput }),
    };
    this.#sink.append(record, this.#turnWrite());
  }

  #turnWrite(): TurnWrite {
    return this.#turnSequence === null ? { kind: 'none' } : { kind: 'in', turnSequence: this.#turnSequence };
  }

  #nextMessageId(kind: StreamKind | 'user'): string {
    this.#messageCounter += 1;
    return `agy:${this.#sessionId}:${kind}:${this.#messageCounter}`;
  }
}
