# TODO

Working list, kept separate from the implementation plan in `PLAN.md`. Two tracks: the
TypeScript ground work (**D3**), and the runtime investigation behind choosing Node.

## Decisions already taken

- [x] **D1** Proxy first; terminal client in P3. See `PLAN.md` §7.
- [x] **D2** Join creates a new independent folder. See `PLAN.md` §5.
- [x] **D3** TypeScript, running on Node.js.

## 0. Where P1 landed (read this first)

- [x] `agy-delta acp` proxy: transparent to the editor, records each turn, answers `/delta …`.
- [x] Durable outbox: sequences persisted before send, receipts drive removal, poison records
  dropped and the rest resent.
- [x] `thread watch` per session: a takeover (Delta Stop included) cancels the running AGY turn
  and drops late output.
- [x] Tests: `npm test` (translator, outbox, end-to-end proxy, supersession, files, state).
- [x] `agy-delta doctor` for the Delta contract, Delta, org and `agy`.
- [x] Worktree attachment: `worktree create` → `attach --thread` → `mount --existing-checkout`, stopped on
  exit so Delta finishes uploading (`PLAN.md` §9).
- [x] Reliability pass after review: outbox acknowledges only the queue head and drains before exit,
  state files are quarantined rather than silently replaced, a mount cannot outlive the session
  (`PLAN.md` §2b, F23–F26).
- [x] `/delta status` reports the model Antigravity chose, including mid-session switches (`PLAN.md` F27).
- [x] Publishable package: `dist/` build (an npm install cannot run the TypeScript sources, F28),
  `LICENSE`, and a test that keeps `src/version.ts` equal to `package.json`.
