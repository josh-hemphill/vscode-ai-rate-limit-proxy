# Changelog

## [Unreleased]

## [0.2.0] - 2026-12-16

- Run up to eight named endpoints at once in VS Code. Use **AI Rate Limit Proxy: Manage Endpoints** to give each endpoint its own URL, credentials and retry policy. Existing single-key setups keep working.
- Choose **Sticky conversations** (the default) or **Round robin** for each multi-key endpoint. Sticky routing tries to keep a chat on one key and moves new requests away from keys in a verified cooldown.
- To retry a rejected request on another key, choose **Change Retry Policy** → **Review and copy current retry settings** → **Copy & Allow Failover**. Enable this only for interchangeable keys when the provider documents key-specific rejection before generation and permits retrying on another key.
- Keep quiet event streams open for up to 300 seconds by default, up from 30. Adjust `rateLimitProxy.streamIdleSeconds` in User Settings. Per-request logs help diagnose interrupted chats after tool calls and sub-agent work.
- Restore the 80-second wait budget when the setting is missing. Use **AI Rate Limit Proxy: Open Wait Budget Settings** to change it.

### Commits

- Serialize pinned replays with remapped turns and flag revoked failover consent
- Default endpoint pools to sticky conversations with scoped 429 failover
- Reject duplicate default credentials before saving and report incomplete cleanup
- Serve named VS Code endpoints with isolated credentials and optional per-key balancing
- Protect quiet SSE turns and distinguish stream endings per request
- Expose wait budget in Settings from the palette and startup errors, and default safely

## [0.1.2] - 2026-12-14

- Configure the response-header wait budget in VS Code or the standalone proxy. The default remains 80 seconds.
- Keep local key copying, stopping the listener, and cancelling retries with the VS Code window that runs the proxy.
- Recover from failed automatic startup, and get actionable guidance for malformed settings and missing standalone credentials.
- Report stalled local uploads as HTTP 408 and document a provider-free HTTPS walkthrough for debugging.

### Commits

- Align cooldown help and malformed settings recovery
- Make failed automatic startup recoverable
- Fix proxy ownership and setup recovery
- Keep the active proxy key consistent across competing starts
- Validate standalone wait budget before numeric conversion
- Make the proxy wait budget configurable

## [0.1.1] - 2026-12-10

- Fix local authentication when VS Code sends a valid bearer key alongside the legacy key template.
- Add `pnpm proxy` to run the proxy directly from the repository.
- Distinguish local errors, upstream responses, and interrupted streams in proxy logs.

### Commits

- Report interrupted streams and align the compatibility fixture
- Fix VS Code proxy authentication and add a standalone runner
- remove development review artifacts

## [0.1.0] - 2026-12-05

- Local authenticated reverse proxy for a VS Code Chat Custom Endpoint.
- Waits for a classified transient 429 using Retry-After or a configured JSON seconds field, then replays once within the client budget.
- Preserves streamed responses and supports cancellation, shared cooldown and authenticated upstream HTTPS.
- Verified in a packaged VS Code Agent turn using a scripted upstream.
