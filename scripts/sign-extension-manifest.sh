#!/usr/bin/env bash
set -euo pipefail

manifest="${1:?manifest path required}"
signature="${2:?signature output path required}"
pfx="${VSIX_SIGNING_PFX_PATH:?PFX path required}"
: "${VSIX_SIGNING_PFX_PASSWORD:?PFX password required}"

signing_dir="$(mktemp -d)"
trap 'rm -rf -- "$signing_dir"' EXIT
umask 077
openssl pkcs12 -in "$pfx" -passin env:VSIX_SIGNING_PFX_PASSWORD -nocerts -nodes -out "$signing_dir/key.pem"
openssl pkcs12 -in "$pfx" -passin env:VSIX_SIGNING_PFX_PASSWORD -clcerts -nokeys -out "$signing_dir/cert.pem"
openssl smime -sign -binary -in "$manifest" -signer "$signing_dir/cert.pem" \
  -inkey "$signing_dir/key.pem" -outform DER -nodetach -out "$signature"
