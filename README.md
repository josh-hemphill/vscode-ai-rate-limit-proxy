# AI Rate Limit Proxy

A local reverse proxy for a bring-your-own-key model in VS Code Chat. It waits for a confirmed transient upstream `429` and makes one retry before returning a response to Chat. It accepts `Retry-After` seconds or HTTP dates and an explicitly configured JSON seconds field. Successful responses, including server-sent events (SSE), stream through to the current chat or agent turn.

## Install and connect

Use desktop VS Code 1.148 or later and a trusted local workspace. The tested client is the Copilot harness in the Chat view. The extension runs one loopback listener for one OpenAI-compatible Chat Completions upstream. Connect a model you can access through VS Code’s **Custom Endpoint**.

1. Run **Extensions: Install from VSIX** and select the packaged extension.
2. Run **AI Rate Limit Proxy: Configure**. Enter the provider's full HTTPS Chat Completions URL and API key. Select the provider's authentication header. The key is stored in VS Code SecretStorage and bound to that URL.
3. Open the extension settings. Set **Transient Codes** to the exact documented `error.code` or `error.type` values that mean the provider refused this generation before processing. Add any provider-specific quota or other unrecoverable codes to **Terminal Codes**. If the response includes a numeric seconds field, set **JSON Seconds Path** to its exact path, such as `error.retry_after_seconds` if your provider defines that field. See the [retry rules](#retry-rules).
4. Run **AI Rate Limit Proxy: Start** and **AI Rate Limit Proxy: Copy Local API Key**. In **Chat: Manage Language Models**, add a **Custom Endpoint** provider, choose **Chat Completions**, and enter the copied **local** key through the API key prompt. Keep the generated `apiKey` secret input in `chatLanguageModels.json`.
5. Set the model URL to `http://127.0.0.1:17861/v1/chat/completions`, or paste the URL from **Copy Local Endpoint** if you changed the port. VS Code sends the configured key as a bearer token. If you followed the earlier setup instructions, remove the `X-Rate-Limit-Proxy-Key` entry from the model’s `requestHeaders`. Keep the actual model ID and token limits. Set `toolCalling` only for a model that supports tools.

6. Select the model in Chat's picker. For the Copilot harness, enable `chat.agentHost.byokModels.enabled` if required by your VS Code configuration. Choose a model with tools to use Agent mode. Organization policy may restrict BYOK.

Copy the local key from the window running the proxy, after **Start** completes. That window also owns **Stop** and **Cancel Pending Retries**. The status item shows the connection or cooldown and opens the **AI Rate Limit Proxy** output channel. The channel reports status and retry timing. It excludes keys, URL query strings, prompts, and responses.

**Start** enables automatic start on the next eligible VS Code launch. **Stop** in the window that owns the listener closes it and disables automatic start. Use **AI Rate Limit Proxy: Disable Automatic Start** to turn off future startup after a failed launch or while leaving a running listener active. You can also select that action in the automatic-start error notification. Provider, port, wait budget, and retry rule changes apply on the next stop/start. To switch back, select your previous model and stop or disable the proxy extension.

## If a chat stops after a tool or sub-agent finishes

Open **AI Rate Limit Proxy: Show Status and Logs**. Match lines by request number within one run. Overlapping requests have independent lifetimes. The proxy cannot tell which request belongs to which agent.

- **SSE completed with [DONE]** means the provider sent the Chat Completions end marker. If no new request arrives after a tool finishes, check Chat and Copilot logs. The proxy cannot start another turn.
- **SSE ended without [DONE]** is advisory. Some providers omit the marker even on normal HTTP completion. Only successful, uncompressed SSE is inspected for this marker. Bytes are forwarded unchanged.
- **Client cancelled** means the downstream connection closed. **Response interrupted** indicates a broken transfer. **Client stopped reading** indicates a stalled write. The proxy never replays a committed stream.
- **Upstream response stopped sending data** means a read timed out. Successful event streams now allow 300 seconds of silence after headers or between chunks, up from 30. Adjust User Settings `rateLimitProxy.streamIdleSeconds` (whole seconds from 1 to 2147483) and restart the proxy. Other responses still have a 30-second read limit. The separate wait budget applies before headers. VS Code and providers may have shorter timeouts.

The proxy shows at most one interruption warning and one missing-marker advisory per minute. A local HTTPS simulation reproduced the previous 30-second cutoff during a quiet parent stream. This does not establish why a particular live chat ended.

## Retry rules

- Configure classification before relying on retries. The proxy retries a 429 only when it has a usable delay and either a configured transient code or an explicitly trusted delay signal. **Trust Header Only 429** and **Trust JSON Seconds 429** can authorize a retry when the code is absent or unknown. Enable either option only when the provider documents that the signal itself means a transient rejection before generation. A recognized terminal code always prevents a retry.
- A valid `Retry-After` wins. An absent or malformed header falls back to the configured field, which accepts a nonnegative JSON number in seconds. The wait starts when the upstream 429 has been fully read. Zero waits get a 250 ms floor.
- The total wait for response headers defaults to 80 seconds. To change it in VS Code, run **AI Rate Limit Proxy: Open Wait Budget Settings** from the Command Palette or search User Settings for `@id:rateLimitProxy.waitBudgetSeconds`. Edit **Wait Budget Seconds**, then stop and start the proxy. For the standalone proxy, set `RATE_LIMIT_PROXY_WAIT_BUDGET_SECONDS` and restart it. Use whole seconds from 1 to 2,147,483. The budget covers upload, queueing, and cooldown, with 5 seconds reserved for replay connection and response headers. A budget of 5 seconds or less prevents replay.
- The budget ends when response headers are sent, and VS Code may time out sooner than a larger configured value. The proxy waits the full requested interval when it fits. When it cannot fit, it returns the original 429 and continues honoring the shared cooldown for later requests. The second upstream 429 is terminal for the current request and can extend that cooldown. If an upstream cooldown exceeds a request’s wait budget, check the VS Code status bar countdown or the cooldown duration logged in the output channel or standalone terminal. Wait for it to clear, or increase the budget if the client can keep the request open.
- A closed client connection cancels the pending retry or active stream. The tested Copilot Agent can keep the HTTP connection open after you cancel the turn in Chat. In that case, run **AI Rate Limit Proxy: Cancel Pending Retries** after cancelling the turn. This returns the held 429 to the client and preserves the provider cooldown. Connections lost after response headers have been sent are surfaced as stream failures without replay.

Keep upstream credentials in **Configure** and put only routing parameters, such as an API version, in the configured URL. The proxy uses normal HTTPS certificate verification. The listener accepts only the local key on the one Chat Completions route. The provider error schema and supported wait window should be verified against the intended account and model. The packaged tests use a fixture.

## Run the proxy from the repository

Install dependencies with `pnpm install --frozen-lockfile` and create a `.env.proxy` file in the repo root. It is ignored by Git. Set the full HTTPS provider endpoint, the provider API key, and a separate random local key (for example, generate one with `openssl rand -hex 32`).

```dotenv
RATE_LIMIT_PROXY_UPSTREAM_URL=https://provider.example/v1/chat/completions
RATE_LIMIT_PROXY_UPSTREAM_KEY=replace-with-provider-key
RATE_LIMIT_PROXY_LOCAL_KEY=replace-with-random-local-key
```

Run `pnpm proxy` to build and start the loopback listener. Process environment variables override values from the file. Stop with Ctrl+C. If the extension is already listening, stop it or choose another port and update the client URL. Use the standalone local key in VS Code's Custom Endpoint API key prompt, or send it as `Authorization: Bearer <local-key>` from an HTTP client. The terminal identifies proxy-generated errors and upstream responses without logging keys, upstream URLs, or request and response bodies.

| Optional variable | Default or format |
| --- | --- |
| `RATE_LIMIT_PROXY_STREAM_IDLE_SECONDS` | `300`. Whole seconds between successful SSE chunks. |
| `RATE_LIMIT_PROXY_PORT` | `17861` |
| `RATE_LIMIT_PROXY_WAIT_BUDGET_SECONDS` | `80`. Use decimal digits for whole seconds. |
| `RATE_LIMIT_PROXY_UPSTREAM_AUTH` | `bearer`, `api-key`, or `x-api-key` |
| `RATE_LIMIT_PROXY_TRANSIENT_CODES` | JSON array, for example `'["tokens_busy"]'` |
| `RATE_LIMIT_PROXY_TERMINAL_CODES` | JSON array, for example `'["quota_hold"]'` |
| `RATE_LIMIT_PROXY_JSON_SECONDS_PATH` | Dot-separated path, for example `error.retry_after_seconds` |
| `RATE_LIMIT_PROXY_TRUST_HEADER_ONLY_429` | `false` |
| `RATE_LIMIT_PROXY_TRUST_JSON_SECONDS_429` | `false` |

The CLI uses the same [retry rules](#retry-rules) as the extension and passes through 429s by default. For a provider-free test of startup, retry, and streaming, use the standalone HTTPS walkthrough in the [compatibility fixture](compatibility/README.txt).

## Build and test

Use Node 24, the pnpm version in `package.json`, and OpenSSL for the test certificate.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm test:vscode
pnpm package
```

The extension-host smoke uses VS Code 1.148.0 by default and needs a display. Use Xvfb on headless Linux.

The local package is written to `artifacts/ai-rate-limit-proxy.vsix` under the publisher ID `jo-hemphill.ai-rate-limit-proxy`. The tests exercise the production proxy over HTTPS. Use the [compatibility fixture](compatibility/README.txt) to test wait-and-resume behavior in the VS Code client.

See [Publishing](docs/PUBLISHING.md) for release preparation and registry setup.
