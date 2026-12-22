#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
bun run build:plugin
mkdir -p dist/plugins
cp dist/plugin.js dist/plugins/cukup.js
cp dist/contributor.js dist/plugins/cukup-contributor.js
cp LICENSE dist/plugins/
cd dist/plugins
bun -e 'for (const path of ["./cukup.js", "./cukup-contributor.js"]) {
  const plugin = await import(path)
  if (typeof plugin.default !== "function" || !plugin.description) throw new Error(`Invalid plugin: ${path}`)
}'
shasum -a 256 cukup.js cukup-contributor.js LICENSE > SHA256SUMS
shasum -a 256 -c SHA256SUMS
