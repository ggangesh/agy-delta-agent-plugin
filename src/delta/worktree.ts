import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DeltaCli } from './cli.ts';
import { childEnvironment } from '../env.ts';

const execFileAsync = promisify(execFile);

export type FileState = 'off' | 'attaching' | 'mounted' | 'failed' | 'stopped';

export interface WorktreeAttachmentOptions {
  delta: DeltaCli;
  threadId: string;
  /** The checkout the session works in. */
  directory: string;
  log?(message: string): void;
  /** How long to wait for the mount's ready line before carrying on. */
  mountTimeoutMs?: number;
}

/**
 * Gives a thread this session's checkout: `worktree create` → `worktree attach` → `worktree mount
 * --existing-checkout`, the same sequence the Claude Code plugin runs when it starts recording
 * (`hooks/sharing/checkout.ts`).
 *
 * The mount is connection-owned: it keeps uploading while the session runs and is stopped with
 * SIGTERM when the session ends, which is what makes Delta finish the upload. Attaching is
 * best-effort — a folder that is not a Git checkout, or has no remote Delta can use, records the
 * conversation without files rather than failing the session.
 */
export class WorktreeAttachment {
  readonly #options: WorktreeAttachmentOptions;
  readonly #log: (message: string) => void;
  #mount: { stop(): void; exited: Promise<number | null> } | null = null;
  #state: FileState = 'off';
  #reference: string | null = null;
  #directory: string | null = null;
  #stopped = false;
  /** Resolves the mount wait from outside, so stopping does not have to wait for the timeout. */
  #settleMount: ((outcome: 'ready' | 'stopped') => void) | null = null;

  constructor(options: WorktreeAttachmentOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  get state(): FileState {
    return this.#state;
  }

  get reference(): string | null {
    return this.#reference;
  }

  get directory(): string | null {
    return this.#directory;
  }

  /** Whether a mount is running, i.e. whether this session is still uploading its checkout. */
  get running(): boolean {
    return this.#mount !== null;
  }

  /** Attach and mount, or return the reference that is already attached. */
  async attach(knownReference?: string): Promise<string | null> {
    if (this.#state === 'mounted' || this.#state === 'attaching') return this.#reference;
    if (this.#stopped) return null;
    this.#state = 'attaching';
    try {
      const root = await this.#checkoutRoot();
      if (root === null) {
        this.#state = 'off';
        return null;
      }
      this.#directory = root;
      const reference = knownReference ?? (await this.#create(root));
      this.#reference = reference;
      await this.#options.delta.json(['worktree', 'attach', reference, '--thread', this.#options.threadId]);
      const outcome = await this.#startMount(reference, root);
      if (outcome === 'stopped') {
        // The session ended while the mount was starting; it must not outlive the session.
        this.#log('the session ended while the checkout was mounting, so the mount is stopped');
        this.stop();
        this.#state = 'stopped';
        return reference;
      }
      this.#state = 'mounted';
      this.#log(`sharing files from ${root} (${reference})`);
      // An unexpected exit after this point means the checkout stopped uploading silently.
      const mount = this.#mount;
      void mount?.exited.then((code) => {
        if (this.#state === 'mounted' && code !== 0) this.#log(`worktree mount ended (${code ?? 'signal'})`);
      });
      return reference;
    } catch (error) {
      this.#mount?.stop();
      this.#mount = null;
      this.#state = 'failed';
      const message = error instanceof Error ? error.message : String(error);
      // Delta builds a worktree from HEAD, so a checkout with no commit yet cannot be attached.
      const hint = message.includes('no local commit resolves')
        ? ' — Delta needs one commit in this repository before it can attach files; commit once and reopen the session'
        : '';
      this.#log(`not sharing files for this session: ${message}${hint}`);
      return null;
    }
  }

  /** Stop syncing. Delta uploads what is left before it lets the mount go. */
  stop(): void {
    this.#stopped = true;
    // A mount that has not reported ready yet is aborted now rather than after its timeout.
    this.#settleMount?.('stopped');
    this.#settleMount = null;
    this.#mount?.stop();
    this.#mount = null;
    if (this.#state === 'mounted') this.#state = 'stopped';
  }

  /** The Git checkout root of the session directory, or null when it is not one. */
  async #checkoutRoot(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd: this.#options.directory,
        env: childEnvironment(),
      });
      const root = stdout.trim();
      if (root.length === 0) {
        this.#log('not a Git checkout, so this thread will hold the conversation only');
        return null;
      }
      return root;
    } catch {
      this.#log('not a Git checkout, so this thread will hold the conversation only');
      return null;
    }
  }

  async #create(directory: string): Promise<string> {
    const created = await this.#options.delta.json<{ reference?: string }>([
      'worktree',
      'create',
      directory,
    ]);
    if (typeof created.reference !== 'string') {
      throw new Error('Delta did not return a worktree reference for this checkout');
    }
    return created.reference;
  }

  async #startMount(reference: string, directory: string): Promise<'ready' | 'stopped'> {
    try {
      return await new Promise<'ready' | 'stopped'>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.#settleMount = null;
          reject(new Error('the worktree mount did not become ready'));
        }, this.#options.mountTimeoutMs ?? 20_000);
        timer.unref();
        this.#settleMount = (outcome) => {
          clearTimeout(timer);
          this.#settleMount = null;
          resolve(outcome);
        };
        const mount = this.#options.delta.stream(
          ['--json', 'worktree', 'mount', reference, directory, '--existing-checkout'],
          (line) => {
            let event: Record<string, unknown>;
            try {
              event = JSON.parse(line) as Record<string, unknown>;
            } catch {
              return;
            }
            if (event['operation'] === 'mounted') this.#settleMount?.('ready');
          },
          (message) => this.#log(`worktree mount: ${message}`),
        );
        this.#mount = mount;
      });
    } catch (error) {
      // A mount that never became ready must not keep running behind a failed attach.
      this.#mount?.stop();
      this.#mount = null;
      throw error;
    }
  }
}
