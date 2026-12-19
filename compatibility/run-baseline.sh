#!/usr/bin/env bash
# Build the reference proxies from immutable revisions outside the extension tree.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

build_reference() {
  local repo=$1 revision=$2 name=$3
  local dir="$scratch/$name"
  git init -q "$dir"
  git -C "$dir" fetch -q --depth=1 "https://github.com/josh-hemphill/$repo.git" "$revision"
  git -C "$dir" checkout -q --detach FETCH_HEAD
  test "$(git -C "$dir" rev-parse HEAD)" = "$revision"
  echo "$repo $revision"
  sha256sum "$dir/Cargo.lock"
  cargo build --locked --manifest-path "$dir/Cargo.toml" --target-dir "$dir/target" -p "$name-proxy"
}

pnpm run build
build_reference vscode-ai-normalizer 7b64490ff475a6b6791eb99dc1592e193831d355 normalizer
build_reference vscode-llm-sidecar 967f9e706829966747ec18e245ace87b29650f67 sidecar
NORMALIZER_PROXY="$scratch/normalizer/target/debug/normalizer-proxy" \
SIDECAR_PROXY="$scratch/sidecar/target/debug/sidecar-proxy" \
  node --test compatibility/baseline.test.cjs
