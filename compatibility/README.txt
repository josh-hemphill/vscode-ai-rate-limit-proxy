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
