# Test fixtures of next/

The tests read uTop's configuration from the seed pattern `utop` (`next/seed/utop/` on the base
`roost`), through `next/test/helpers/utop-pattern.js`, which runs the real `next/bin/bl-init utop`
once per test process. No copy of the pattern lives here.

`prompts/` and `schemas/` are stub prompts and outcome schemas for the engine's own tests. They
are not copies of the seed's prompts and schemas.

`watch/claude-transcript.jsonl` and `watch/codex-events.jsonl` are a copy of `test/fixtures/watch/`:
a recorded Claude transcript and a recorded `codex exec --json` event stream, for the adapters'
`follow` tests.

`claude-usage/` holds answers of the Claude usage endpoint, for the tests of the Claude adapter's
capacity check (`next/test/helpers/claude-usage.js`).
