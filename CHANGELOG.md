# Changelog

## [Unreleased]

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
