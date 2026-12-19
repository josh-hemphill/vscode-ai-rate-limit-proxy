# AI Gateway development preview

This separate Linux x64 preview shares the TypeScript transport with AI Rate Limit Proxy. It has its own extension ID and commands. The original proxy and CLI still run without a worker. Gateway never changes editor settings. Refreshing model URLs requires explicit approval.

## Install the local preview

Use a trusted local workspace in desktop VS Code 1.148 or newer on Linux x64 with a compatible glibc. Build on the target system or use a trusted build for your distribution. This unsigned development package has no automatic updates. Verify its SHA-256 against the builder's output before installing.

1. Choose **Extensions: Install from VSIX** and select `ai-gateway-dev-linux-x64.vsix`. Alternatively run `code --install-extension artifacts/ai-gateway-dev-linux-x64.vsix` from the build checkout.
2. Follow **Connect a session** below. The package includes the XML worker. Running it needs no source checkout, Rust or external Node installation. Local binding still needs the separate archive and model described below.
3. To remove the preview, stop Gateway, remove its temporary endpoints and uninstall **AI Gateway (Development)** (`jo-hemphill.ai-gateway-dev`). Reload if prompted.

## Build from the repository root

Use Python 3.10+, unzip, Node 24+, pnpm 11.5.0, OpenSSL, stable Rust and a native build toolchain. Leave Cargo's target directory at its default. The tests use a disposable certificate, loopback HTTPS and synthetic keys. Process cleanup checks use Linux /proc.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm test
pnpm run package:gateway
node --test gateway/*.test.cjs
```

The packaging command builds the transport and locked release worker, verifies the VSIX and runs the Gateway suite on its extracted files. Only a successful run replaces `artifacts/ai-gateway-dev-linux-x64.vsix`. If the build fails, an older package may remain. To run from source instead, use `code --extensionDevelopmentPath="$PWD/gateway" --new-window "$PWD"` after building, without installing the preview in that profile.

## Connect a session

1. In the VS Code window, run **AI Gateway: Start**. For native and then XML, enter a full HTTPS chat completions URL without query or embedded credentials, a bearer key, an optional second key and optionally a verified transient error code. Use distinct keys for the same URL. Leave the code blank unless the provider guarantees the error rejects generation before processing. Replay requires a matching error code or type and valid Retry-After. Both attempts use identical transformed bytes. Leave the second key blank to keep both attempts on the same key. A second rejection ends the request.
2. Use **AI Gateway: Copy Connection Value** to copy each profile's URL and local bearer key separately into a temporary Custom Endpoint. Clipboard history can retain the key. Use only the local key in the editor. The listener uses a random 127.0.0.1 port and session-only credentials. Requests with an Origin header are refused. No secrets are imported or persisted by Gateway.
3. Open **AI Gateway: Inspect Requests**. The script-free view shows the latest 100 requests in memory, including numeric ID, mode, key slot, affinity, attempt count, attempt history, HTTP status, elapsed milliseconds at last event and outcome. **AI Gateway: Clear Inspector** or closing the panel clears those rows. No prompts, provider URLs, free-form errors or credentials are logged.
4. To roll back, reselect the original provider, remove the temporary endpoints and run **AI Gateway: Stop** or close the VS Code window. Starting again creates new local keys and URLs.

## Read the attempt history

Each line shows an actual dispatch, its key slot and start time relative to request admission. **Verified 429** records that slot’s cooldown, rounded to milliseconds at detection. **Unbounded** means the delay exceeded the supported time range. A cooldown alone does not mean a retry occurred. A second line identifies **Same-key retry** or **Failover** and the measured interval from verification to dispatch, including queue time. Failover can happen before the first slot recovers.

Attempt lines show only upstream statuses reported by the transport. A missing status can mean an in-flight attempt or a failure before a response was forwarded. The separate HTTP column shows the response reported to the client, including local errors. A local rejection before dispatch has zero attempts. The ms column stops at the last event. Clearing the inspector does not cancel requests or reset cooldowns.

## Refresh model URLs after restart

Each start creates a new port and new local keys. For repeated use, set up one dedicated **Custom Endpoint** per profile through **Chat: Manage Language Models**. Choose Chat Completions and give the groups the exact names `AI Gateway (native)`, `AI Gateway (xml)` and optionally `AI Gateway (bind)`. Use **Copy Connection Value** for the initial URL and local key. Use a separate VS Code secret input for each group. Never put a provider key in a Gateway group.

1. After restarting Gateway, open your profile’s local `chatLanguageModels.json` in the active editor. Check the file yourself. The command checks its filename, not which VS Code profile owns it.
2. Run **AI Gateway: Refresh Model URLs**. Review the count and destination URLs before confirming. This updates existing model URLs in matching active groups in one undoable editor edit. It does not create providers, resolve secrets or explicitly save. Auto Save may write the file. Review the result and save, or use Undo to revert.
3. Update each group's key through Manage Language Models using the matching **local** key for this session. Refreshing URLs alone does not renew credentials.

The command accepts a JSONC provider array with comments and trailing commas. Each matching group must use `vendor: customendpoint`, `apiType: chat-completions`, a unique `${input:chat.lm.secret.<id>}` reference and a nonempty models list. Each model needs a string ID and an existing URL like `http://127.0.0.1:12345/profiles/xml/v1/chat/completions` matching its group. One invalid active group blocks the entire edit. Other groups, inactive profiles, token limits and formatting stay intact. For manual setup or recovery, copy the new URL and key separately as described above.

## Optional sticky failover

For each native, XML or bind profile, use only interchangeable keys with equivalent permissions, independent quotas and provider authorization. Both can receive conversation data. Never use this to bypass shared limits. Confirm **Enable sticky failover** for each pair. Cancelling aborts startup. To revert, stop and restart with the second key blank, then replace the editor connection values.

With two keys, new conversations rotate between available slots even when retry is disabled. The listener uses a private digest of the first user text as a best-effort hint. Identical openers may share a slot. Clients can override it with a stable `x-rate-limit-proxy-conversation-id` header (1–256 visible ASCII characters excluding commas). Gateway strips that header before forwarding. Assignments expire after an hour of inactivity and may be evicted or reset on restart. Without a hint, requests rotate independently and the inspector shows **No hint**.

A verified 429 cools down the affected key for the requested interval. Gateway may immediately retry once on the other available key within its wait budget. Later turns follow the new slot while healthy. The inspector shows a switch such as **1 → 2** even if the second attempt also returns 429. Unknown and terminal errors pass through without retry.

## Supported exchange

Native passes through the response incrementally. XML accepts streaming Chat Completions with named function tools, automatic choice, one choice at index zero and one tool call per assistant turn. Tool definitions and XML history go to the provider. Only tool names and generated text cross the worker pipe. The worker never executes tools. Review requests in the editor before approving them.

The XML profile buffers through a final stop chunk, [DONE] and HTTP completion. Use uncompressed single-line data events separated by blank lines. The supported Normalizer dialect is deliberately narrow.

```text
<tool_use> name="read_file" id="call_1">{"path":"sample.txt"}</tool_use>
```

IDs and names allow 1–64 ASCII letters, digits, underscores or hyphens. Arguments must be a JSON object without literal less-than signs. Plain answers cannot contain a less-than sign. Mixed prose and markup, parallel calls, provider-native calls, usage-only events and incomplete streams are unsupported. Unsupported exchanges may return a generic 502. No automatic fallback, tool execution or model-file sync is included.

The listener admits eight requests per profile and 16 total. Uploads, adapted bodies, buffered XML SSE and converted responses are limited to 8 MiB each. The XML route uses the existing 80-second response budget including conversion. Each markup response starts one child with an empty environment, one EOF-framed input and output capped at 8 MiB each and a three-second kill timeout. Client disconnect or shutdown aborts pending work. No worker is started for native, plain text or rejected requests.

## Optional local binding on Linux x64

**Start** still enables only native and XML. To add the bind profile, stop the current session and run **AI Gateway: Start With Local Binding** in a trusted local desktop window. Use a machine with enough RAM for a trusted instruction-tuned GGUF model and a writable, executable temporary filesystem. The CPU runtime needs GNU tar at /usr/bin/tar and gzip. Download the pinned [llama.cpp b9283 Ubuntu x64 archive](https://github.com/ggml-org/llama.cpp/releases/download/b9283/llama-b9283-bin-ubuntu-x64.tar.gz) and keep it compressed. Gateway checks its SHA-256 against the Sidecar 0.1.2 Linux CPU pin before extraction. You are responsible for the model's provenance and license.

1. Confirm the disclosure, select the archive and GGUF file, then configure native, XML and bind. Each profile gets its own local key. Use distinct upstream credentials when reusing a provider URL.
2. Copy the bind URL and local key to a temporary Custom Endpoint. Use a streaming Chat Completions provider that supports the format below. The inspector labels the route **Bind**.
3. Review every proposed call before approving it. Gateway never runs a tool. To disable binding, stop Gateway, remove the temporary connection and run **Start** again. Replace any saved local URLs and keys with the new values.

**Privacy boundary.** The remote provider receives the model name, a protocol instruction, conversation text and action results as prose. That text can itself contain sensitive information. Gateway adds no workspace files. Structured tool declarations, choices, call IDs and prior argument objects are omitted. The local model receives the generated plan and tool definitions. Incoming plans stay buffered and are never used as a fallback response. Explicit answers and validated arguments reach the editor and may repeat model inputs. This is not a content filter.

The provider must return one complete text stream ending in a stop chunk and the exact `data: [DONE]` event. Start the text with `FINAL:` for an answer or `PLAN:` for one action. The latter starts a single constrained local inference after a successful upstream response. Only a matching function and validated arguments become an editor tool call. Send the resulting assistant call and its matching tool result together in the next request. A missing or ambiguous marker, unavailable model, concurrent inference or invalid call fails closed without another provider attempt.

Use automatic tool choice, text messages and 1–16 named functions. Each parameters schema must declare an object with properties and a required array listing all fields (up to 16). Supported field types are string, boolean, number and safe integer, with optional descriptions. Names start with an ASCII letter and contain up to 64 ASCII letters, digits, underscores or hyphens. Nested schemas, optional arguments, parallel calls and additional constraints are unsupported. The following example defines one function.

```json
{"type":"function","function":{"name":"read_file","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}
```

For isolation, each plan loads a fresh CPU server in offline mode on a private Unix socket and stops it after inference. Expect model loading latency. One inference per session is allowed at a time. The 60-second local timeout fits inside the remaining 80-second overall response budget. Local requests and replies each have a 256 KiB cap. The model has a 4096-token context and 512 output tokens. Client cancellation or Stop aborts inference and removes temporary runtime files.

### Offline check

The normal Gateway tests include a fake binder and require no weights. For a real local inference after building, run the following from the root with absolute paths. Use a model capable of following a simple instruction to read sample.txt. This test uses synthetic conversation data and a loopback HTTPS fixture. It never reads sample.txt.

```sh
GATEWAY_OFFLINE_SMOKE=1 \
GATEWAY_ARCHIVE=/absolute/path/llama-b9283-bin-ubuntu-x64.tar.gz \
GATEWAY_MODEL=/absolute/path/instruct.gguf \
node --test --test-name-pattern='offline real llama' gateway/gateway.test.cjs
```
