# AGY ↔ Delta plugin — implementation plan

Status: **P1 implemented** (proxy + recording). P2 (join, context, watch) is not started. AGY and
Delta behaviour below was probed against `agy 1.5.20` and `delta 0.29.1` on macOS; every fact in
§2 and §2a has a script under `spikes/` that reproduces it.

## TL;DR

Build `agy-delta`: a TypeScript/Node program that speaks **ACP** to `agy acp` and records
sessions into Delta threads through the Delta CLI. Two front-ends share one core:

1. **`agy-delta acp` — an ACP proxy.** Your editor (Zed, JetBrains, Xcode, VS Code with the
   community ACP client) is configured to run `agy-delta acp` instead of `agy acp`. The editor
   UI stays native; the proxy records every turn into a Delta thread, injects teammate activity
   into the agent's context, and cancels the AGY turn when someone else takes over.
2. **`agy-delta` — a terminal client.** For people who live in `agy`'s TUI today: prompt,
   streamed output, tool lines, permission prompts, and `/delta share`, `/delta join`,
   `/delta unshare`.

Ship the proxy first (decided: **D1**): it is a few hundred lines on top of the shared core and it
proves the whole Delta chain. The terminal client follows for Claude-Code-level parity, where all
four flows (share, unshare, join, pause) behave the same.

ACP is the only viable surface. AGY's plugin and hook system cannot observe or record
conversation content, and `agy acp` is the only documented, structured stream of a live
session. Details in §1.

## 1. Why ACP, and not the AGY plugin/hook system

| AGY surface | What it gives us | Why it is not enough |
| --- | --- | --- |
| Plugins (`agy plugin install`) | Bundles of skills, agents, rules, MCP servers, hooks | Bundles configuration, not conversation content |
| JSON hooks | Shell scripts at tool-call and loop boundaries | No message text, no thinking, no tool output stream; cannot inject context mid-turn; cannot stop a turn |
| `agy` TUI | The real interactive product | No machine-readable output; only a status-line metadata pipe |
| `agy -p` (headless) | One-shot scriptable runs | No session continuity, no streaming, no turn control |
| **`agy acp`** | **Full ACP session: prompts, streamed messages, thoughts, tool calls, permission requests, cancel, session list/load/resume, title updates, system-prompt injection** | Requires us to *be* an ACP client, i.e. to supply a host |

ACP is also the pattern Delta already models its records on: Delta's `thread append` takes
**ACP v2-shaped updates** (`user_message`, `agent_message`, `agent_thought`,
`tool_call_update`, `state_update`, `session_info_update`), and ACP has an RFD for exactly this
pattern (*Agent Extensions via ACP Proxies*). So the plugin is largely a translation job.

The catch, and the central design constraint: `agy acp` has no built-in UI. Something has to
host it. That is either an existing editor (proxy mode) or our own terminal client.

## 2. What we verified

Each fact below was produced by a real handshake or turn against `agy acp`; the script in
`spikes/acp-probe.mjs` reproduces them.

