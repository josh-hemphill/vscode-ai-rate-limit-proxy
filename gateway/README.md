# AI Gateway development preview

This separate extension runs from a trusted local checkout on Linux. It shares the TypeScript transport with AI Rate Limit Proxy. The existing extension and CLI still start without a worker. There is no Gateway VSIX or automatic change to editor settings.

## Run from the repository root

Use desktop VS Code 1.148 or newer, Node 24+, pnpm 11.5.0, OpenSSL, stable Rust and a native build toolchain. Leave Cargo's target directory at its default. The tests use a disposable certificate, loopback HTTPS and synthetic keys. Process cleanup checks use Linux /proc.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm test
pnpm build
cargo build --locked --manifest-path gateway/Cargo.toml
node --test gateway/*.test.cjs
code --extensionDevelopmentPath="$PWD/gateway" --new-window "$PWD"
```

1. In the development window, run **AI Gateway: Start**. For native and then XML, enter a full HTTPS chat completions URL without query or embedded credentials, a bearer key and optionally a verified transient error code. Use distinct keys for the same URL. Leave the code blank unless the provider guarantees the error rejects generation before processing. Replay requires a matching error code or type and valid Retry-After. Both attempts use the same transformed bytes and key. A second rejection ends the request.
2. Use **AI Gateway: Copy Connection Value** to copy each profile's URL and local bearer key separately into a temporary Custom Endpoint. Clipboard history can retain the key. Use only the local key in the editor. The listener uses a random 127.0.0.1 port and session-only credentials. Requests with an Origin header are refused. No secrets are imported or persisted by Gateway.
3. Open **AI Gateway: Inspect Requests**. The script-free view shows the latest 100 requests in memory, including numeric ID, mode, key slot, attempt count, verified retry, HTTP status, elapsed milliseconds at last event and outcome. **AI Gateway: Clear Inspector** or closing the panel clears those rows. No prompts, provider URLs, free-form errors or credentials are logged.
4. To roll back, reselect the original provider, remove the temporary endpoints and run **AI Gateway: Stop** or close the development window. Starting again creates new local keys and URLs.

## Supported exchange

Native passes through the response incrementally. XML accepts streaming Chat Completions with named function tools, automatic choice, one choice at index zero and one tool call per assistant turn. Tool definitions and XML history go to the provider. Only tool names and generated text cross the worker pipe. The worker never executes tools. Review requests in the editor before approving them.

The XML profile buffers through a final stop chunk, [DONE] and HTTP completion. Use uncompressed single-line data events separated by blank lines. The supported Normalizer dialect is deliberately narrow.

```text
<tool_use> name="read_file" id="call_1">{"path":"sample.txt"}</tool_use>
```

IDs and names allow 1–64 ASCII letters, digits, underscores or hyphens. Arguments must be a JSON object without literal less-than signs. Plain answers cannot contain a less-than sign. Mixed prose and markup, parallel calls, provider-native calls, usage-only events and incomplete streams are unsupported. Unsupported exchanges may return a generic 502. No automatic fallback, tool execution, binding or model-file sync is included.

The listener admits eight requests per profile and 16 total. Uploads, adapted bodies, buffered XML SSE and converted responses are limited to 8 MiB each. The XML route uses the existing 80-second response budget including conversion. Each markup response starts one child with an empty environment, one EOF-framed input and output capped at 8 MiB each and a three-second kill timeout. Client disconnect or shutdown aborts pending work. No worker is started for native, plain text or rejected requests.
