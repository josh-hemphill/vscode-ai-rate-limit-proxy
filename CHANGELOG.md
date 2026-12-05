# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-05

- Local authenticated reverse proxy for a VS Code Chat Custom Endpoint.
- Waits for a classified transient 429 using Retry-After or a configured JSON seconds field, then replays once within the client budget.
- Preserves streamed responses and supports cancellation, shared cooldown and authenticated upstream HTTPS.
- Verified in a packaged VS Code Agent turn using a scripted upstream.