| # | Fact | How |
| --- | --- | --- |
| F1 | `agy acp` replies `protocolVersion: 1` even when offered 2 | `initialize` |
| F2 | Capabilities: `loadSession: true`; `sessionCapabilities` = resume, close, load, list, additionalDirectories; `promptCapabilities` = image + embeddedContext | `initialize` |
| F3 | AGY's own extension: `_meta.antigravity.systemPrompt.append: true` | `initialize` |
| F4 | `_meta.antigravity.systemPrompt.append` is honoured — a token planted in it appears in the reply | `session/new` + prompt |
| F5 | Auth method ids: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform` | `initialize` |
| F6 | `session/new` returns `sessionId`, models, modes, `configOptions` (model, thought_level, mode) | `session/new` |
| F7 | `available_commands_update` (108 entries on this machine: slash commands plus skills) and `usage_update` arrive after `session/new` or the first prompt | observed |
| F8 | A prompt emits `session_info_update{title}` automatically — free thread titles | observed |
| F9 | Tool calls arrive as `tool_call` with `toolCallId`, `name`, `title`, `kind`, `args`, `rawInput`, `locations`, `status` already `in_progress`, then `tool_call_update` with `rawOutput`, `status: completed` | observed |
| F10 | `agent_message_chunk.content` is a single content **object**, and carries **no** `messageId` | observed |
| F11 | AGY sends **no** `state_update`; the turn ends with the `session/prompt` response `{stopReason, usage}` | observed |
| F12 | A workspace file write ran **without** a `session/request_permission` (AGY's own permission rules applied) | observed |
| F13 | Delta `thread append` rejects records for a thread that is neither shared nor created with an upload intent: error `not_shared`, `retryable: false` | `delta thread append` |
| F14 | Delta CLI 0.29.1 reports contract `min: 8, max: 12`; `--acknowledge local` is offered on `thread append` | `delta --json thread contract`, `--help` |

## 2a. What the append probes settled

The record shapes and recovery rules below came from `spikes/delta-append-probe.mjs`. They are the
reason `src/delta/outbox.ts` looks the way it does.

| # | Fact |
| --- | --- |
| F15 | `thread append` streams receipts while its stdin stays open, so one long-lived process per session serves the whole session |
| F16 | A receipt is `{operation:"appended", sequence, next_sequence, duplicate, disposition, turn_sequence}`; `disposition` is `recorded`, `duplicate` or `fenced` |
| F17 | `session_info_update` is session-scoped: giving it a `turnSequence` yields `invalid_record` (`"session_info_update is session-scoped and takes no turnSequence"`) |
| F18 | A rejected record is non-retryable, gets no sequence in its error envelope, and ends the append process; records before it stay recorded, records after it are not processed. `next_sequence` does not advance, so the same number may be reused with valid content |
| F19 | Records apply in order: sending sequence *n+1* while *n* is still missing just blocks. Recovery is drop-the-offending-record and resend the rest at their own numbers |
| F20 | `disposition: fenced` (a record for a closed turn) consumes the sequence and must not be retried |
| F21 | Unknown fields inside an accepted update are tolerated, so the translator may pass through AGY's extra tool-call fields |
| F22 | End to end, for real: proxy → `agy acp` → Delta recorded a turn (user message, tool call with structured output, agent message) into a thread whose `upload.state` was `uploaded`, and `/delta status` was answered by the proxy without reaching the agent |

## 2b. What the reliability pass settled

All four came from review findings on the P1 code and now have tests.

| # | Fact |
| --- | --- |
| F23 | A receipt is only meaningful for the head of the queue. Records apply in order (F19), so acknowledging a later one would leave a gap that blocks every later record; a repeated receipt for an already-acknowledged record is normal after a resend and must not remove the next record |
| F24 | Ending a session is not the same as ending the turn: closing the append channel first drops whatever was queued but unacknowledged. Draining before exit is what makes the tail of the last turn survive an editor closing, and the drain needs a deadline because a dead append process never acknowledges |
| F25 | A state file that exists but cannot be read is not the same as no state file. Treating it as missing silently starts a second thread and abandons the first one's queue; the file is moved aside and reported instead. State from a newer version stops the session rather than guessing |
| F26 | A worktree mount is connection-owned, so it must not outlive the connection in any path: not when the session closes before the mount is ready, not when readiness times out, and not when a failed attach leaves a mount behind. `delta worktree mount` keeps a checkout mounted and uploading until it is signalled |
| F27 | Delta cannot attach a model to a producer thread. `thread create --model` is refused together with `--source` (`the argument '--source <SOURCE>' cannot be used with '--model <MODEL>'`), `thread append` has no model field, and `thread status` / `thread show` expose none. The model picker in the Delta app selects a Delta model for turns Delta itself runs, so it never shows what Antigravity used. AGY *does* report its model — `session/new` returns `models.currentModelId` plus available models — so the plugin keeps it for `/delta status` and records nothing, because there is nothing to record it into |
| F29 | A mount that exits before its ready line is a failed mount, not a slow one. Waiting out the readiness timeout turned a `worktree_sync_failed` in under a second into a 20-second stall that reported no reason; the exit now fails the attach with the CLI's own message, and the reason is kept for `/delta status` |
| F30 | A saved worktree reference can go stale — the checkout is removed, or the repository moves — and reusing it leaves the thread without files for good. `worktree attach` failing is therefore a signal to create a fresh reference for the current directory, not to give up. The same rule makes a several-repository workspace work: one create/attach/mount per checkout, keyed by Git top level so two paths inside one repository share one mount |
| F31 | A `thread watch` that keeps dying must back off. Delta caps concurrent CLI connections and counts a mount and a watch against it per session, so the old fixed one-second restart was a loop that competed with the sessions it belonged to. Restarts now back off to 30 seconds, reset only after a stream has stayed up, and an `app_unavailable` / connection-limit message is reported as `delta unavailable` in `/delta status` instead of disappearing into stderr |
| F28 | An npm-installed copy cannot run the TypeScript sources: `npm pack` + a global install of a `bin` pointing at `src/cli.ts` fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`, because Node refuses to strip types for files under `node_modules`. `npm link` hides this by running from the checkout. The published package therefore ships compiled `dist/` (`npm run build`), and `prepublishOnly` builds it |

