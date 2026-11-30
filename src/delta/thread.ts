import type { DeltaCli } from './cli.ts';

export type Visibility = 'private' | 'organization';

export interface ThreadInfo {
  threadId: string;
  organization: string;
  visibility: Visibility;
  url?: string;
}

export interface ThreadStatus {
  thread_id?: string;
  url?: string;
  visibility?: Visibility;
  upload?: { state?: string; organization_id?: string; error?: string | null };
  access?: { state?: string; is_owner?: boolean };
  producer?: { source?: string; external_id?: string; next_sequence?: number; turn?: unknown };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/** The organization a new thread uploads to. */
export async function currentOrganization(delta: DeltaCli): Promise<string> {
  const result = await delta.json<{ organization?: { id?: string } }>(['org', 'current']);
  const id = isRecord(result) && isRecord(result.organization) ? result.organization['id'] : undefined;
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('Delta reported no current organization. Run `delta org switch <id>` first.');
  }
  return id;
}

/**
 * Create the thread this session records into.
 *
 * The upload intent (`--organization` plus `--visibility`) is not optional: without it Delta
 * rejects every append with `not_shared`, because the thread exists only on this computer.
 */
export async function createThread(
  delta: DeltaCli,
  options: {
    source: string;
    externalId: string;
    organization?: string;
    visibility?: Visibility;
  },
): Promise<ThreadInfo> {
  const organization = options.organization ?? (await currentOrganization(delta));
  const visibility = options.visibility ?? 'private';
  const result = await delta.json<{ thread_id?: string; url?: string }>([
    'thread',
    'create',
    '--source',
    options.source,
    '--external-id',
    options.externalId,
    '--organization',
    organization,
    '--visibility',
    visibility,
  ]);
  if (typeof result.thread_id !== 'string') {
    throw new Error('Delta did not return a thread id for the new session.');
  }
  return {
    threadId: result.thread_id,
    organization,
    visibility,
    ...(typeof result.url === 'string' ? { url: result.url } : {}),
  };
}

/** Share with the organization, or invite specific people. */
export async function shareThread(
  delta: DeltaCli,
  threadId: string,
  options: { emails?: string[]; visibility?: 'organization' } = {},
): Promise<{ url?: string; invitations?: unknown }> {
  if (options.emails && options.emails.length > 0) {
    const invitations = await delta.json<{ url?: string }>(['thread', 'invite', threadId, ...options.emails]);
    return {
      ...(typeof invitations.url === 'string' ? { url: invitations.url } : {}),
      invitations,
    };
  }
  const shared = await delta.json<{ url?: string }>(['thread', 'share', threadId, '--visibility', options.visibility ?? 'organization']);
  return typeof shared.url === 'string' ? { url: shared.url } : {};
}

export async function unshareThread(delta: DeltaCli, threadId: string): Promise<void> {
  await delta.json(['thread', 'unshare', threadId]);
}

export async function stopThread(delta: DeltaCli, threadId: string): Promise<void> {
  await delta.json(['thread', 'stop', threadId]);
}

export async function threadStatus(
  delta: DeltaCli,
  threadId: string,
  source: string,
  externalId: string,
): Promise<ThreadStatus> {
  return delta.json<ThreadStatus>(['thread', 'status', threadId, '--source', source, '--external-id', externalId]);
}