- [x] Upstream-issue pass (delta-claude #45, #46, #37, #52, #25): a mount failure now keeps its reason
  for `/delta status`, a mount that exits fails fast instead of waiting 20 s, the watcher backs off and
  reports `delta unavailable`, `PATH` uses the platform separator, a stale worktree reference is
  replaced, and `--checkout` shares several repositories (`PLAN.md` §2b, F29–F31).
- [x] Published to npm as `agy-delta@0.1.0` — the artifact an editor installs and a registry entry
  would point at. Verified by packing from the registry, installing into a temporary prefix, and
  running `version`, `doctor` and an `initialize` handshake.
- [ ] Publish `0.2.0` (mount failure reasons, watcher backoff, `--checkout`) and re-run the registry's
  two checks before filing the entry, which now pins that version.
- [x] Repository is public, so the `LICENSE` blob a registry entry cites as `license_url` resolves.
- [ ] Still needed for the ACP Registry: proxy support on their side. The auth check launches the
  agent in a sandbox with no `agy`, so a proxy entry cannot pass. Proposal drafted, not filed.
- [ ] Join flow, `session/load` history import, permission relay, `/delta share` on real Delta.
- [ ] Run it in a real editor (Zed `agent_servers`) and compare with `delta thread show`.
- [ ] Session identity by hash, bounded outbox queue (`PLAN.md` §9 — deliberately not done).

Good files to read before writing more: `src/translate/updates.ts` (the whole translation is
here), `src/delta/outbox.ts` (the recovery rules), `src/proxy.ts` (the forwarding surface).

## 1. TypeScript: learn and revise

Ordered so each step is something this repo actually uses. Nothing here is optional polish: the
translation layer is where a type mistake turns into a dropped turn or a corrupt thread.

### 1.1 Types you will write on day one

- [ ] **Literal unions and discriminated unions.** Every ACP `sessionUpdate` is one; Delta's
  record `update` is one. Practise modelling `SessionUpdate` as a union and switching on it.
  Exhaustiveness: a `default` branch that assigns to `never` so adding a variant fails the build.
  <https://www.typescriptlang.org/docs/handbook/2/narrowing.html>
- [ ] **Narrowing and `unknown` at the edges.** JSON-RPC payloads arrive as `unknown`. Rule for
  this repo: no `any`; parse, narrow, or fail loudly. Practise with `hasOwnProperty` checks and
  small type guards, not casts.
- [ ] **Optional vs nullable.** ACP patches distinguish "field omitted" from "field set to
  null" (`content: null` clears a message). Model it as `field?: T | null` and never collapse the
  two with `??` or `= null` defaults.
- [ ] **Generics, lightly.** Enough to write `Result<T, E>` and an `Outbox<T>`; no clever
  conditional types. <https://www.typescriptlang.org/docs/handbook/2/generics.html>
- [ ] **`satisfies` and `as const`** for command tables and event maps, so a typo in a method name
  is a compile error rather than a silent no-op.

### 1.2 tsconfig and the module system

- [ ] `strict: true`, plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` — the
  second one is what catches `field?: T | null` mistakes.
- [ ] `module: "nodenext"`, `"type": "module"` in `package.json`, and **explicit `.ts`
  extensions in imports**. Node does not guess extensions.
- [ ] `verbatimModuleSyntax: true` and `import type` for type-only imports. Without the `type`
  keyword, a type import becomes a runtime import and fails.
- [ ] `erasableSyntaxOnly: true`: keeps the source runnable as-is. Know what is *not* erasable —
  `enum`, namespaces with runtime code, parameter properties, decorators. Use `const` objects and
  union types instead of enums.
- [ ] `tsc --noEmit` in CI for type-checking; `node src/cli.ts` for running. No build step in
  development. <https://nodejs.org/api/typescript.html> <https://www.typescriptlang.org/tsconfig/>

### 1.3 Ecosystem

- [ ] **Package manager.** npm 11.20 and pnpm 11.12 are both installed. Pick one (suggestion: npm,
  fewest moving parts for contributors), commit one lockfile, set `engines: { node: ">=24" }`.
- [ ] **`bin` entry and how editors launch us.** Zed, JetBrains and Xcode need an absolute path
  and do not inherit the shell's `PATH`; know what `npm link` / `npm i -g` put on disk.
- [ ] **Package `exports`.** Keep the public surface to a `bin` entry; no library API yet.
  <https://nodejs.org/api/packages.html>
- [ ] **Tests: `node --test`.** `node:test` + `node:assert/strict`, fixtures for the scripted fake
  `agy acp`, `t.mock` for timers. Know that `--test` discovers `*.test.ts` itself and that
  `--test-reporter` is how CI output stays readable.
  <https://nodejs.org/api/test.html>
- [ ] **`@types/node`** as a dev dependency; the ACP SDK ships its own types, so no `@types` for it.
- [ ] **Lint/format.** Pick one linter (oxlint or ESLint) plus Prettier, wired into CI after P1.
  Not a P1 blocker.

### 1.4 Reading list

- [ ] TypeScript handbook: Everyday Types, Narrowing, Generics, `tsconfig` reference (links above).
- [ ] Node.js *Modules: TypeScript* (linked above) — read the "TypeScript features" section twice.
- [ ] `@agentclientprotocol/sdk` README and its `examples/` — one agent, one client.
- [ ] `zed-industries/delta-claude` — read the repository layout and `AGENTS.md`; borrow structure,
  not code (AGPL-3.0).
- [ ] `PLAN.md` §4 until the AGY-update → Delta-record table can be redrawn from memory.

### 1.5 Milestones

- [x] Types for the translation layer before implementation (`src/delta/records.ts`,
  `src/translate/updates.ts`) — `tsc --noEmit` clean.
- [x] One red-green cycle with `node --test` on chunk accumulation: two `agent_message_chunk`s
  become one `agent_message` upsert carrying the accumulated text.
- [x] `turnSequence` equals the `running` record's own sequence, and a later `idle` reuses it
  (`test/translate.test.ts`).
- [ ] Read `src/delta/outbox.ts` and explain in your own words why the offending record is the
  head of the queue after an `invalid_record` error.

## 2. Runtime: Node vs Bun vs Deno

What the plugin actually needs from a runtime: spawn and supervise long-lived child processes with
piped stdio in both directions (the proxy relays editor JSON-RPC to and from `agy acp`), parse and
re-emit JSON lines, keep durable on-disk state, handle signals, and run a real test suite in CI.
Distribution is a `bin` entry, the same way `delta` itself installs.

| | Node.js | Bun | Deno |
| --- | --- | --- | --- |
| Installed here | **26.13.0** | **1.4.5** | no |
| Support status | LTS, reference implementation | actively chasing Node parity | separate runtime + npm compat |
| Runs TypeScript | yes, type stripping (stable) | yes, native | yes, native |
| `node:child_process` | reference | partial: IPC caveats, cannot pass a child's stdio as another child's stdio | via `node:` compat |
| `node:test` | reference (`--test`, reporters, coverage) | partial: in-process API only, missing the `--test` runner, reporters and coverage; Bun recommends `bun:test` | via `node:` compat, not the default path |
| Single-file binary | Node SEA, fiddly | `bun build --compile` | `deno compile` |
| Cost to this repo | none | dev-only second toolchain | a third toolchain plus a new test runner |

Findings:

- **Node is the reference for everything this plugin leans on.** `node:child_process` with piped
  stdio is the core of both modes, and `node:test` is the CI runner we want without extra deps.
  Node 26 runs erasable TypeScript directly — verified locally: `node /tmp/ts-check.ts` exited 0 —
  so development needs no build step. Type stripping is stable as of Node 24.12/25.2 and Node
  ignores `tsconfig.json`, which is why `PLAN.md` constrains the source to erasable syntax.
  <https://nodejs.org/api/typescript.html>
- **Bun works for this workload, but is not the baseline.** Verified locally: `bun
  spikes/acp-probe.mjs` spawned `agy acp`, piped JSON-RPC and exited 0. Against that, Bun's own
  compatibility page marks `node:child_process` and `node:test` partial, and `node:sea` not
  implemented; the gaps that matter are exactly ours (process plumbing and the test runner).
  Fine as an optional local dev runner, wrong thing to make contributors install.
  <https://bun.com/docs/runtime/nodejs-apis>
- **Deno adds a toolchain to solve nothing here.** Not installed, so it would also cost CI and
  contributor setup. Its npm/`node:` compatibility is good, but there is no capability we need
  that Node lacks.
- **Single-binary packaging is not a requirement.** Editors need an absolute command path, which
  an npm `bin` symlink already provides; `bun build --compile` stays in the back pocket if we ever
  ship something that must not depend on a Node install.

Verdict: **Node.js 24 LTS or newer is the supported runtime** (development on 26). Bun is allowed
as a local dev runner and never in CI, so nothing in the codebase may depend on Bun-only APIs.

## 3. Follow-ups from the Delta docs check

- [x] Confirm the append receipt shape, streaming behaviour, and poison/gap recovery
  (`spikes/delta-append-probe.mjs`, `PLAN.md` §2a).
- [ ] Nail the `thread mount --join` ready-line shape and whether an existing owner id reuses the
  same checkouts (P2 spike, blocks the join flow).
- [ ] Decide single-worktree join (`worktree mount REFERENCE DIR`, checkout lands on the editor's
  folder) versus multi-worktree join (open the `thread mount` directory). Test both in Zed.
- [ ] Confirm `.agents/prepare` / `.agents/linked` run for checkouts created by our mounts.
- [ ] Add `thread watch` and cancel the AGY turn on `producer.turn` superseded, so Delta's Stop
  works from another client.
- [ ] Exercise `/delta share` against real Delta (the fake covers the command, not the API).
- [ ] Find a command that makes AGY emit `session/request_permission`, and record its shape.
- [ ] Revisit subagent child threads when AGY advertises the `subagents` capability.
