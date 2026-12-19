VS Code agent wait-and-resume compatibility fixture

This fixture uses a local scripted upstream and a separate loopback adapter in
one Node process. It exercises the real VS Code Copilot agent against an
OpenAI-compatible Chat Completions endpoint without a provider account or key.
Use Node 24 or later and a separate VS Code desktop profile for the test.

From the repository root, prepare an isolated workspace and launch the fixture.

    fixture_dir=$(mktemp -d /tmp/vscode-429-fixture.XXXXXX)
    mkdir -p "$fixture_dir/workspace" "$fixture_dir/profile/User" "$fixture_dir/extensions" "$fixture_dir/copilot"
    printf '%s\n' 'fixture-file-content-7f328a' > "$fixture_dir/workspace/sentinel.txt"
    cp compatibility/chatLanguageModels.example.json "$fixture_dir/profile/User/chatLanguageModels.json"
    printf '%s\n' "$fixture_dir"
    node compatibility/fixture.mjs "$fixture_dir/workspace/sentinel.txt"

In a second terminal, set fixture_dir to the printed directory. Launch VS Code
with the same workspace, separate settings, and separate Copilot state.

    COPILOT_HOME="$fixture_dir/copilot" code --user-data-dir "$fixture_dir/profile" --extensions-dir "$fixture_dir/extensions" "$fixture_dir/workspace"

If needed, set chat.agentHost.byokModels.enabled to true in the isolated
profile. Open Chat: Manage Language Models to load the fixture model. Select
429 Compatibility Fixture in Chat, use Agent mode with the Copilot harness,
and start each case in a fresh chat. The example uses a dummy fixture key
with the Custom Endpoint's default bearer authentication.

Submit one of these prompts per run.

    COMPAT_3_HEADER_B1. Run the fixture and read sentinel.txt if it calls the read tool.
    COMPAT_60_JSON_B1. Run the fixture and read sentinel.txt if it calls the read tool.
    COMPAT_90_HEADER_B1. Run the fixture and read sentinel.txt if it calls the read tool.

Change the final suffix for any rerun. The mock 429 uses Retry-After for the
HEADER case and error.retry_after_seconds with no Retry-After for the JSON
case. The JSON field is synthetic. For the throttled generation, upstream
attempts 1 and 2 must have the same body hash, and waitedMs on attempt 2 must
be at least the advertised delay. In the same VS Code turn the first response
text should appear while the turn is still active, followed by one file read
and completion. The subsequent tool-result request is a new generation, not
a repeat attempt. It should have sentinelRead set to true and toolResults set
to 1. The UI should finish with "Fixture tool result received. Fixture stream
complete." The two send points of each SSE stream are spaced 2.2 seconds apart
to make incremental rendering observable.

Stop the fixture with Ctrl+C and close the isolated VS Code window when done.

Packaged extension test

Package and install the VSIX into a fresh desktop VS Code profile. Start
the fixture in HTTPS-only mode with a disposable localhost certificate
and the same sentinel workspace. For example, using the fixture_dir
above in an isolated profile:

    openssl req -x509 -newkey rsa:2048 -nodes -batch -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -keyout "$fixture_dir/key.pem" -out "$fixture_dir/cert.pem"
    node compatibility/fixture.mjs "$fixture_dir/workspace/sentinel.txt" --https "$fixture_dir/cert.pem" "$fixture_dir/key.pem"

Launch that isolated VS Code process with NODE_EXTRA_CA_CERTS pointing
to cert.pem so it trusts the fixture while normal TLS verification stays
on. Configure the logged HTTPS upstream URL and fixture-upstream-key
using Authorization: Bearer. Set Transient Codes to
fixture_transient_rate_limit and JSON Seconds Path to
error.retry_after_seconds. Connect the VS Code model using the
extension README and its real Copy Local API Key command. The fixture
checks the upstream credential and the gateway’s Via header and
rejects any forwarded copy of the explicit local key header.

Use a new case ID, for example COMPAT_60_JSON_RELEASE or
COMPAT_8_HEADER_CANCEL. Compare the fixture's first request, 429,
replayed request, and final tool-result request with the visible turn.
For Cancel, stop the turn as soon as the proxy shows the cooldown, then
run AI Rate Limit Proxy: Cancel Pending Retries. The Agent can leave its
HTTP connection open after the turn stops. Verify that no second upstream
request arrives after the delay.


Standalone HTTPS test (no provider credentials)

