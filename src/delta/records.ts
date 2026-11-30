// The record shapes `delta thread append` accepts, confirmed against Delta CLI 0.29.1.
//
// Evidence behind the small surface area (see `spikes/delta-append-probe.mjs`):
// - Only `user_message`, `agent_message`, `agent_thought`, `tool_call_update`, `state_update` and
//   `session_info_update` are accepted. Chunk variants and `usage_update` are rejected with
//   `invalid_record` (non-retryable) and poison that thread's append channel.
// - `session_info_update` is session-scoped and must not carry `turnSequence`.
// - Unknown fields inside an accepted update are tolerated.
// - Records are applied in sequence order; a gap blocks later records until it is filled.

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; [key: string]: unknown }
  | { type: 'resource_link'; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

export interface AgentMessageUpdate {
  sessionUpdate: 'user_message' | 'agent_message' | 'agent_thought';
  messageId: string;
  content: ContentBlock[];
}

export interface ToolCallUpdate {
  sessionUpdate: 'tool_call_update';
  toolCallId: string;
  title?: string;
  kind?: string;
  status?: string;
  locations?: unknown[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface StateUpdate {
  sessionUpdate: 'state_update';
  state: 'running' | 'idle';
  stopReason?: string;
}

export interface SessionInfoUpdate {
  sessionUpdate: 'session_info_update';
  title: string;
}

export type DeltaUpdate =
  | AgentMessageUpdate
  | ToolCallUpdate
  | StateUpdate
  | SessionInfoUpdate;

export interface DeltaRecord {
  schemaVersion: 1;
  sequence: number;
  turnSequence?: number;
  update: DeltaUpdate;
}

// Mirror of a receipt from `delta --json thread append`.
export interface Receipt {
  operation?: 'appended';
  thread_id?: string;
  sequence?: number;
  next_sequence?: number;
  duplicate?: boolean;
  disposition?: 'recorded' | 'duplicate' | 'fenced';
  turn_sequence?: number | null;
  error?: ReceiptError;
}

export interface ReceiptError {
  code: string;
  reason?: string;
  message?: string;
  retryable?: boolean;
  retry_after_ms?: number;
}