Consequences worth calling out:

- **F1** fixes the wire we speak: v1 in both directions. Delta records are v2-shaped only in
  their `sessionUpdate` names, so the translation is ours, not the editor's.
- **F4** is the mechanism for putting a joined thread's conversation in front of the agent at
  session start, and for warming up any session with thread context. Preferred over the
  standard `sessionCapabilities.systemPrompt` because 1.5.20 does not advertise it.
- **F10** means we synthesise stable `messageId`s. Delta's streaming model (re-send the same
  `messageId` with its full content so far) makes that safe.
- **F11** means the plugin owns turn boundaries: `running` on prompt acceptance, `idle` on the
  prompt response.
- **F12** means permission relaying is a passthrough concern, not the critical path. AGY's
  gates stay intact; the plugin never loosens them.
- **F13** is the sequencing rule that is easy to miss: create the thread with
  `--organization <id> --visibility private` (or `organization`) up front, before the first
  append. Do not rely on sharing first.
- **F14** means "built for 8, accept up to 12": the CLI may already speak newer contracts and
  emit fields this plan has not seen, so unknown record fields must pass through rather than be
  rebuilt into a narrower shape.

## 3. Architecture

```mermaid
flowchart LR
    editor["Editor ACP host (Zed, JetBrains, Xcode)"] --> proxy["agy-delta acp (proxy)"]
    tui["agy-delta (terminal client)"] --> core
    proxy --> core["session core: translate, outbox, watch, state"]
    core --> agy["agy acp (AGY agent)"]
    core --> delta["delta CLI: create, append, watch, mount"]
```

One process hosts two ACP connections in proxy mode: an **agent** connection to the editor and
a **client** connection to `agy acp`. The core is identical in terminal mode, where the
client connection is a TUI instead of an editor.

| Module | Responsibility |
| --- | --- |
| `src/cli.ts` | Subcommands: `acp`, `share`, `unshare`, `join`, `status`, `pause`, `setup`, `org …`, `update`, `doctor` |
| `src/agy/agent.ts` | Spawn `agy acp`, v1 client, session new/load/resume, prompt, cancel, permission + `fs/*` relay |
| `src/proxy.ts` | Agent-side connection to the editor; forwards requests and notifications with id remapping |
| `src/delta/thread.ts` | `thread create --organization … --visibility …`, status, share/invite/unshare, mount, stop |
| `src/delta/outbox.ts` | Sequence allocation, batching, receipts, retry policy, durable queue |
| `src/delta/watch.ts` | `thread watch` subscription, item store, `producer.turn` and `worktrees` events |
| `src/translate/updates.ts` | AGY v1 update → Delta record, coalescing, turn state machine |
| `src/translate/context.ts` | Thread → system-prompt append and per-prompt teammate context |
| `src/session.ts` | The state machine tying session, sequence, turn and cancellation together |
| `src/state.ts` | On-disk state under `~/.local/state/agy-delta/`, atomic writes, recovery rules |
| `test/` | Scripted fake `agy acp` + recorded fixtures, so translation tests are deterministic |

