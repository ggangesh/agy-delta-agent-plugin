import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DeltaCli } from './cli.ts';
import { childEnvironment } from '../env.ts';

const execFileAsync = promisify(execFile);

export type FileState = 'off' | 'attaching' | 'mounted' | 'failed' | 'stopped';

/** What became of one folder the session asked to share. */
export interface CheckoutOutcome {
  /** The directory the session asked for. */
  requested: string;
  /** The Git top level that was attached, or null when the folder is not a checkout. */
  directory: string | null;
  reference: string | null;
  state: FileState;
  /** Why files are not attached, kept so `/delta status` can say it rather than only the log. */
  reason?: string;
}

export interface WorktreeAttachmentOptions {
  delta: DeltaCli;
  threadId: string;
  /** Folders to share. Two folders that resolve to the same Git top level are attached once. */
  directories: string[];
  log?(message: string): void;
  /** How long to wait for a mount's ready line before carrying on. */
  mountTimeoutMs?: number;
}

interface Checkout {
  requested: string;
  directory: string | null;
  reference: string | null;
  state: FileState;
  reason: string | null;
  mount: { stop(): void; exited: Promise<number | null> } | null;
  settle: ((outcome: 'ready' | 'stopped') => void) | null;
}

/** The last thing a failed mount said, as a short reason. */
const mountFailureReason = (stderr: string): string | null => {
  const line = stderr.trim().split('\n').at(-1)?.trim() ?? '';
  if (line.length === 0) return null;
  try {
    const parsed = JSON.parse(line) as { error?: { code?: string; message?: string } };
    const error = parsed.error;
    if (error) return `${error.code ?? 'error'}: ${error.message ?? ''}`.trim();
  } catch {
    // Plain text is a perfectly normal thing for the CLI to write.
  }
  return line.slice(0, 200);
};

/**
 * Gives a thread this session's checkouts: for each one, `worktree create` → `worktree attach` →
 * `worktree mount --existing-checkout`, the same sequence the Claude Code plugin runs when it starts
 * recording (`hooks/sharing/checkout.ts`).
 *
 * A mount is connection-owned: it keeps uploading while the session runs and is stopped with SIGTERM
 * when the session ends, which is what makes Delta finish the upload. Attaching is best-effort — a
 * folder that is not a Git checkout, or has no remote Delta can use, records the conversation without
 * files rather than failing the session. Every failure keeps its reason, so `/delta status` can
 * answer "why are there no files?" without someone reading stderr.
 */
export class WorktreeAttachment {
  readonly #options: WorktreeAttachmentOptions;
  readonly #log: (message: string) => void;
  readonly #checkouts: Checkout[] = [];
  /** The checkout being attached right now, so `stop()` can abort it before it is listed. */
  #inFlight: Checkout | null = null;
  #stopped = false;

