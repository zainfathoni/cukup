#!/usr/bin/env bash
set -euo pipefail
# Run from the repository root. Only the disposable copy receives mutations.
dir=$(mktemp -d verification/time/.mutants-XXXXXX)
trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/verification/time"
cp -R plugin service "$dir/"
cp verification/time/simulate.ts "$dir/verification/time/"
run() { bun "$dir/verification/time/simulate.ts" >"$dir/result" 2>&1; }
run || { cat "$dir/result"; exit 1; }
mutate() {
    sed "$2" "plugin/$1" >"$dir/plugin/$1"
    if run || ! grep -q 'AssertionError:' "$dir/result"; then
        cat "$dir/result"
        echo "Expected a failed assertion for $1" >&2
        exit 1
    fi
    echo "$1: $(grep -m1 '^error:' "$dir/result")"
    cp "plugin/$1" "$dir/plugin/$1"
}
mutate sync.ts 's/> MAX_CLIENT_CLOCK_SKEW_MS/>= MAX_CLIENT_CLOCK_SKEW_MS/'
mutate legacy-amp-adapter.ts 's/monotonicAt - startedAt/monotonicAt - startedAt + 1/'
mutate store.ts "s/result.status === 'duplicate'/false/"
