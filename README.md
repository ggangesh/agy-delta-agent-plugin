# agy-delta

Record Antigravity (`agy`) sessions in Delta threads. `agy-delta acp` sits between your editor and
`agy acp`: the editor keeps its native Antigravity UI, and every turn is recorded into a Delta
thread you can share, read later, or hand to a teammate.

> Status: P1. Recording, sharing, files and turn takeover work. The join flow and session history
> import are not built yet — see `PLAN.md` §9 and `TODO.md` §0.

## Requirements

- **Delta CLI 0.22.0+** with a signed-in account (`delta auth login`), recording contract 8–12
- **Antigravity CLI** with the ACP server (`agy acp --help` must work) and a completed sign-in
- **Node.js 24+**

Check all of it at once:

```sh
node src/cli.ts doctor
```

## Install

```sh
npm install
npm link          # puts `agy-delta` on PATH
agy-delta doctor
```

## Use it from an editor

Register `agy-delta acp` as an agent server **instead of** `agy acp`. Zed, for example, in
`settings.json`:

```json
{
  "agent_servers": {
    "Antigravity (Delta)": {
      "type": "custom",
      "command": "agy-delta",
      "args": ["acp"]
    }
  }
}
```

JetBrains IDEs read `~/.jetbrains/acp.json` in the same shape; Xcode takes the absolute path from
`which agy-delta` with the argument `acp`. Editors do not inherit your shell `PATH`, so use an
absolute path if `agy-delta` is not found.

Then prompt as usual. The session appears in Delta as a private thread in your account. If you
stop the turn from Delta, or a teammate takes it over, the proxy cancels the running Antigravity
turn and drops its late output.

## Delta commands inside a session

These never reach the agent; the proxy answers them.

| Command | What it does |
| --- | --- |
| `/delta share [email ...]` | Share with your organization, or invite people by email |
| `/delta unshare` | Make the thread private again; recording continues |
| `/delta status` | Thread id, visibility, upload state, queued records, link |
| `/delta stop` | Stop the turn running in this thread |

## What is recorded

- Your prompts, the agent's replies and reasoning, tool calls with their output, and the thread
title AGY generates.
- **Your checkout**, once it can be attached: staged, unstaged and untracked files that Git does not
ignore. The checkout is mounted for the session and uploaded when the session ends. A repository
needs at least one commit and a Git remote; otherwise the conversation is recorded without files
and the proxy says why. `--files off` turns attachment off entirely.
- Threads are created **private** in your account. Nothing is visible to anyone else until you run
`/delta share` or invite someone.

State lives in `~/.local/state/agy-delta/<source>/<agy-session-id>.json` and holds the thread id plus
any records not yet confirmed by Delta. Delete it and a resumed session starts a new thread — the
plugin never restarts a session's sequence numbers, because Delta forbids reusing them.

## Options

```
agy-delta acp [--cwd DIR] [--source NAME] [--producer-name NAME]
              [--organization ID] [--visibility private|organization]
              [--files auto|off] [--agy-command PATH]
```

Environment: `AGY_DELTA_STATE_DIR`, `AGY_DELTA_ORGANIZATION`, `AGY_DELTA_FILES`,
`AGY_DELTA_DELTA_BIN`, `AGY_DELTA_AGY_COMMAND`, `AGY_DELTA_AGY_ARGS` (JSON array, used by tests).

## Development

```sh
npm test          # translator, outbox, and the proxy end to end
npm run check     # tsc --noEmit
node spikes/acp-probe.mjs                 # what agy acp actually sends
node spikes/delta-append-probe.mjs --delete  # what delta thread append actually accepts
```

The tests run against `test/fixtures/fake-agy.mjs` and `test/fixtures/fake-delta.mjs`, so they
need no account network access and no model calls.

## How it works

One process, two ACP connections: the editor sees an ACP agent, and the proxy is an ACP client of
`agy acp`. Requests and notifications are forwarded unchanged, so capabilities, models, updates and
permission requests behave exactly as they do in plain Antigravity. The proxy only steps in to
record a turn, to answer `/delta`, and (soon) to cancel AGY when someone takes the turn over.

`src/translate/updates.ts` maps AGY's v1 update stream onto the record shapes Delta accepts;
`src/delta/outbox.ts` keeps those records safe across crashes. `PLAN.md` explains why each rule
exists and how it was verified.

## License

AGPL-3.0-only.