Runtime (D3, decided): **TypeScript on Node.js**. Node 24 LTS or newer, ESM, `node:test` for
tests, `tsc --noEmit` for type-checking in CI. During development the source runs directly on
Node — type stripping is stable, so `node src/cli.ts` needs no build step — which constrains the
code to erasable TypeScript syntax (`tsconfig` sets `erasableSyntaxOnly`,
`verbatimModuleSyntax`, `module: nodenext`): no enums, no runtime namespaces, no parameter
properties. Distribution is an npm `bin` entry, like `delta` itself. `TODO.md` tracks the
TypeScript learning path and the Node-versus-Bun-versus-Deno investigation behind this choice;
Bun 1.4.5 runs this workload too and is allowed as a local dev runner, but Node is the
supported runtime. `@agentclientprotocol/sdk` provides v1 types for the AGY connection and, via
`experimental/v2`, the exact `SessionUpdate` shapes Delta records carry — so record building is
type-checked against the same schema Delta uses. Nothing in the plugin reads or writes Delta's
database; the CLI is the only interface.

## 4. Translation: AGY ACP v1 → Delta records

| AGY emits | We record | Rule |
| --- | --- | --- |
| `session/prompt` accepted | `user_message` | Written before forwarding, so a failed forward does not lose the user's text |
| `user_message_chunk` | `user_message` | Accumulate per `messageId`; re-send full `content` array |
| `agent_message_chunk` | `agent_message` | Same. `content` object becomes a one-element array |
| `agent_thought_chunk` | `agent_thought` | Same |
| `tool_call` | `tool_call_update` | Create by `toolCallId`; pass `title`, `kind`, `status`, `locations`, `rawInput` |
| `tool_call_update` | `tool_call_update` | Update by `toolCallId`; pass `status`, `rawOutput` |
| `session_info_update` | `session_info_update` | Thread title. Session-scoped: no `turnSequence` (F17) |
| `available_commands_update` | — | Dropped; Delta has no command concept |
| `usage_update`, `usage` in prompt result | — | Dropped; no Delta surface |
| `plan` / `current_mode_update` / `config_option_update` | — | Dropped for now; revisit if Delta grows a plan surface |

Turn and streaming rules:

- **Turn boundaries.** On prompt acceptance, write `state_update{running}` whose `turnSequence`
  equals its own `sequence`, then the user message, then every record of that turn carries the
  same `turnSequence`. On the prompt response, flush and write `state_update{idle}`.
- **Coalescing.** Delta rejects chunk updates, so each message flushes at most every ~250 ms,
  and immediately on any non-message update or at turn end: same `messageId`, full content so
  far. A turn costs tens of records, not thousands.
- **Synthesised message IDs.** `agy:<sessionId>:<kind>:<n>`, advancing when a non-chunk update
  interrupts a stream (F10).
- **Cancellation.** A host cancel, a Delta Stop, or supersession sends `session/cancel` to AGY
  and closes the turn with `idle`. Records that come back `fenced` are dropped, never retried.

## 5. Delta lifecycle rules the plugin must encode

1. **Contract handshake (F14).** Built for contract 8, accept 8–12. Refuse to start when
   `max < 8` (tell the user to update Delta) or `min > 8` (tell them to update the plugin), and
   pass unknown record fields through unchanged.
