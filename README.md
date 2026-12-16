# AI Rate Limit Proxy

A local reverse proxy for a bring-your-own-key model in VS Code Chat. It waits for a confirmed transient upstream `429` and makes one retry before returning a response to Chat. It accepts `Retry-After` seconds or HTTP dates and an explicitly configured JSON seconds field. Successful responses, including server-sent events (SSE), stream through to the current chat or agent turn.

## Install and connect

Use desktop VS Code 1.148 or later and a trusted local workspace. The tested client is the Copilot harness in the Chat view. The extension runs one loopback listener for [one or more OpenAI-compatible Chat Completions upstreams](#multiple-endpoints-and-key-balancing). Connect a model you can access through VS Code’s **Custom Endpoint**.

1. Run **Extensions: Install from VSIX** and select the packaged extension.
2. Run **AI Rate Limit Proxy: Configure**. Enter the provider's full HTTPS Chat Completions URL and API key. Select the provider's authentication header. The key is stored in VS Code SecretStorage and bound to that URL.
3. Open the extension settings. Set **Transient Codes** to the exact documented `error.code` or `error.type` values that mean the provider refused this generation before processing. Add any provider-specific quota or other unrecoverable codes to **Terminal Codes**. If the response includes a numeric seconds field, set **JSON Seconds Path** to its exact path, such as `error.retry_after_seconds` if your provider defines that field. See the [retry rules](#retry-rules).
4. Run **AI Rate Limit Proxy: Start** and **AI Rate Limit Proxy: Copy Local API Key**. In **Chat: Manage Language Models**, add a **Custom Endpoint** provider, choose **Chat Completions**, and enter the copied **local** key through the API key prompt. Keep the generated `apiKey` secret input in `chatLanguageModels.json`.
5. Set the model URL to `http://127.0.0.1:17861/v1/chat/completions`, or paste the URL from **Copy Local Endpoint** if you changed the port. VS Code sends the configured key as a bearer token. If you followed the earlier setup instructions, remove the `X-Rate-Limit-Proxy-Key` entry from the model’s `requestHeaders`. Keep the actual model ID and token limits. Set `toolCalling` only for a model that supports tools.

6. Select the model in Chat's picker. For the Copilot harness, enable `chat.agentHost.byokModels.enabled` if required by your VS Code configuration. Choose a model with tools to use Agent mode. Organization policy may restrict BYOK.

Copy the local key from the window running the proxy, after **Start** completes. That window also owns **Stop** and **Cancel Pending Retries**. The status item shows the connection or cooldown and opens the **AI Rate Limit Proxy** output channel. The channel reports status and retry timing. It excludes keys, URL query strings, prompts, and responses.

**Start** enables automatic start on the next eligible VS Code launch. **Stop** in the window that owns the listener closes it and disables automatic start. Use **AI Rate Limit Proxy: Disable Automatic Start** to turn off future startup after a failed launch or while leaving a running listener active. You can also select that action in the automatic-start error notification. Provider, port, wait budget, and retry rule changes apply on the next stop/start. To switch back, select your previous model and stop or disable the proxy extension.

## Multiple endpoints and key balancing

Existing setups keep their default URL, key, settings and **Configure** workflow. New setups can skip Configure and use only named endpoints. All endpoints run together on the configured loopback port.

1. Stop the proxy in its owning window. Run **AI Rate Limit Proxy: Manage Endpoints** → **Add Endpoint**. Choose a public name such as `work` (lowercase letters, digits and hyphens, starting with a letter). Names appear in local URLs and logs.
2. Enter the full provider HTTPS Chat Completions URL and authentication type. Enter one provider key to pin usage. Press Enter on the next empty key field to finish, or add more keys for that same URL and [choose a balancing strategy](#choose-a-balancing-strategy). Use only interchangeable keys with matching model access and independently authorized limits. Use single-key endpoints for separate accounts, shared quotas, or provider-side conversation state.
3. Choose **Pass through 429s** unless the provider guarantees a retry is safe. **Review and copy current retry settings** saves an independent snapshot of the retry rules shown. Check them against this provider before confirming. Future default settings changes do not alter this snapshot.
4. Save and repeat for other endpoints. Run **Start** once. For each endpoint, run **Copy Local Endpoint** and **Copy Local API Key**, choosing the same name both times. Add a separate **Custom Endpoint** provider group in **Chat: Manage Language Models** for each local key. Use distinguishable group names, select **Chat Completions** explicitly, and use the actual upstream model ID in each group. Pick the desired entry per chat. Never paste a provider key into the local model configuration.

| Example selection | Local URL at the default port | Routing |
| --- | --- | --- |
| default | `http://127.0.0.1:17861/v1/chat/completions` | Original Configure credential |
| work | `http://127.0.0.1:17861/profiles/work/v1/chat/completions` | Two keys on provider A, if entered |
| personal | `http://127.0.0.1:17861/profiles/personal/v1/chat/completions` | One key on provider B or a distinct key on A |

### Choose a balancing strategy

**Sticky conversations** is the default for new and existing named pools, including saved endpoints without a strategy. To change it, stop the proxy, run **AI Rate Limit Proxy: Manage Endpoints**, select a multi-key endpoint, choose **Change Balancing Strategy**, save and start again. **View Details** and the startup log show the strategy and retry permissions. The local URL and local key stay the same. **Configure** and the standalone CLI still use one provider key.

| Strategy | New requests | Already-sent request after a verified rejection |
| --- | --- | --- |
| Sticky conversations | Assign new chats in rotation. Wait for a busy assigned key. If it is cooling, use an available key and keep that assignment after recovery. | Same key unless you authorize alternate-key replay. With authorization, another eligible key can serve the retry while the original key cools. |
| Round robin | Rotate each request across available keys. | Wait for the original key. |

**Rate-limit handling.** A busy key is still waiting for headers or for 429 inspection to finish. A cooling key received a verified transient 429 with a usable delay. Both strategies avoid cooling keys for new requests. A profile with **Pass through 429s** has no trusted rejection signal, so it does not publish cooldowns or retry. Existing retry rules continue to permit only same-key replay until you opt in. If a later turn moves to a different key during cooldown, a same-key retry waits for that turn's headers and preserves the newer assignment.

For a sticky pool, select **Change Retry Policy** → **Review and copy current retry settings**. Choose **Copy & Allow Failover** only if the provider documents those rejections as specific to one key, guarantees generation did not start and permits replay on another interchangeable key. For shared quotas, keep a single key. Choose **Same Key Only** to keep replay on the original key. Replacing keys or switching to round robin clears alternate-key permission. Review the rules again to restore it. No request gets more than one replay or crosses to a different endpoint.

**How conversations are matched.** The proxy uses a temporary keyed fingerprint of the text in the first user message in uncompressed JSON. It ignores system messages, tool results and later turns. A client that knows its chat ID can supply one local `X-Rate-Limit-Proxy-Conversation-Id` header (1–256 visible ASCII characters, excluding commas and spaces). This overrides the fingerprint. Avoid a static model-level value because it groups every chat on that model. Invalid or repeated headers fall back to message text. If neither is usable, including an image-only opening, the request uses the next available key and logs “No conversation hint”.

The header stays local. The proxy forwards the original body and keeps no prompts or raw IDs in routing state or logs. Each endpoint remembers up to 1,024 recent fingerprints for one hour of inactivity. Restarting clears them. Identical opening text can group unrelated chats. Truncation, changes to the opening context, or a sub-agent with its own history can lose the match. Stickiness may help providers reuse cached prefixes. It cannot guarantee a cache hit or lower charges.

### Dispatch and lifecycle

- Up to eight named endpoints, each with one to eight distinct provider keys. The same URL and key pair cannot appear twice, including the default. To move the default key into a pool, stop the proxy, clear **Upstream URL** in User Settings, then add the named endpoint and enter the keys. The old credential remains bound to its old URL. To switch back, remove the overlapping profile and restore that URL or run Configure. To roll back the extension, stop it first and use the default configuration with the earlier version.
- If all keys are cooling, new requests wait for the earliest available slot within the header budget or receive a local 429 with Retry-After when finite. A busy queue that runs out of time returns 503. A held retry that no longer fits returns its original 429. Capacity is eight active requests per endpoint, sixteen total, with a shared 24-connection limit. **Cancel Pending Retries** targets the selected endpoint. Stop affects every endpoint. Logs identify endpoint, key position and request number. Key positions restart at 1 within each pool and may change after edits.
- Use **Manage Endpoints** to inspect a named endpoint, replace its full key list, change its retry policy or remove it. Replacement keeps its URL and local key. To change destination or authentication, remove and recreate the endpoint. Copy its new local key to the client. Cancel before confirmation to discard edits.
- A running window keeps its startup configuration, including keys removed from another window. Stop and start the owner to apply edits. Revoke retired keys with the provider for immediate invalidation. If another window changed an entry, reopen Manage Endpoints. If credentials cannot be loaded, reload VS Code, check the system keyring and retry. If necessary remove and recreate the damaged entry. Startup checks every endpoint before binding.
- Named records live in VS Code SecretStorage. The local index under the VS Code user data directory at `User/globalStorage/jo-hemphill.ai-rate-limit-proxy/profiles.json` contains public names and revision IDs only. Revisions prevent a stale window from selecting superseded keys. A crash during a save can leave an unused secret or an unavailable revision. If the index is corrupted, close all windows and restore a trusted matching backup, or move the damaged index aside and recreate the entries. For persistent “storage is busy” after a crash, close all VS Code windows before removing the empty `profiles.lock` directory next to the index. Never remove an active lock.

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
- The budget ends when response headers are sent, and VS Code may time out sooner than a larger configured value. The proxy honors the full interval on the affected key. Authorized failover can use another key sooner. When no permitted retry fits, it returns the original 429 and continues honoring that provider key’s cooldown for later requests. The second upstream 429 is terminal for the current request and can extend that cooldown. If an upstream cooldown exceeds a request’s wait budget, check the VS Code status bar countdown or the cooldown duration logged in the output channel or standalone terminal. Wait for it to clear, or increase the budget if the client can keep the request open.
- A closed client connection cancels the pending retry or active stream. The tested Copilot Agent can keep the HTTP connection open after you cancel the turn in Chat. In that case, run **AI Rate Limit Proxy: Cancel Pending Retries** after cancelling the turn. This returns the held 429 to the client and preserves the provider cooldown. Connections lost after response headers have been sent are surfaced as stream failures without replay.

Enter upstream credentials through **Configure** or **Manage Endpoints** and put only routing parameters, such as an API version, in the configured URL. The proxy uses normal HTTPS certificate verification. The listener accepts only the corresponding local key on each exact Chat Completions route. The provider error schema and supported wait window should be verified against the intended account and model. The packaged tests use a fixture.

## Run the proxy from the repository

Named endpoint management is a VS Code feature. To debug separate destinations from the CLI, run separate processes with different ports and local keys. Each process has one provider key.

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
