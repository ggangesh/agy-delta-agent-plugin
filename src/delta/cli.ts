import { execFile, spawn } from 'node:child_process';
import type { DeltaRecord, Receipt } from './records.ts';
import { childEnvironment } from '../env.ts';

const MAX_BUFFER = 64 * 1024 * 1024;

export class DeltaCommandError extends Error {
  readonly args: string[];
  readonly stderr: string;

  constructor(message: string, args: string[], stderr: string) {
    super(message);
    this.name = 'DeltaCommandError';
    this.args = args;
    this.stderr = stderr;
  }
}

export interface DeltaCliOptions {
  /** Overrides the `delta` on PATH; tests point this at a stub. */
  binary?: string;
}

/** The only interface to Delta: the CLI. Nothing here touches Delta's database. */
export class DeltaCli {
  readonly binary: string;

  constructor(options: DeltaCliOptions = {}) {
    this.binary = options.binary ?? process.env['AGY_DELTA_DELTA_BIN'] ?? 'delta';
  }

  /** Run `delta --json <args>` and parse its JSON result. */
  async json<T = unknown>(args: string[]): Promise<T> {
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          this.binary,
          ['--json', ...args],
          { maxBuffer: MAX_BUFFER, encoding: 'utf8', timeout: 120_000, env: childEnvironment() },
          (error, out, err) => {
            if (error) {
              const detail = typeof err === 'string' ? err.trim() : '';
              reject(new DeltaCommandError(detail || error.message, args, detail));
              return;
            }
            resolve(out);
          },
        );
      });
      return JSON.parse(stdout) as T;
    } catch (error) {
      if (error instanceof DeltaCommandError) throw error;
      throw new DeltaCommandError(error instanceof Error ? error.message : String(error), args, '');
    }
  }

  /** Run a command whose output is a JSON line stream, delivering each line. */
  stream(
    args: string[],
    onLine: (line: string) => void,
    onStderr?: (message: string) => void,
  ): { stop(): void; exited: Promise<number | null> } {
    const child = spawn(this.binary, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnvironment() });
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) onLine(line);
      }
    });
    if (onStderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        const text = chunk.trim();
        if (text) onStderr(text);
      });
    }
    const exited = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
    return {
      stop: () => child.kill('SIGTERM'),
      exited,
    };
  }
}

/** One long-lived `delta thread append` process. Receipts stream while stdin stays open. */
export interface AppendChannelOptions {
  binary?: string;
  threadId: string;
  source: string;
  externalId: string;
  producerName: string;
  onReceipt(receipt: Receipt): void;
  onExit(code: number | null): void;
  onLog(message: string): void;
}

export interface AppendChannelLike {
  write(record: DeltaRecord): void;
  close(): void;
  readonly exitCode: number | null;
}

export class AppendChannel implements AppendChannelLike {
  readonly #child: ReturnType<typeof spawn>;
  #exitCode: number | null = null;

  constructor(options: AppendChannelOptions) {
    const args = [
      '--json',
      'thread',
      'append',
      options.threadId,
      '--source',
      options.source,
      '--external-id',
      options.externalId,
      '--acknowledge',
      'local',
      '--producer-name',
      options.producerName,
    ];
    this.#child = spawn(options.binary ?? 'delta', args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnvironment() });
    let buffer = '';
    this.#child.stdout?.setEncoding('utf8');
    this.#child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          options.onReceipt(JSON.parse(line) as Receipt);
        } catch {
          options.onLog(`unparsed receipt: ${line.slice(0, 200)}`);
        }
      }
    });
    this.#child.stderr?.setEncoding('utf8');
    this.#child.stderr?.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) options.onLog(text);
    });
    this.#child.on('error', (error) => {
      options.onLog(`append process failed: ${error.message}`);
    });
    this.#child.on('close', (code) => {
      this.#exitCode = code;
      options.onExit(code);
    });
  }

  get exitCode(): number | null {
    return this.#exitCode;
  }

  write(record: DeltaRecord): void {
    if (this.#exitCode !== null) return;
    this.#child.stdin?.write(`${JSON.stringify(record)}\n`);
  }

  close(): void {
    this.#child.stdin?.end();
    if (this.#exitCode === null) this.#child.kill('SIGTERM');
  }
}
