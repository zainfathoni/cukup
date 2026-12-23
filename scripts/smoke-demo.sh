#!/usr/bin/env bash
# Check a running copy of the static demo: scripts/smoke-demo.sh https://demo.cukup.dev
set -euo pipefail

base=${1:?Usage: smoke-demo.sh BASE_URL}
attempts=${SMOKE_ATTEMPTS:-10}

headers() { curl --silent --show-error --max-time 20 --output /dev/null --dump-header - "$@"; }
body() { curl --silent --show-error --fail --max-time 20 "$@"; }
fail() {
	echo "Demo check failed: $1" >&2
	return 1
}

check() {
	local page path root robots
	for path in /app /app/history /app/activity '/app/schedule?track=play&range=90'; do
		page=$(headers "$base$path") || return 1
		grep -qi '^HTTP/[0-9.]* 200' <<<"$page" || fail "$path is not 200" || return 1
		grep -qi '^x-robots-tag: noindex, nofollow' <<<"$page" || fail "$path has no noindex header" || return 1
	done
	# Only the static build has this script, so an older server-rendered demo fails here.
	page=$(body "$base/app") || return 1
	grep -q 'src="/assets/demo-pending.js"' <<<"$page" || fail '/app is not the static build' || return 1
	body --output /dev/null "$base/assets/dashboard.js" || return 1
	root=$(headers "$base/") || return 1
	grep -qi '^location: .*/app' <<<"$root" || fail '/ does not redirect to /app' || return 1
	robots=$(body "$base/robots.txt") || return 1
	grep -qx 'User-agent: GPTBot' <<<"$robots" || fail 'robots.txt does not name GPTBot' || return 1
	page=$(headers "$base/missing") || return 1
	grep -qi '^HTTP/[0-9.]* 404' <<<"$page" || fail '/missing is not 404' || return 1
}

# A first deploy also changes DNS, so an old copy can answer for a short time.
for ((attempt = 1; attempt <= attempts; attempt++)); do
	if check; then
		echo "Demo is healthy: $base"
		exit 0
	fi
	((attempt == attempts)) || sleep "${SMOKE_DELAY:-6}"
done
exit 1