2. **Upload intent first (F13).** `thread create --source agy-delta --external-id <agy session
   id> --organization <id> --visibility private` (or `organization` in team mode), then append.
   Sharing is `thread share` / `thread invite` afterwards and does not change the thread id.
3. **Sequences are permanent.** Persist `nextSequence` and the unsent queue under
   `~/.local/state/agy-delta/<source>/<external-id>/` before sending. Delete a record only on
   `recorded` or `duplicate`. If state is lost, start a new session id — never restart at 1.
4. **Retry only when allowed.** Use `error.retryable` and `retry_after_ms`; otherwise pause and
   surface the error. `fenced` means the turn was taken over: stop the turn, drop the batch.
5. **Watch while the turn runs.** Keep `thread watch --source … --external-id … --participate
   "Antigravity"` open for the session's life; it also ends our turn if we crash.
6. **Worktrees.** Share mode: `worktree create` + `worktree attach` + `worktree mount
   --existing-checkout` on the user's checkout, SIGTERM on exit to flush uploads. Join mode:
   mount into a new independent folder (below), never into a checkout the user already has open.
   The mount belongs to the connection, so every exit path stops it (F26) and closing a session
   waits for a pending attach before it gives up on it.
7. **Ending a session waits for the queue (F24).** Closing the editor is not a reason to lose the
   last records: drain the outbox with a deadline, then stop the channel, then the mount. Anything
   still queued stays in the saved state for the next run of that thread.
8. **Supersession.** On `producer.turn` superseded: cancel AGY, close the turn, drop late
   output. `delta thread stop` from another client must work the same way.
9. **Context, never a turn.** Teammate activity is injected as context only: thread summary in
   the system-prompt append at session start, newer items prepended to the next prompt. It is
   never sent as a `session/prompt` of its own.

### Join puts the thread in a new independent folder (D2)

Checked against Delta's own documentation; it already describes this model, so the plugin is
following Delta's model rather than working around an editor:

- **Delta creates isolated checkouts on join.** Opening a shared thread in the desktop app
  "creates isolated checkouts for any attached projects, even if you already have the
  repositories on your machine". A fresh folder is the native behaviour, not a plugin quirk.
- **Delta owns checkout locations.** Managed checkouts live inside a `.delta/` directory when a
  local clone is connected to Delta, otherwise in a fully-managed directory, and the app shows
  the path when you click the project name. The plugin must never assume a path; it uses the
  `directory` reported by `thread mount`.
- **`thread mount --join` is the documented join mode** — "report an explicit join attempt, not
  background mount maintenance". Use it for joins, plain `thread mount` for reconnects.
- **`worktree list --thread THREAD`** lists a shared thread's mountable worktrees, and
  **`worktree mount REFERENCE DIRECTORY`** mounts one into a directory we choose — the escape
  hatch when the checkout must land exactly on the folder the editor has open.
- **Checkouts are prepared for you.** Delta runs `.agents/prepare` (or `.delta/prepare`) and
  applies `.agents/linked` symlinks in every new checkout, so a join inherits the project's
  setup. The plugin must not hand-roll checkouts or run prepare itself.
- **Managed checkouts are not Git worktrees** — "Delta does not use git worktrees for its managed
  checkouts, despite the similar name". Nothing the plugin tells AGY may assume `git worktree`
  semantics for those paths.
- **Archiving deletes managed checkouts** and recreates them on demand, so join state must
  tolerate a missing checkout between sessions: re-mount with the same owner instead of failing.
- **Browser participants have no shell.** A turn runs wherever the sender uses Delta, so running
  AGY in a thread joined only in a browser is out of scope. Recording is unaffected.

Flow:

1. `agy-delta join <link> [--dir DIR]` checks access with `thread status`, creates `DIR` (default
`./<thread-slug>`, refused if it already holds a different join), writes
`.delta/agy-delta.json` — thread id, share link, source, stable mount owner, kept out of Git the
way `.delta/settings.json` is — and prints `DIR` with the one-line editor setup. No mount and no
background process: a mount that exits takes its checkouts with it, so the mount's life has to
belong to the session that uses it.
2. `agy-delta acp` started in `DIR` reads the file and owns the mount for its own lifetime:
`thread mount <thread> --owner <owner> --join`, wait for the ready line, pass the reported
`directory` to AGY as `cwd`. A stable owner id makes reopening the folder reuse the same
checkouts.
3. Closing the editor stops the proxy, which SIGTERMs the mount: changes upload, checkouts go.
The join file stays, so reopening the folder reconnects to the same thread and owner.

One detail stays open for the P2 spike, with both paths already available in the CLI: for a
**single-worktree thread**, `worktree mount REFERENCE DIR` can land the checkout exactly on the
folder the editor has open, so file tree and agent agree; for **multi-worktree threads** the
editor has to open the `thread mount` directory instead, because that folder is the one holding
a link per worktree. Test both in Zed before choosing.

## 6. Phases

Estimates are rough and assume one person full-time.

**P0 — plan and probe (done).** This document plus `spikes/acp-probe.mjs`.

**P1 — proxy + recording. Implemented.**

Shipped: `agy-delta acp` (transparent ACP proxy over `agy acp`), the Delta session core, the
durable outbox with sequence recovery, a `thread watch` per session, `/delta
share|unshare|status|stop` handled in the proxy, `agy-delta doctor`, and tests: unit tests for the
translator and outbox, an end-to-end test that drives the proxy as an editor against scripted
`agy` and `delta` binaries, and a supersession test.

