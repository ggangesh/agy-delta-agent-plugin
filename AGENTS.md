# AGENTS.md — working in this repo

Guidance for agents and people working here. Keep the loop fast.

## Run things in parallel

- **Tests run concurrently, by default.** `npm test` runs each test file in its own process at
  the same time (`node --test --test-concurrency=50%`). Do not sequence test files by hand.
- **Run independent commands together.** `npm run check` (tsc) and `npm test` do not depend on
  each other; start both in one step (for example `npm run check & npm test & wait`) instead of
  one after the other. Same for a probe and a build.
- **Do not poll.** A long command should be started once and awaited; do not re-run it to check
  progress.
- **Delegate independent work to subthreads** when the thread allows it: a reviewer for the
  change, a scout for an unfamiliar area, or a second implementation task that touches different
  files. Keep dependent next steps in the current thread.
- **Batch reads and edits.** Read the files you know you need in one pass, and apply independent
  edits together.

## What the checks are

```sh
npm run check        # tsc --noEmit; the type layer is the design
npm test             # node --test across test/*.test.ts, one process per file
node spikes/acp-probe.mjs             # what agy acp really sends
node spikes/delta-append-probe.mjs --delete   # what delta thread append really accepts
node src/cli.ts doctor
```

Tests never need an account, a network, or a model call: `test/fixtures/fake-agy.mjs` and
`test/fixtures/fake-delta.mjs` stand in for the real binaries.

## Rules the code follows

- Node's TypeScript support strips types, so the source must be **erasable**: no enums, no
  runtime namespaces, no parameter properties, explicit `.ts` extensions in imports.
- The Delta CLI is the only interface to Delta. Never read or write its database.
- Records go through `src/delta/outbox.ts`. Do not call `thread append` ad hoc: sequences,
  retries and poison recovery live in one place on purpose.
- Anything Delta rejects poisons that thread's append channel, so a new `sessionUpdate` variant
  needs an entry in `src/translate/updates.ts` only after `spikes/delta-append-probe.mjs` proves
  Delta accepts it.
- `session_info_update` is session-scoped and must not carry a `turnSequence`.

## Where the knowledge lives

- `PLAN.md` — design, verified protocol facts (§2, §2a), lifecycle rules, future scope (§9).
- `TODO.md` — what is done, what is next, and the TypeScript learning path.
- `README.md` — what users see.
