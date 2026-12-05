#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
vsix="${1:-$root/artifacts/ai-rate-limit-proxy.vsix}"
[[ -f "$vsix" ]] || { printf 'VSIX not found: %s\n' "$vsix" >&2; exit 1; }
: "${VSCE_PAT:?Set VSCE_PAT in the marketplace environment}"

args=(publish --packagePath "$vsix" --pre-release)
if [[ -n "${VSIX_SIGNING_PFX_BASE64:-}" ]]; then
  : "${VSIX_SIGNING_PFX_PASSWORD:?Set VSIX_SIGNING_PFX_PASSWORD to enable signing}"
  signing_dir="$(mktemp -d)"
  trap 'rm -rf -- "$signing_dir"' EXIT
  export VSIX_SIGNING_PFX_PATH="$signing_dir/signing.pfx"
  (umask 077; printf '%s' "$VSIX_SIGNING_PFX_BASE64" | base64 --decode > "$VSIX_SIGNING_PFX_PATH")
  args+=(--sign-tool "$root/scripts/sign-extension-manifest.sh")
fi

pnpm exec vsce "${args[@]}"