  constructor(options: WorktreeAttachmentOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  get outcomes(): CheckoutOutcome[] {
    return this.#checkouts.map((checkout) => ({
      requested: checkout.requested,
      directory: checkout.directory,
      reference: checkout.reference,
      state: checkout.state,
      ...(checkout.reason === null ? {} : { reason: checkout.reason }),
    }));
  }

  /** Whether a mount is running, i.e. whether this session is still uploading its files. */
  get running(): boolean {
    return this.#checkouts.some((checkout) => checkout.mount !== null);
  }

  /**
   * Attach and mount every configured folder.
   *
   * `known` carries the references a previous run saved. A reference Delta no longer knows (the
   * checkout was removed, or the repository moved) is replaced with a fresh one instead of leaving
   * the session without files.
   */
  async attach(known: Array<{ reference: string; directory: string }> = []): Promise<CheckoutOutcome[]> {
    if (this.#stopped || this.#checkouts.length > 0) return this.outcomes;
    const seen = new Set<string>();
    for (const requested of this.#options.directories) {
      if (this.#stopped) break;
      const checkout = await this.#attachOne(requested, known, seen);
      if (checkout !== null) this.#checkouts.push(checkout);
    }
    return this.outcomes;
  }

  /** Stop syncing. Delta uploads what is left before it lets each mount go. */
  stop(): void {
    this.#stopped = true;
    const all = this.#inFlight === null ? [...this.#checkouts] : [...this.#checkouts, this.#inFlight];
    for (const checkout of all) {
      // A mount that has not reported ready yet is aborted now rather than after its timeout.
      checkout.settle?.('stopped');
      checkout.settle = null;
      checkout.mount?.stop();
      checkout.mount = null;
      if (checkout.state === 'mounted') checkout.state = 'stopped';
    }
  }

  async #attachOne(
    requested: string,
    known: Array<{ reference: string; directory: string }>,
    seen: Set<string>,
  ): Promise<Checkout | null> {
    const root = await this.#checkoutRoot(requested);
    if (root === null) {
      return { requested, directory: null, reference: null, state: 'off', reason: 'not a Git checkout', mount: null, settle: null };
    }
    if (seen.has(root)) return null;
    seen.add(root);
    const checkout: Checkout = {
      requested,
      directory: root,
      reference: null,
      state: 'attaching',
      reason: null,
      mount: null,
      settle: null,
    };
    this.#inFlight = checkout;
    try {
      let reference = known.find((entry) => entry.directory === root)?.reference ?? null;
      if (reference !== null) {
        try {
          await this.#attachToThread(reference);
        } catch (error) {
          this.#log(
            `the worktree this thread was attached to is no longer usable ` +
              `(${error instanceof Error ? error.message : String(error)}); attaching ${root} again`,
          );
          reference = null;
        }
      }
      if (reference === null) {
        reference = await this.#create(root);
        await this.#attachToThread(reference);
      }
      checkout.reference = reference;
      if (this.#stopped) {
        checkout.state = 'stopped';
        return checkout;
      }
      if ((await this.#startMount(checkout, reference, root)) === 'stopped') {
        // The session ended while the mount was starting; it must not outlive the session.
        this.#log('the session ended while the checkout was mounting, so the mount is stopped');
        checkout.state = 'stopped';
        return checkout;
      }
      checkout.state = 'mounted';
      this.#log(`sharing files from ${root} (${reference})`);
      // An unexpected exit after this point means the checkout stopped uploading silently.
      const mount = checkout.mount;
      void mount?.exited.then((code) => {
        if (checkout.state === 'mounted' && code !== 0) {
          this.#log(`worktree mount ended (${code ?? 'signal'}) for ${root}`);
        }
      });
      return checkout;
    } catch (error) {
      checkout.mount?.stop();
      checkout.mount = null;
      checkout.state = 'failed';
      const message = error instanceof Error ? error.message : String(error);
      // Delta builds a worktree from HEAD, so a checkout with no commit yet cannot be attached.
      const hint = message.includes('no local commit resolves')
        ? ' — Delta needs one commit in this repository before it can attach files; commit once and reopen the session'
        : '';
      checkout.reason = `${message}${hint}`;
      this.#log(`not sharing files for ${root}: ${message}${hint}`);
      return checkout;
    } finally {
      this.#inFlight = null;
    }
  }

  /** The Git checkout root of a session directory, or null when it is not one. */
  async #checkoutRoot(directory: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd: directory,
        env: childEnvironment(),
      });
      const root = stdout.trim();
      if (root.length === 0) {
        this.#log(`${directory} is not a Git checkout, so its files are not shared`);
        return null;
      }
      return root;
    } catch {
      this.#log(`${directory} is not a Git checkout, so its files are not shared`);
      return null;
    }
  }

  async #create(directory: string): Promise<string> {
    const created = await this.#options.delta.json<{ reference?: string }>(['worktree', 'create', directory]);
    if (typeof created.reference !== 'string') {
      throw new Error('Delta did not return a worktree reference for this checkout');
    }
    return created.reference;
  }

  async #attachToThread(reference: string): Promise<void> {
    await this.#options.delta.json(['worktree', 'attach', reference, '--thread', this.#options.threadId]);
  }

  async #startMount(checkout: Checkout, reference: string, directory: string): Promise<'ready' | 'stopped'> {
    try {
      return await new Promise<'ready' | 'stopped'>((resolve, reject) => {
        let stderr = '';
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const settle = (act: () => void): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          checkout.settle = null;
          act();
        };
        timer = setTimeout(
          () => settle(() => reject(new Error('the worktree mount did not become ready'))),
          this.#options.mountTimeoutMs ?? 20_000,
        );
        timer.unref();
        checkout.settle = (outcome) => settle(() => resolve(outcome));
        const mount = this.#options.delta.stream(
          ['--json', 'worktree', 'mount', reference, directory, '--existing-checkout'],
          (line) => {
            let event: Record<string, unknown>;
            try {
              event = JSON.parse(line) as Record<string, unknown>;
            } catch {
              return;
            }
            if (event['operation'] === 'mounted') settle(() => resolve('ready'));
          },
          (message) => {
            this.#log(`worktree mount: ${message}`);
            stderr = message;
          },
        );
        checkout.mount = mount;
        // Exiting before the ready line is a failed mount, not a reason to wait out the timeout.
        void mount.exited.then((code) => {
          settle(() =>
            reject(new Error(mountFailureReason(stderr) ?? `the worktree mount exited (${code ?? 'signal'})`)),
          );
        });
      });
    } catch (error) {
      // A mount that never became ready must not keep running behind a failed attach.
      checkout.mount?.stop();
      checkout.mount = null;
      throw error;
    }
  }
}
