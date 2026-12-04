# Examples verification map

The maintained source for proving changes to `examples/`. Read this index, then use the matching feature file.

## Baseline preconditions

- Loopback stub running with `HUE_BASE_URL` and a synthetic `HUE_API_KEY` exported (skill Launch).
- Synthetic mode only. Never set `OPENAI_API_KEY`, `AI_GATEWAY_API_KEY` or a real Hue key for verification.

## Driving conventions

- Install the SDK from a locally built wheel or tarball, not from the registry, so the example runs your branch.
- Copies, venvs and logs go in the per-run `$V` from the skill's Launch (`.context/verify-examples-*`), so concurrent runs do not collide.

## Proof and skip reporting

- Proof is the example's output plus the stub's `POST /api/v1/otlp/v1/traces` line from the same run (`cat "$V"/stub.log`), labeled as a loopback-stub run against a fake Hue API.
- Say so when an example needs a real Hue project (python-evaluation) and you only checked it statically.

## Features

- [Slack Socket Mode](../../../../examples/slack-socket-mode/README.md): run the standalone bridge
  with Bun 1.3.9 or later and Bolt 5.1.0 on Node 24. In an isolated Hue World, verify a listen
  subscription, send a mention, then read the acknowledged delivery and the reply in its thread.
  Send a slash command and verify its immediate reply. Click a button that opens a modal, then
  submit the modal and verify that its acknowledgement changes the view.
  Withhold the first event acknowledgement. Verify attempt 0 has a null retry reason, then
  acknowledge attempt 1 with reason `timeout` under a fresh envelope ID.

- [world-lifecycle-hooks](./world-lifecycle-hooks.md): standalone typed login outcomes, durable application delivery and cleanup after a World seals; uses its own synthetic MCP server instead of the shared OTLP stub.

- [reference-chatbot](./reference-chatbot.md): streaming chat, tool call, controlled error and telemetry acknowledgement.
- [python-agent](./python-agent.md): synthetic streamed model call, tool and handled tool failure.
- [python-evaluation](./python-evaluation.md): dataset, scorers, experiments and checkpoints through the evaluation API.

- [gmail-summary-tool](./gmail-summary-tool.md): summary-only tools with captured Gmail list/get responses and HTTP/content capture controls.
