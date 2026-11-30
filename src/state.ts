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
  /** The checkout this session attached to the thread, once one is mounted. */
  worktree?: { reference: string; directory: string };
  outbox: OutboxSnapshot;
}

const EMPTY_OUTBOX: OutboxSnapshot = { nextSequence: 1, queue: [], discarded: [] };

const sanitize = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * Saved state for one produced session, so a crash or restart can continue the same thread.
 *
 * The outbox lives in the same file: sequence numbers and unsent records must be durable together
 * or a restart would either reuse a sequence or lose a record.
 */
export class SessionStore {
  readonly directory: string;

  constructor(directory?: string) {
    this.directory = directory ?? process.env['AGY_DELTA_STATE_DIR'] ?? join(homedir(), '.local', 'state', 'agy-delta');
  }

  pathFor(source: string, externalId: string): string {
    return join(this.directory, sanitize(source), `${sanitize(externalId)}.json`);
  }

  load(source: string, externalId: string): SessionFile | null {
    const path = this.pathFor(source, externalId);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<SessionFile>;
      if (parsed.version !== 1 || typeof parsed.threadId !== 'string') return null;
      return {
        version: 1,
        source: parsed.source ?? source,
        externalId: parsed.externalId ?? externalId,
        threadId: parsed.threadId,
        ...(parsed.url === undefined ? {} : { url: parsed.url }),
        ...(parsed.organization === undefined ? {} : { organization: parsed.organization }),
        ...(typeof parsed.worktree?.reference === 'string' && typeof parsed.worktree?.directory === 'string'
          ? { worktree: { reference: parsed.worktree.reference, directory: parsed.worktree.directory } }
          : {}),
        visibility: parsed.visibility === 'organization' ? 'organization' : 'private',
        outbox: normalizeSnapshot(parsed.outbox),
      };
    } catch {
      return null;
    }
  }

  save(file: SessionFile): void {
    const path = this.pathFor(file.source, file.externalId);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    renameSync(temporary, path);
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
