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
npm install -g agy-delta
agy-delta doctor
```

Published as [`agy-delta` on npm](https://www.npmjs.com/package/agy-delta). Editors launch the
installed command rather than importing anything, so no configuration lives inside the package; see
[Use it from an editor](#use-it-from-an-editor) for the `agent_servers` entry. An unscoped global
install needs no `--prefix`; if the global prefix is root-owned, use
`npm_config_prefix="$HOME/.local" npm install -g agy-delta` rather than `sudo`.

### Working on this repository

```sh
npm install
npm link          # puts `agy-delta` on PATH; needs a writable global prefix
agy-delta doctor
```

If the global prefix is root-owned (common with a system Node in `/usr/local`), link into your own
`~/.local` instead of using `sudo`:

```sh
npm_config_prefix="$HOME/.local" npm link   # writes ~/.local/bin/agy-delta
which agy-delta                            # should print ~/.local/bin/agy-delta
```

`npm link` symlinks this checkout, so edits take effect without reinstalling. Then prove it against
the real binaries — one real turn, recorded into a real thread, which is deleted again afterwards:

```sh
npm run smoke              # needs `delta` signed in and `agy` on PATH; takes ~30s
npm run smoke -- --keep    # keep the thread and print its id to inspect
```

## Use it from an editor

Register `agy-delta acp` as an agent server **instead of** `agy acp`. Zed, for example, in
`settings.json`:

```json
{
  "agent_servers": {
    "Antigravity (Delta)": {
      "type": "custom",
      "command": "/Users/you/.local/bin/agy-delta",
      "args": ["acp"]
    }
  }
}
```

JetBrains IDEs read `~/.jetbrains/acp.json` in the same shape; Xcode takes the absolute path from
`which agy-delta` with the argument `acp`. Editors started from the Dock or Finder do not inherit
your shell `PATH`, so prefer the absolute path — and if even that fails, run the script through
Node explicitly, which needs no `PATH` at all:

```json
{
  "agent_servers": {
    "Antigravity (Delta)": {
      "type": "custom",
      "command": "/usr/local/bin/node",
      "args": ["/Users/you/.local/bin/agy-delta", "acp"]
    }
  }
}
```

The proxy adds the usual install locations (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`,
the Delta app bundle) to `PATH` for every process it starts, so `agy`, `delta` and `git` are found
even by a Dock-launched editor whose `PATH` is just `/usr/bin:/bin`. A tool you put earlier in
`PATH` still wins, and `--agy-command` / `AGY_DELTA_AGY_COMMAND` / `AGY_DELTA_DELTA_BIN` override
the lookup entirely.

Then prompt as usual. The session appears in Delta as a private thread in your account. If you
stop the turn from Delta, or a teammate takes it over, the proxy cancels the running Antigravity
turn and drops its late output.

## Delta commands inside a session

These never reach the agent; the proxy answers them.

| Command | What it does |
| --- | --- |
| `/delta share [email ...]` | Share with your organization, or invite people by email |
| `/delta unshare` | Make the thread private again; recording continues |
| `/delta status` | Thread id, Antigravity's model, visibility, upload state, each checkout's state and why it failed, queued records, link |
| `/delta stop` | Stop the turn running in this thread |

## What is recorded

- Your prompts, the agent's replies and reasoning, tool calls with their output, and the thread
title AGY generates.
- **Your checkouts**, once they can be attached: staged, unstaged and untracked files that Git does
not ignore. The session's own folder is shared, plus any `--checkout DIR` you pass, which is how a
workspace of several repositories lands in one thread. Each checkout is mounted for the session and
uploaded when it ends, and `/delta status` shows one `files` line per checkout with the reason when
one could not be attached. A repository needs at least one commit and a Git remote; otherwise the
conversation is recorded without files. `--files off` turns attachment off entirely.
- Threads are created **private** in your account. Nothing is visible to anyone else until you run
`/delta share` or invite someone.

**The model picker in the Delta app is Delta's, not Antigravity's.** Delta refuses to attach a model
to a thread recorded by a producer (`thread create --model` cannot be combined with `--source`) and
its records carry no model field, so a recorded thread cannot show which Antigravity model produced
it. Picking a model there selects the model Delta would use if you send a prompt from the Delta app;
it does not change what `agy` ran with. `/delta status` shows the model Antigravity reports, including
a switch mid-session.

State lives in `~/.local/state/agy-delta/<source>/<agy-session-id>.json` and holds the thread id plus
any records not yet confirmed by Delta. Delete it and a resumed session starts a new thread — the
plugin never restarts a session's sequence numbers, because Delta forbids reusing them.

## Options

```
agy-delta acp [--cwd DIR] [--source NAME] [--producer-name NAME]
              [--organization ID] [--visibility private|organization]
              [--files auto|off] [--checkout DIR ...] [--agy-command PATH]
```

Environment: `AGY_DELTA_STATE_DIR`, `AGY_DELTA_ORGANIZATION`, `AGY_DELTA_FILES`,
`AGY_DELTA_DELTA_BIN`, `AGY_DELTA_AGY_COMMAND`, `AGY_DELTA_AGY_ARGS` (JSON array, used by tests).

## Development

```sh
npm test          # translator, outbox, and the proxy end to end against fixtures
npm run check     # tsc --noEmit
npm run build     # compile to dist/ — what `npm publish` ships, because Node cannot
                  # strip types for files under node_modules
npm run smoke     # the same path against real `agy` and a real Delta thread (~30s)
node spikes/acp-probe.mjs                 # what agy acp actually sends
node spikes/delta-append-probe.mjs --delete  # what delta thread append actually accepts
```

The tests run against `test/fixtures/fake-agy.mjs` and `test/fixtures/fake-delta.mjs`, so they
need no account network access and no model calls.

`.zed/settings.json` disables the Angular language server for this project only. The installed Zed
Angular extension starts on every TypeScript buffer and then fails, because nothing here is
Angular; the file keeps Zed's normal TypeScript servers and explains itself.

## How it works

One process, two ACP connections: the editor sees an ACP agent, and the proxy is an ACP client of
`agy acp`. Requests and notifications are forwarded unchanged, so capabilities, models, updates and
permission requests behave exactly as they do in plain Antigravity. The proxy only steps in to
record a turn, to answer `/delta`, and to cancel AGY when someone takes the turn over.

`src/translate/updates.ts` maps AGY's v1 update stream onto the record shapes Delta accepts;
`src/delta/outbox.ts` keeps those records safe across crashes. `PLAN.md` explains why each rule
exists and how it was verified.

## License

AGPL-3.0-only; the full text is in [LICENSE](LICENSE).