From the repository root, run pnpm install --frozen-lockfile once. In the
first terminal, create a fixture directory and certificate, then launch the
fixture on port 17461. Keep the terminal open and note the printed directory.

    fixture_dir=$(mktemp -d /tmp/proxy-https-fixture.XXXXXX)
    printf '%s\n' 'fixture-file-content-7f328a' > "$fixture_dir/sentinel.txt"
    openssl req -x509 -newkey rsa:2048 -nodes -batch -days 1 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 -keyout "$fixture_dir/key.pem" -out "$fixture_dir/cert.pem"
    printf '%s\n' "$fixture_dir"
    node compatibility/fixture.mjs "$fixture_dir/sentinel.txt" --https "$fixture_dir/cert.pem" "$fixture_dir/key.pem" 17461

In the second terminal, set fixture_dir to the directory printed above and
start the standalone proxy. Ports 17461 and 17462 must be free. The keys below
are disposable fixture values. NODE_EXTRA_CA_CERTS trusts only the additional
fixture certificate for this process, together with Node's usual trusted CAs.

    NODE_EXTRA_CA_CERTS="$fixture_dir/cert.pem" \
    RATE_LIMIT_PROXY_PORT=17462 \
    RATE_LIMIT_PROXY_UPSTREAM_URL=https://127.0.0.1:17461/v1/chat/completions \
    RATE_LIMIT_PROXY_UPSTREAM_AUTH=bearer \
    RATE_LIMIT_PROXY_UPSTREAM_KEY=fixture-upstream-key \
    RATE_LIMIT_PROXY_LOCAL_KEY=fixture-local-key \
    RATE_LIMIT_PROXY_TRANSIENT_CODES='["fixture_transient_rate_limit"]' \
    RATE_LIMIT_PROXY_WAIT_BUDGET_SECONDS=80 \
    pnpm proxy

In a third terminal, send a request. Change the final marker suffix each time
you repeat a case, so the fixture sends a fresh 429.

    curl --no-buffer --fail-with-body http://127.0.0.1:17462/v1/chat/completions \
      -H 'Authorization: Bearer fixture-local-key' \
      -H 'Content-Type: application/json' \
      --data '{"model":"compat-429","stream":true,"messages":[{"role":"user","content":"COMPAT_1_HEADER_CLI1"}]}'

The proxy prints a one-second cooldown and a replay. Curl then prints SSE
chunks followed by data: [DONE]. To test the budget gate, use a new marker
such as COMPAT_90_HEADER_CLI2. The proxy returns the fixture's original 429
without replay and honors the cooldown for later requests. Wait for the
cooldown to expire or restart this local test proxy before trying a new case. Stop both
processes with Ctrl+C when done.

Three-proxy compatibility baseline
==================================

From the repository root on Linux, use Node 24+, pnpm 11.5.0, Git, Bash,
OpenSSL, sha256sum and stable Rust with a native build toolchain.

    pnpm install --frozen-lockfile
    RUSTUP_TOOLCHAIN=stable bash compatibility/run-baseline.sh

The script fetches exact Normalizer and Sidecar commits from GitHub and builds
their locked Cargo workspaces in a temporary directory. Allow network access
for source and dependency downloads. The tests use loopback only. They need
no provider account, editor, GPU, llama-server or GGUF file. The separate
editor fixture above still covers Copilot's actual wait-and-resume behavior.

For repeated offline tests after building the three projects, pass absolute
paths to the two trusted proxy executables from the pinned revisions.

    NORMALIZER_PROXY=/path/to/normalizer-proxy \
    SIDECAR_PROXY=/path/to/sidecar-proxy \
      node --test compatibility/baseline.test.cjs

Expected observations
---------------------

* The TypeScript proxy waits at least one second on a confirmed transient
  429, then submits the same JSON request once. The upstream withholds
  [DONE] until the client receives the first complete SSE event.
* Normalizer extracts read_file with the original arguments and call ID,
  then converts the call and editor result back into XML history. It keeps
  the provider's stop finish reason on this non-streaming JSON response.
* Sidecar receives the same tool definition on a pass-through route. Only
  the local fake binder selects an action and fills its arguments. The
  upstream sees no structured tools or tool_choice. The editor receives
  one tool call with finish reason tool_calls and no intermediate plan.
  This check does not imply that all prose or context stays local.
* Both Rust tool paths currently relay a 429 body without Retry-After.
  Neither retries or starts binding after that rejection.

The last observation and Normalizer's stop marker document current limitations.
For Gateway, handle retry before tool conversion, preserve the original 429 and
its timing header when replay is unsafe, and emit tool_calls for extracted
calls. Review those differences explicitly when adding Gateway comparisons.
Change reference SHAs in run-baseline.sh only after reviewing changed behavior.