Supersession is real: a `producer.turn` event with `status: superseded` (what Delta's Stop button
produces, and what another client's takeover produces) makes the proxy send `session/cancel` to
AGY, drop buffered output, and skip the `idle` record. Verified by hand: `delta thread stop`
mid-turn returned `stopReason: cancelled` from AGY and the transcript had no late `idle`. Note
that `thread stop` answers `stopped: false` while a brand-new thread is still uploading — a no-op
stop means nothing was running, and the watch event is the authority.

Not in P1 — see §9: worktree attachment (the thread has the conversation, not the files), the
join flow, `session/load` history import, permission relay, and `/delta share` against real
Delta.

Remaining P1 acceptance check: register the proxy in a real editor (Zed `agent_servers`), run one
prompt, and compare `delta thread show` with the panel transcript.

**P2 — join, context, offline (~4–5 days).** Upload-intent creation, the `agy-delta join` folder
flow, system-prompt context, teammate activity injection, offline recording and `reload_required`
handling, crash recovery from the outbox.
Acceptance: two machines, one shares from the proxy; on the other, `agy-delta join <link> --dir
~/dev/thread-x` creates the folder with its join file, and opening that folder in Zed and
prompting produces a reply that reflects the thread's prior conversation and files; edits from
both sides converge; closing the editor uploads and removes the checkouts; pulling the network
mid-turn neither loses nor duplicates records.

**P3 — terminal client (~6–9 days).** Own ACP client with prompt, streamed transcript, tool
lines, permission prompts, model/thinking pickers, `/delta share|unshare|join|pause`, session
resume. Deliberately narrower than AGY's TUI; no attempt to reimplement `/rewind`, voice,
artifacts or the diff viewer.
Acceptance: a full session in the terminal — share, teammate prompt arrives as context, turn
taken over and stopped, resume after `Ctrl+C`, join from a link — with no editor installed.

**P4 — polish.** `doctor`, plugin self-update notice, Windows, privacy statement, docs, telemetry
(decision **D5**), release automation.

Not in scope now: subagent child threads (AGY 1.5.20 advertises no `subagents` capability —
revisit when it emits `subagent_update`), AGY slash-command replication, images beyond
pass-through, and AGY-skill/adapter packaging.

## 7. Decisions

- **D1 — front-end order. Decided: proxy first (P1).** Editor users get sharing and recording on
the shared core; the terminal client follows in P3. Nothing in P1 depends on the TUI, so the
proxy also becomes the CI-testable surface for the translation layer.
- **D2 — join semantics in an editor. Decided: a new independent folder.** Joining materialises a
fresh folder with the thread's checkouts and a `.delta/agy-delta.json` join file; the editor is
opened on that folder. Nothing is moved out of a workspace the user already has open. Mechanics
in [§5](#join-puts-the-thread-in-a-new-independent-folder-d2).
- **D3 — runtime. Decided: TypeScript on Node.js** (24 LTS or newer; dev on 26). Bun 1.4.5 is
allowed as a local dev runner but is not the support baseline. Findings and the comparison live
in `TODO.md`.
- **D4 — terminal client scope.** Is a deliberately narrow TUI acceptable in P3, or is full AGY
  TUI parity expected? The latter is a product, not a plugin.
- **D5 — telemetry.** `delta-claude` emits product telemetry (no content). Same here, opt-in, or
  none?
- **D6 — upstream conversation.** AGY speaks ACP v1 and exposes extensions only through `_meta`.
  Worth filing two asks: standard `sessionCapabilities.systemPrompt`, and `messageId` on
  chunks (F10) so we stop synthesising IDs.

## 8. Risks

| Risk | Mitigation |
| --- | --- |
| `agy acp` is versioned and undocumented at the wire level; `_meta.antigravity` may move | Pin a minimum AGY version, feature-detect from `initialize`, and degrade (record without context injection) rather than fail |
| Delta CLI contract bumps (8–12 in 0.29.1) | Contract handshake at startup, explicit "update Delta" message, translation isolated behind one module |
| Editors differ in ACP conformance (this proxy sits between two of them) | Forward unknown fields unchanged; keep a scripted fake agent and fixtures from real editors in `test/` |
| Terminal client scope creep | P3 ships a narrow client by design; anything AGY-TUI-specific stays out |
| Permission behaviour surprises (F12: writes auto-approved) | The plugin never loosens AGY's gates and relays requests only when they appear; document what AGY decides |

## 9. Future scope

Deferred from P1 on purpose, roughly in the order I would take them. Each row says what is missing
today, so a later reader does not have to rediscover it.

| Item | Missing today | Why it waits |
| --- | --- | --- |
| **Join flow** | No way to join someone else's thread from an editor. | Depends on the mount lifecycle; the D2 folder design in §5 is already specified. |
| **`session/load` history import** | Resuming an AGY session replays history that we do not record, so a loaded session's earlier turns are missing from Delta. | Needs a replay path that writes history records without opening a turn. |
| **Permission relay** | Forwarded if AGY ever asks, but no probe has produced `session/request_permission` (F12), so it is untested. | Blocks on finding a command that triggers a permission request; the code denies safely when the editor cannot answer. |
| **`/delta share` against real Delta** | Exercised only against the fake CLI. | Needs a throwaway thread and an org to verify invitations end to end. |
| **Terminal client (P3)** | Editor users only; `agy`'s own TUI records nothing. | Deliberately after the proxy, which is the CI-testable surface for the translation layer. |
| **Subagent child threads** | Subagents show up as ordinary tool calls, if at all. | AGY 1.5.20 advertises no `subagents` capability. |
| **Session identity hardening** | State files are named by a sanitised external id, so two ids that differ only in punctuation would collide. | Needs a hashed suffix and a migration; AGY session ids are UUID-like, so this is a real-but-rare collision, not a live bug. |
| **Bounded outbox** | The queue is unbounded; a Delta outage while AGY keeps working grows it. | Truncating records would lose conversation, so the right answer is a documented limit and a warning, not a drop. |
| **ACP Registry listing** | `registry/agy-delta/` passes the registry's schema, id, version, icon and npm checks, and its auth check on a machine with `agy` installed. It cannot pass on registry CI: the check launches the entry with a fresh `HOME` and no `agy`, and a proxy must forward `initialize` to its successor before answering, so it replies `-32000 agy acp connection closed`. | Needs a registry or client concept for a proxy, or an accepted entry documented as requiring `agy` and `delta`; the entry is prepared and the proposal is drafted, not filed. |
| **Multi-checkout auto-discovery** | A workspace of sibling repositories is shared only when each one is passed as `--checkout`; guessing is not attempted. | Discovery rules differ by workspace shape (Cargo, monorepo, sibling repos) and attaching the wrong checkout is worse than asking. |
| **Update notice, Windows, packaging** | Published as `agy-delta` on npm (`dist/` build); no self-update, installer or Windows check. | P4 polish. |

Worktree attachment is implemented, following the Claude Code plugin (`hooks/sharing/checkout.ts`):
`worktree create` → `worktree attach --thread` → `worktree mount --existing-checkout`, mounted for
the life of the session and stopped with SIGTERM at the end so Delta finishes uploading. It
matches the reference plugin's defaults: recording goes to a private thread, so files sync
privately too, and nothing is visible to anyone until the thread is shared. `--files off` (or
`AGY_DELTA_FILES=off`) records the conversation only.

Two constraints found while verifying it: Delta builds the worktree from `HEAD`, so a repository
with no commits cannot attach files (the plugin logs that and keeps recording), and a checkout
needs a Git remote Delta can use.

The reliability pass that followed the P1 review is in `src/state.ts`, `src/delta/outbox.ts` and
`src/delta/worktree.ts`; the rules it settled are F23–F26 in §2b. What it deliberately did *not*
change is listed above as session identity and bounded outbox.

## Appendix — reproduce

```sh
node spikes/acp-probe.mjs                     # AGY handshake + capabilities summary
node spikes/acp-probe.mjs --prompt "say hi"   # + the real update stream of one turn
node spikes/acp-probe.mjs --system-append "End replies with WARMUP-OK" --prompt "hello"

node spikes/delta-append-probe.mjs --delete   # record shapes, receipts, poison/gap recovery

npm test                                      # translator, outbox, and the proxy end to end
npm run check                                 # tsc --noEmit
node src/cli.ts doctor                        # delta contract, delta, org, agy
```

## References

Delta, CLI and plugin contract:

- <https://delta.dev/docs/cli/build-a-plugin> — records, sequences, receipts, outbox, subagents
- <https://delta.dev/docs/cli/get-started> — command surface, worktrees, `thread mount`
- <https://delta.dev/docs/cli/claude-code> — the reference plugin's user-facing behaviour
- <https://delta.dev/docs/concepts/worktrees> — checkout locations, `.agents/prepare`,
  `.agents/linked`, managed checkouts are not Git worktrees
- <https://delta.dev/docs/collaboration/collaborate-thread> — joining, access, where the agent runs

Antigravity:

- <https://antigravity.google/docs/ide/extensions/acp/> — `agy acp`, capabilities, flags, auth
- <https://antigravity.google/docs/projects/> — projects, `--project`, multi-folder workspaces
- <https://antigravity.google/docs/cli/using/> — CLI settings and keybindings
- <https://antigravity.google/docs/features/?tab=cli> — subagents, hooks, plugins, headless mode

Agent Client Protocol:

- <https://agentclientprotocol.com/protocol/v1/prompt-turn> — v1 update variants and turn lifecycle
- <https://agentclientprotocol.com/protocol/v1/session-setup> — sessions, `systemPrompt`, roots
- <https://agentclientprotocol.com/protocol/v2/prompt-lifecycle> — the v2 names Delta records use
- <https://agentclientprotocol.com/rfds/proxy-chains> — agent extensions via ACP proxies

Runtimes:

- <https://nodejs.org/api/typescript.html> — type stripping and its syntax limits
- <https://bun.com/docs/runtime/nodejs-apis> — Bun's Node compatibility matrix
