# ACP Registry entry (prepared, not filed)

`agy-delta/` is the shape the [ACP Registry](https://github.com/agentclientprotocol/registry)
expects: a directory named after the entry id, holding `agent.json` and a 16x16 monochrome
`icon.svg`. To submit, copy `agy-delta/` into the root of a fork and open a pull request.

Both of the registry's own checks were run against this directory on a machine with `agy`
installed, and both pass:

```sh
git clone --depth 1 https://github.com/agentclientprotocol/registry /tmp/acp-registry
cp -r registry/agy-delta /tmp/acp-registry/
cd /tmp/acp-registry
uv run --with jsonschema .github/workflows/build_registry.py
uv run --with jsonschema python3 .github/workflows/verify_agents.py --auth-check --agent agy-delta
```

The build prints `Added agent: agy-delta v0.1.0` and the auth check prints
`Auth OK: oauth-personal(agent), oauth-business(agent), gemini-api-key(agent), agent-platform(agent)`
— the methods `agy acp` advertises, forwarded unchanged. Those runs were made against 0.1.0; the entry
now pins `agy-delta@0.2.0`, so publish that version before filing and re-run both commands.

## Why it is not filed yet

The auth check launches the entry in a sandbox with a fresh `HOME`. `agy` is not installed on the
registry's CI runners, so there the same `initialize` is answered
`{"code":-32000,"message":"agy acp connection closed"}` and the entry fails. That is not a defect in
the check: the ACP proxy RFD requires a proxy to forward `initialize` to its successor before
answering, and `initialize` is all a client can ask a proxy before the wrapped agent exists.

The entry is ready for the day the registry has a concept for that; see `PLAN.md` §9.
