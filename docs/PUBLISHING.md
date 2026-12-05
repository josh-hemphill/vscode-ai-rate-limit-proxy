# Publishing

Extension ID: `jo-hemphill.ai-rate-limit-proxy`. This extension uses the
[AI Endpoint Normalizer release flow](https://github.com/josh-hemphill/vscode-ai-normalizer/blob/latest/docs/PUBLISHING.md)
and produces a single VSIX. It runs on the VS Code Node extension host.

## Release

1. Run **Actions → Release prep** on the default `latest` branch with the next
   numeric version. The workflow opens a PR with the updated version and
   changelog. The local equivalent is `pnpm run release:prep 0.1.1`.
2. Review and merge the PR. For the initial version, the manifest and
   changelog already contain `0.1.0`.
3. Tag the reviewed commit with the matching `vX.Y.Z` tag and push the tag.
   The release workflow checks the tag and changelog, runs the tests, and
   attaches `ai-rate-limit-proxy.vsix` to a GitHub pre-release.
4. If registry publishing is enabled, the **marketplace** environment job
   publishes that same artifact to Visual Studio Marketplace and Open VSX.

As in the Normalizer, packages are marked **pre-release**. Use plain
`major.minor.patch` versions. The pre-release designation is set by the
packaging command. CI runs the tests and a VS Code extension-host smoke
check on the minimum supported version and stable.

## Enable registry publishing

Set the repository Actions variable `PUBLISH_REGISTRIES` to `true` to publish
tagged releases to both registries. The jobs run independently and use the
same VSIX attached to the GitHub pre-release.

### Visual Studio Marketplace

Configure Trusted Publishing for publisher `jo-hemphill` with repository owner
`josh-hemphill`, repository `vscode-ai-rate-limit-proxy`, workflow
`release.yml`, and environment `marketplace`. The workflow uses
`vsce publish --oidc` with GitHub's `id-token: write` permission. See the
[Marketplace instructions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing).

To use optional PFX signing, add `VSIX_SIGNING_PFX_BASE64` and
`VSIX_SIGNING_PFX_PASSWORD` to the `marketplace` environment.

### Open VSX

Set the GitHub Actions secret `OVSX_PAT` at the repository level or in the
`marketplace` environment. It must have publishing access to the
`jo-hemphill` namespace. The VSIX carries the project's MIT license.

## Local package

Run `pnpm run package:pre-release` with Node 24 and the pnpm version in
`package.json`. Inspect `artifacts/ai-rate-limit-proxy.vsix` with `unzip -l`.
