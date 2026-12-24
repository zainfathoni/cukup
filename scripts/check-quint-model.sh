#!/usr/bin/env bash
# Type-check the Quint model of plugin-to-service sync, run its scripted scenarios, and run the
# random simulator against its invariants. Usage: scripts/check-quint-model.sh [samples]
set -euo pipefail

cd "$(dirname "$0")/../formal/quint"
samples="${1:-1000}"
quint="${QUINT:-npx --yes @informalsystems/quint@0.35.0}"
spec=cukupSync.qnt
# The TypeScript evaluator needs no download; the default Rust one is fetched from GitHub.
backend="--backend=typescript"

$quint typecheck "$spec"

for main in safe pluginRestore serviceRestore pluginRestoreUnfixed serviceRestoreUnfixed; do
	$quint test "$spec" --main="$main" $backend --max-samples=20
done

$quint run "$spec" --main=safe $backend --invariant=SyncSafety --max-samples="$samples" --max-steps=40
$quint run "$spec" --main=pluginRestore $backend --invariant=PluginRestoreSafety --max-samples="$samples" --max-steps=30
$quint run "$spec" --main=serviceRestore $backend --invariant=ServiceRestoreSafety --max-samples="$samples" --max-steps=30
