import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DeltaRecord } from './delta/records.ts';
import type { OutboxSnapshot, OutboxStore } from './delta/outbox.ts';

export interface SessionFile {
  version: 1;
  source: string;
  externalId: string;
  threadId: string;
  url?: string;
  organization?: string;
  visibility: 'private' | 'organization';
  /** The checkouts this session attached to the thread, once mounted. */
  worktrees?: Array<{ reference: string; directory: string }>;
  /** @deprecated 0.1.0 wrote a single checkout here; still read so old state resumes with its files. */
  worktree?: { reference: string; directory: string };
  outbox: OutboxSnapshot;
}

const EMPTY_OUTBOX: OutboxSnapshot = { nextSequence: 1, queue: [], discarded: [] };

const isWorktreeReference = (value: unknown): value is { reference: string; directory: string } => {
  const entry = value as { reference?: unknown; directory?: unknown } | null | undefined;
  return typeof entry?.reference === 'string' && typeof entry?.directory === 'string';
};

/**
 * The checkouts saved for this session.
 *
 * 0.1.0 wrote one under `worktree`; both shapes are read so a state file written by either version
 * resumes with its files instead of attaching a second worktree to the same thread.
 */
const normalizeWorktrees = (worktrees: unknown, legacy: unknown): Array<{ reference: string; directory: string }> => {
  if (Array.isArray(worktrees)) {
    const list = worktrees
      .filter(isWorktreeReference)
      .map((entry) => ({ reference: entry.reference, directory: entry.directory }));
    if (list.length > 0) return list;
  }
  return isWorktreeReference(legacy) ? [{ reference: legacy.reference, directory: legacy.directory }] : [];
};

const sanitize = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_');

/** Distinguishes one process's temporary file from another's, even for the same session. */
let temporaryWrite = 0;

/**
 * Saved state for one produced session, so a crash or restart can continue the same thread.
 *
 * The outbox lives in the same file: sequence numbers and unsent records must be durable together
 * or a restart would either reuse a sequence or lose a record.
 */
export class SessionStore {
  readonly directory: string;
  readonly #log: (message: string) => void;

  constructor(directory?: string, log?: (message: string) => void) {
    this.directory = directory ?? process.env['AGY_DELTA_STATE_DIR'] ?? join(homedir(), '.local', 'state', 'agy-delta');
    this.#log = log ?? (() => {});
  }

  pathFor(source: string, externalId: string): string {
    return join(this.directory, sanitize(source), `${sanitize(externalId)}.json`);
  }

  /**
   * Load this session's saved state, or null when there is none.
   *
   * A file that exists but cannot be used is *not* the same as no file: treating it as missing would
   * quietly start a second thread and abandon the first one's queued records. Unusable files are
   * moved aside (so nothing is destroyed) and reported; state written by a newer version stops the
   * session instead, because guessing would duplicate a thread.
   */
  load(source: string, externalId: string): SessionFile | null {
    const path = this.pathFor(source, externalId);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      throw new Error(`cannot read session state ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    let parsed: Partial<SessionFile>;
    try {
      parsed = JSON.parse(raw) as Partial<SessionFile>;
    } catch {
      return this.#quarantine(path, 'it is not valid JSON');
    }
    if (typeof parsed.version === 'number' && parsed.version > 1) {
      throw new Error(
        `session state ${path} was written by a newer agy-delta (version ${parsed.version}); upgrade agy-delta, or move the file aside to start a new thread`,
      );
    }
    if (parsed.version !== 1 || typeof parsed.threadId !== 'string') {
      return this.#quarantine(path, 'it is not a version 1 session file');
    }
    return {
      version: 1,
      source: parsed.source ?? source,
      externalId: parsed.externalId ?? externalId,
      threadId: parsed.threadId,
      ...(parsed.url === undefined ? {} : { url: parsed.url }),
      ...(typeof parsed.organization === 'string' ? { organization: parsed.organization } : {}),
      ...(normalizeWorktrees(parsed.worktrees, parsed.worktree).length === 0
        ? {}
        : { worktrees: normalizeWorktrees(parsed.worktrees, parsed.worktree) }),
      visibility: parsed.visibility === 'organization' ? 'organization' : 'private',
      outbox: normalizeSnapshot(parsed.outbox),
    };
  }

  save(file: SessionFile): void {
    const path = this.pathFor(file.source, file.externalId);
    mkdirSync(dirname(path), { recursive: true });
    // A per-write temporary name: two writers of the same session must not rename each other's file.
    temporaryWrite += 1;
    const temporary = `${path}.${process.pid}.${temporaryWrite}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    renameSync(temporary, path);
  }

  /** Keep an unusable file for recovery, so nothing is lost and the reason is on the record. */
  #quarantine(path: string, reason: string): null {
    const kept = `${path}.corrupt-${Date.now()}`;
    try {
      renameSync(path, kept);
      this.#log(`session state ${path} is unusable (${reason}); kept it as ${kept} and started a new thread`);
    } catch (error) {
      this.#log(
        `session state ${path} is unusable (${reason}) and could not be moved aside: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }

  /** A store view bound to one session file, handed to the outbox. */
  outboxStore(file: SessionFile): OutboxStore {
    return {
      load: () => file.outbox,
      save: (snapshot) => {
        file.outbox = snapshot;
        this.save(file);
      },
    };
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const normalizeSnapshot = (value: unknown): OutboxSnapshot => {
  if (!isRecord(value)) return { ...EMPTY_OUTBOX };
  const nextSequence = typeof value['nextSequence'] === 'number' ? value['nextSequence'] : 1;
  const queue = Array.isArray(value['queue']) ? (value['queue'] as DeltaRecord[]) : [];
  const discarded = Array.isArray(value['discarded']) ? (value['discarded'] as DeltaRecord[]) : [];
  return { nextSequence, queue, discarded };
};

export const emptyOutbox = (): OutboxSnapshot => ({ ...EMPTY_OUTBOX, queue: [], discarded: [] });
