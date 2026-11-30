import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/** Line-delimited JSON-RPC 2.0, as ACP uses it over stdio. */
export type JsonRpcId = number | string;

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'JsonRpcError';
    this.code = code;
    this.data = data;
  }
}

type RequestHandler = (params: unknown) => Promise<unknown>;
type NotificationHandler = (params: unknown) => void;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface RawMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export class JsonRpcPeer {
  readonly label: string;
  readonly #output: Writable;
  readonly #pending = new Map<JsonRpcId, Pending>();
  readonly #requests = new Map<string, RequestHandler>();
  readonly #notifications = new Map<string, NotificationHandler>();
  #nextId = 1;
  #closed = false;

  constructor(options: { input: Readable; output: Writable; label: string }) {
    this.label = options.label;
    this.#output = options.output;
    createInterface({ input: options.input }).on('line', (line) => this.#onLine(line));
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.#requests.set(method, handler);
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.#notifications.set(method, handler);
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new JsonRpcError(-32000, `${this.label} connection is closed`));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#closed) return;
    this.#write({ jsonrpc: '2.0', method, params });
  }

  respond(id: JsonRpcId, result: unknown): void {
    if (this.#closed) return;
    this.#write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    if (this.#closed) return;
    this.#write({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  close(): void {
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      pending.reject(new JsonRpcError(-32000, `${this.label} connection closed`));
    }
    this.#pending.clear();
  }

  #write(message: unknown): void {
    this.#output.write(`${JSON.stringify(message)}\n`);
  }

  #onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const message: RawMessage = parsed;
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === 'string') {
      void this.#onRequest(message.id as JsonRpcId, message.method, message.params);
      return;
    }
    if (hasId) {
      this.#onResponse(message.id as JsonRpcId, message.result, message.error);
      return;
    }
    if (typeof message.method === 'string') {
      this.#notifications.get(message.method)?.(message.params);
    }
  }

  async #onRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    const handler = this.#requests.get(method);
    if (!handler) {
      this.respondError(id, -32601, `Method not found: ${method}`);
      return;
    }
    try {
      this.respond(id, await handler(params));
    } catch (error) {
      if (error instanceof JsonRpcError) {
        this.respondError(id, error.code, error.message, error.data);
      } else {
        this.respondError(id, -32603, error instanceof Error ? error.message : 'internal error');
      }
    }
  }

  #onResponse(id: JsonRpcId, result: unknown, error: unknown): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (isRecord(error) && typeof error.code === 'number' && typeof error.message === 'string') {
      pending.reject(new JsonRpcError(error.code, error.message, error.data));
      return;
    }
    pending.resolve(result);
  }
}
