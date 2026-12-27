#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly project_root
readonly operator="$project_root/scripts/deploy-service"

root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT

release="$root/release"
fake_bin="$root/bin"
real_git="$(command -v git)"
real_bun="$(command -v bun)"
mkdir -p "$release/service" "$release/config" "$release/scripts" "$release/.kamal" "$fake_bin"
printf 'const DATABASE_VERSION = 4\n' > "$release/service/store.ts"
# Leave more than a pipe buffer after the match to exercise early reader exit.
printf '// %262144s\n' '' >> "$release/service/store.ts"
sed '/cmd: --groups/d' "$project_root/config/deploy.service.yml" > "$release/config/deploy.service.yml"
cp "$project_root/scripts/check-service-runtime.ts" "$release/scripts/check-service-runtime.ts"
git -C "$release" init -q
git -C "$release" config user.name test
git -C "$release" config user.email test@example.com
git -C "$release" config commit.gpgsign false
git -C "$release" add .
git -C "$release" commit -qm prior
prior="$(git -C "$release" rev-parse HEAD)"
cp "$project_root/config/deploy.service.yml" "$release/config/deploy.service.yml"
printf '// candidate\n' >> "$release/service/store.ts"
git -C "$release" add .
git -C "$release" commit -qm candidate
candidate="$(git -C "$release" rev-parse HEAD)"

cat > "$fake_bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
endpoint=""
for argument in "$@"; do
	if [[ "$argument" == repos/* ]]; then
		endpoint="$argument"
		break
	fi
done
[[ "$endpoint" == repos/Example-Owner/Cukup/* ]]
case "$endpoint" in
	*/git/ref/heads/main)
		printf '%s\n' "$TEST_CANDIDATE"
		;;
	*/actions/workflows/publish-service.yml/runs)
		# GitHub omitted the successful rerun from the status-filtered list.
		for argument in "$@"; do
			if [[ "$argument" == status=completed ]]; then
				printf '%s\n' '{"workflow_runs":[]}'
				exit 0
			fi
		done
		jq -n --arg sha "$TEST_CANDIDATE" --arg conclusion "${TEST_PUBLISH_CONCLUSION:-success}" \
			--arg event "${TEST_PUBLICATION_EVENT:-push}" '{
			workflow_runs: [{
				name: "Publish service image",
				path: ".github/workflows/publish-service.yml",
				event: $event,
				head_branch: "main",
				head_sha: $sha,
				status: "completed",
				conclusion: $conclusion,
				run_attempt: 2
			}]
		}'
		;;
	*/actions/runs/123)
		jq -n --arg sha "${TEST_PUBLISHED_SHA:-$TEST_CANDIDATE}" '{
			id: 123, name: "Publish service image", path: ".github/workflows/publish-service.yml",
			event: "workflow_dispatch", head_branch: "main", head_sha: $sha, status: "completed", conclusion: "success"
		}'
		;;
	*/commits/*)
		jq -n --arg sha "${endpoint##*/}" '{
			sha: $sha,
			commit: { verification: { verified: true, reason: "valid" } }
		}'
		;;
	*) exit 1 ;;
esac
EOF

cat > "$fake_bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == pull ]]; then
	exit 0
fi
if [[ "$1" == run ]]; then
	[[ "$*" == *' --entrypoint bun '*" run -" ]]
	if [[ "${TEST_BAD_CANDIDATE_RUNTIME:-0}" == 1 ]]; then
		printf 'raw transport diagnostic on stdout\n'
		printf 'raw transport diagnostic on stderr\n' >&2
		exit 1
	fi
	exit 0
fi
if [[ "$1 $2" == "image inspect" ]]; then
	source=https://github.com/Example-Owner/Cukup
	if [[ "${TEST_BAD_IMAGE_SOURCE:-0}" == 1 ]]; then source=https://github.com/Other-Owner/Cukup; fi
	id="sha256:$(printf "${TEST_IMAGE_ID_HEX:-b}%.0s" {1..64})"
	digest="ghcr.io/example-owner/cukup@sha256:$(printf "${TEST_IMAGE_DIGEST_HEX:-a}%.0s" {1..64})"
	jq -n --arg sha "$TEST_CANDIDATE" --arg source "$source" --arg id "$id" --arg digest "$digest" '[{
		Id: $id,
		Os: "linux",
		Architecture: "amd64",
		Config: { Labels: {
			service: "cukup-service",
			"org.opencontainers.image.source": $source,
			"org.opencontainers.image.revision": $sha
		} },
		RepoDigests: [$digest]
	}]'
	exit 0
fi
exit 1
EOF

cat > "$fake_bin/kamal" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s %s\n' "${VERSION:-}" "$*" >> "$TEST_KAMAL_LOG"
[[ "$CUKUP_IMAGE" == example-owner/cukup && "$KAMAL_REGISTRY_USERNAME" == Example-Owner ]]
if [[ "$*" == *"lock status"* ]]; then
	if [[ "${TEST_LOCKED:-0}" == 1 ]]; then
		printf 'Locked by: prior deployment\n'
	else
		printf 'There is no deploy lock\n'
	fi
fi
if [[ "$1 $2" == 'build pull' ]]; then
	if (( $(grep -Fc " build pull " "$TEST_KAMAL_LOG") <= ${TEST_PULL_FAILURES:-0} )); then
		printf 'raw transport diagnostic\n' >&2
		exit 1
	fi
elif [[ "$1" == redeploy || "$1 $2" == 'app boot' ]]; then
	printf candidate > "$TEST_RUNNING_STATE"
	if [[ "${TEST_DEPLOY_FAIL:-0}" == 1 ]]; then
		printf 'raw transport diagnostic on stdout\n'
		printf 'raw transport diagnostic on stderr\n' >&2
		exit 1
	fi
elif [[ "$1" == rollback ]]; then
	[[ "$VERSION" == "$TEST_PRIOR" && "$2" == "$TEST_PRIOR" ]]
	printf '%s' "${CUKUP_OIDC_CONTRIBUTORS:-}" > "$TEST_RUNNING_STATE.rollback-ids"
	printf '%s' "${CUKUP_APNS_PRODUCTION:-}" > "$TEST_RUNNING_STATE.rollback-apns"
	if [[ -v CUKUP_WORK_PROJECTS ]]; then
		printf 'CUKUP_WORK_PROJECTS=%s' "$CUKUP_WORK_PROJECTS" > "$TEST_RUNNING_STATE.rollback-env"
	else
		: > "$TEST_RUNNING_STATE.rollback-env"
	fi
	printf rolled-back > "$TEST_RUNNING_STATE"
elif [[ "$1 $2" == 'app start' ]]; then
	[[ "$VERSION" == '1111111111111111111111111111111111111111-trust-test' || "$VERSION" == "$TEST_PRIOR" ]]
	[[ "${TEST_START_FAILURE:-0}" != 1 ]]
	if [[ "$(cat "$TEST_RUNNING_STATE")" == candidate ]]; then
		printf both > "$TEST_RUNNING_STATE"
	else
		printf prior > "$TEST_RUNNING_STATE"
	fi
	if [[ "${TEST_RECREATED_RECOVERY:-0}" == 1 ]]; then
		touch "$TEST_RUNNING_STATE.recreated"
	fi
fi
EOF

cat > "$fake_bin/ssh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
command="${*: -1}"
printf '%s\n' "$command" >> "$TEST_SSH_LOG"
state="$(cat "$TEST_RUNNING_STATE" 2>/dev/null || printf prior)"
if [[ -n "${TEST_SQLITE_DIRECTORY:-}" && "$command" == *'sqlite3 -readonly'* ]]; then
	live=pre
	if [[ "$state" == candidate ]]; then live=candidate; fi
	if [[ "$state" == rolled-back ]]; then live=rollback; fi
	command="${command//\/srv\/example-cukup-data\/cukup.sqlite/$TEST_SQLITE_DIRECTORY/$live.sqlite}"
	command="${command//\/srv\/example-cukup-backups\/test-backup.sqlite/$TEST_SQLITE_DIRECTORY/pre.sqlite}"
	exec bash -c "${command#sudo -n }"
fi
case "$command" in
	*"docker rmi "*) PATH="$TEST_REMOTE_BIN:$PATH" sh -c "$command" ;;
	*"docker ps -q"*)
		[[ "$state" != both && "$state" != stopped ]]
		version="$TEST_PRIOR"
		image="ghcr.io/example-owner/cukup:$version"
		id="$(printf 'b%.0s' {1..64})"
		if [[ "$state" == candidate ]]; then
			version="$TEST_CANDIDATE"
			image="ghcr.io/example-owner/cukup:$version"
			id="$(printf 'd%.0s' {1..64})"
		elif [[ "${TEST_TRUST_BASELINE:-0}" == 1 ]]; then
			version='1111111111111111111111111111111111111111-trust-test'
			image='example-owner/cukup:trust-test'
			id="$(printf 'e%.0s' {1..64})"
			if [[ "${TEST_BAD_BASELINE_NAME:-0}" == 1 ]]; then version="$version-other"; fi
			if [[ "${TEST_BAD_BASELINE_IMAGE:-0}" == 1 ]]; then image='example-owner/cukup:unknown'; fi
			if [[ "${TEST_BAD_BASELINE_CONTAINER_ID:-0}" == 1 ]]; then id="$(printf 'b%.0s' {1..64})"; fi
			if [[ -f "$TEST_RUNNING_STATE.recreated" ]]; then id="$(printf 'f%.0s' {1..64})"; fi
		fi
		printf '%s\t/%s\t%s\n' \
			"$id" "cukup-service-web-$version" "$image"
		;;
	*"--format '{{.Id}} {{.Image}}'"*)
		printf '%s sha256:%s\n' "$(printf 'b%.0s' {1..64})" "$(printf 'a%.0s' {1..64})"
		;;
	*"--format '{{.Image}}'"*)
		if [[ "${TEST_BAD_BASELINE_ID:-0}" == 1 ]]; then printf 'sha256:wrong\n'
		else printf 'sha256:%s\n' "$(printf 'a%.0s' {1..64})"; fi
		;;
	*"bun run -"*)
		[[ "$command" == *'bun run - --live' || "$command" == *'bun run - --legacy-trust-baseline' ]]
		[[ "${TEST_BAD_RUNTIME:-0}" != 1 ]]
		if [[ "$state" == candidate && "${TEST_POST_RUNTIME_FAILURE:-0}" == 1 ]]; then exit 1; fi
		;;
	*"--arg name 'CUKUP_API_HOSTNAME'"*) printf '%s' "${TEST_RUNNING_API_HOST:-api.example.test}" | sha256sum | cut -d' ' -f1 ;;
	*"--arg name 'CUKUP_DASHBOARD_HOSTNAME'"*) printf '%s' dashboard.example.test | sha256sum | cut -d' ' -f1 ;;
	*"--arg name 'CUKUP_SIDEVIEW_WEBHOOK'"*) printf '%s\n' "${TEST_PRIOR_WEBHOOK_ENTRY:-}" ;;
	*"--arg name 'CUKUP_WORK_PROJECTS'"*|*"--arg name 'CUKUP_OIDC_CONTRIBUTORS'"*|*"--arg name 'CUKUP_APNS_"*|*"--arg ignore "*)
		environment='["KAMAL_VERSION=fixture","PORT=3000"]'
		if [[ "$state" == candidate ]]; then
			apns="${TEST_RUNNING_APNS-${CUKUP_APNS_PRODUCTION:-}}"
			ids="${TEST_RUNNING_IDS-${CUKUP_OIDC_CONTRIBUTORS:-}}"
			environment="$(jq -c --arg setting "CUKUP_WORK_PROJECTS=${TEST_RUNNING_WORK_PROJECTS-client-portal,docs}" '. + [$setting]' <<< "$environment")"
			webhook="${TEST_RUNNING_WEBHOOK:-}"
			if [[ -n "$webhook" ]]; then environment="$(jq -c --arg webhook "CUKUP_SIDEVIEW_WEBHOOK=$webhook" '. + [$webhook]' <<< "$environment")"; fi
			if [[ "${TEST_POST_ENV_DRIFT:-0}" == 1 ]]; then environment="$(jq -c '. + ["OTHER_SETTING=changed"]' <<< "$environment")"; fi
		else
			setting="${TEST_PRIOR_WORK_PROJECTS_ENTRY:-}"
			ids="${TEST_PRIOR_IDS:-}"
			apns="${TEST_PRIOR_APNS:-}"
			if [[ "$state" == rolled-back ]]; then apns="$(cat "$TEST_RUNNING_STATE.rollback-apns")"; fi
			if [[ "$state" == rolled-back ]]; then ids="$(cat "$TEST_RUNNING_STATE.rollback-ids")"; fi
			if [[ "$state" == rolled-back ]]; then setting="$(cat "$TEST_RUNNING_STATE.rollback-env")"; fi
			if [[ -n "$setting" ]]; then environment="$(jq -c --arg setting "$setting" '. + [$setting]' <<< "$environment")"; fi
			webhook="${TEST_PRIOR_WEBHOOK_ENTRY:-}"
			if [[ -n "$webhook" ]]; then environment="$(jq -c --arg webhook "$webhook" '. + [$webhook]' <<< "$environment")"; fi
		fi
		if [[ -n "$apns" ]]; then environment="$(jq -c --arg key "CUKUP_APNS_PRODUCTION=$apns" '. + [$key]' <<< "$environment")"; fi
		if [[ -n "$ids" ]]; then environment="$(jq -c --arg ids "CUKUP_OIDC_CONTRIBUTORS=$ids" '. + [$ids]' <<< "$environment")"; fi
		jq -nc --argjson env "$environment" '[{Config:{Env:$env},HostConfig:{Binds:[]}}]' |
			bash -o pipefail -c "${command#* | }"
		;;
	*"--arg name 'CUKUP_"*) printf '%s' "${TEST_RUNTIME_SECRET_VALUE:-test}" | sha256sum | cut -d' ' -f1 ;;
	*".Mounts"*) [[ "$command" == *"--arg source '/srv/example-cukup-data'"* ]] ;;
	*"sha256sum"*) printf '%s\n' "$(printf 'c%.0s' {1..64})" ;;
	*"SELECT name FROM sqlite_schema"*) ;;
	*".Config.Cmd"*) printf '%s\n' "${TEST_COMMAND:-[\"--groups\"]}" ;;
	*"SELECT count(*) FROM project_groups"*) printf '%s\n' "${TEST_GROUP_ROWS:-1}" ;;
	*"ATTACH DATABASE"*) printf '4\nok\n0\n0\n0\n0\n' ;;
	*"PRAGMA user_version"*) printf '4\nok\n' ;;
	*"systemctl start cukup-backup.service"*) printf 'test-backup\n' ;;
	*"sudo -n cat"*) printf 'synthetic-backup\n' ;;
	*"docker image inspect"*) TEST_IMAGE_ID_HEX=a TEST_IMAGE_DIGEST_HEX="${TEST_REMOTE_DIGEST_HEX:-a}" docker image inspect ignored ;;
	*"docker container inspect"*) ;;
	*"docker stop"*)
		[[ "$command" == "docker stop 'cukup-service-web-$TEST_CANDIDATE'" ]]
		[[ "${TEST_STOP_FAILURE:-0}" != 1 ]]
		printf stopped > "$TEST_RUNNING_STATE"
		;;
	*) exit 1 ;;
esac
EOF

# The remote Docker host for old release cleanup. Containers are listed newest first.
remote_bin="$root/remote-bin"
mkdir -p "$remote_bin"
cat > "$remote_bin/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
containers="$TEST_REMOTE_STATE/containers"
case "$1" in
	ps)
		if [[ "$*" == *status=exited* ]]; then awk '$3 == "stopped" { print $1, $2 }' "$containers"
		else awk '{ print $2 }' "$containers"; fi
		;;
	rm)
		[[ "${TEST_PRUNE_FAILURE:-0}" != 1 ]]
		grep -q "^$2 .* stopped$" "$containers"
		grep -v "^$2 " "$containers" > "$containers.new"
		mv "$containers.new" "$containers"
		printf 'rm %s\n' "$2" >> "$TEST_REMOTE_STATE/log"
		;;
	image) cat "$TEST_REMOTE_STATE/images" ;;
	rmi)
		! awk '{ print $2 }' "$containers" | grep -qxF "$2"
		printf 'rmi %s\n' "$2" >> "$TEST_REMOTE_STATE/log"
		;;
	*) exit 1 ;;
esac
EOF

reset_remote_host() {
	local repository=ghcr.io/example-owner/cukup state="$root/remote"
	mkdir -p "$state"
	: > "$state/log"
	{
		printf 'c-candidate %s:%s running\n' "$repository" "$candidate"
		printf 'c-prior %s:%s stopped\n' "$repository" "$prior"
		for digit in 2 3 4; do printf 'c-%s %s:%s stopped\n' "$digit" "$repository" "$(printf "$digit%.0s" {1..40})"; done
		printf 'c-trust example-owner/cukup:trust-test stopped\n'
	} > "$state/containers"
	{
		printf '%s:%s\n' "$repository" "$candidate" "$repository" "$prior" "$repository" latest
		for digit in 2 3 4 5; do printf '%s:%s\n' "$repository" "$(printf "$digit%.0s" {1..40})"; done
	} > "$state/images"
}

cat > "$fake_bin/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
args=("$@")
if [[ "${TEST_TRUST_BASELINE:-0}" == 1 ]]; then
	for index in "${!args[@]}"; do
		args[index]="${args[index]//1111111111111111111111111111111111111111/$TEST_PRIOR}"
	done
fi
exec "$TEST_REAL_GIT" "${args[@]}"
EOF

cat > "$fake_bin/bun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *'database-ops.ts verify'* ]]; then
	printf '{"integrity_check":"ok","sqlite_user_version":4,"database_file":"test-backup.sqlite"}\n'
else
	exec "$TEST_REAL_BUN" "$@"
fi
EOF

# Execute the deployment's actual preservation SQL, without requiring a sqlite3
# CLI on the test host. Only single-column query results are needed here.
cat > "$fake_bin/sqlite3" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == -readonly ]]
exec "$TEST_REAL_BUN" -e '
import { Database } from "bun:sqlite";
const db = new Database(process.argv[1], { readonly: true });
try {
  for (const sql of process.argv[2].split(";").map(s => s.trim()).filter(Boolean)) {
    for (const row of db.query(sql).values() ?? []) console.log(row.join("|"));
  }
} finally { db.close(); }
' "$2" "$3"
EOF

cat > "$fake_bin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
output=""
headers=""
url=""
while (( $# )); do
	case "$1" in
		--output) output="$2"; shift 2 ;;
		--dump-header) headers="$2"; shift 2 ;;
		http*) url="$1"; shift ;;
		*) shift ;;
	esac
done
case "$url" in
	*/healthz|*/up)
		printf '{"ok":true}' > "$output"
		printf 200
		;;
	*/auth/github)
		: > "$output"
		printf 'location: https://github.com/login/oauth/authorize?client_id=test\r\nset-cookie: __Host-cukup_oauth=redacted\r\n' > "$headers"
		printf 303
		;;
	*/assets/*)
		printf asset > "$output"
		printf 200
		;;
	*/)
		printf '<a class="button" href="/auth/github">Sign in with GitHub</a>' > "$output"
		printf 200
		;;
	*) exit 1 ;;
esac
EOF

cat > "$fake_bin/sleep" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TEST_SLEEP_LOG"
EOF

chmod +x "$fake_bin"/* "$remote_bin/docker"
reset_remote_host
key="$root/key"
printf key > "$key"
chmod 0600 "$key"

run_operator() {
	local summary="$1"
	local revision="${3:-$candidate}"
	PATH="$fake_bin:$PATH" \
		TEST_SLEEP_LOG="$root/sleep.log" \
		TEST_REAL_GIT="$real_git" \
		TEST_REAL_BUN="$real_bun" \
		TEST_RUNNING_STATE="$root/running-state" \
		TEST_CANDIDATE="$revision" \
		TEST_PRIOR="$prior" \
		TEST_KAMAL_LOG="$root/kamal.log" \
		TEST_SSH_LOG="$root/ssh.log" \
		TEST_REMOTE_BIN="$remote_bin" \
		TEST_REMOTE_STATE="$root/remote" \
		CUKUP_REVISION="$revision" \
		CUKUP_RELEASE_ROOT="$release" \
		GITHUB_REPOSITORY=Example-Owner/Cukup \
		CUKUP_DEPLOY_HOST=example.test \
		CUKUP_SSH_USER=deployer \
		CUKUP_SSH_KEY="$key" \
		CUKUP_API_HOSTNAME="${TEST_CONFIG_API_HOST-api.example.test}" \
		CUKUP_DASHBOARD_HOSTNAME=dashboard.example.test \
		CUKUP_WORK_PROJECTS="${TEST_CONFIG_WORK_PROJECTS-client-portal,docs}" \
		CUKUP_DATA_DIRECTORY="${TEST_DATA_DIRECTORY:-/srv/example-cukup-data}" \
		CUKUP_BACKUP_DIRECTORY=/srv/example-cukup-backups \
		CUKUP_TRUST_BASE_VERSION="${TEST_CONFIG_BASE_VERSION-1111111111111111111111111111111111111111-trust-test}" \
		CUKUP_TRUST_BASE_IMAGE="${TEST_CONFIG_BASE_IMAGE-example-owner/cukup:trust-test}" \
		CUKUP_TRUST_BASE_IMAGE_ID="${TEST_CONFIG_BASE_IMAGE_ID-sha256:$(printf 'a%.0s' {1..64})}" \
		CUKUP_TRUST_BASE_CONTAINER_ID="${TEST_CONFIG_BASE_CONTAINER_ID-$(printf 'e%.0s' {1..64})}" \
		GITHUB_TOKEN=test \
		CUKUP_OIDC_ALLOWED_USER_ID=test \
		CUKUP_OIDC_CONTRIBUTORS="${TEST_CONFIG_IDS:-}" \
		CUKUP_APNS_PRODUCTION="${TEST_CONFIG_APNS:-}" \
		CUKUP_APNS_SANDBOX='' \
		CUKUP_FLEET_HOSTNAMES=test \
		CUKUP_GITHUB_OAUTH_CLIENT_ID=test \
		CUKUP_GITHUB_OAUTH_CLIENT_SECRET=test \
		CUKUP_GITHUB_ALLOWED_USER_ID=test \
		CUKUP_DASHBOARD_SESSION_KEYS=test \
		GITHUB_STEP_SUMMARY="$summary" \
		"$operator" "${2:-preflight}"
}

assert_absent() {
	local pattern="$1"
	local path="$2"
	if grep -Eq "$pattern" "$path"; then
		printf 'unexpected pattern %s in %s\n' "$pattern" "$path" >&2
		exit 1
	fi
}

: > "$root/kamal.log"
: > "$root/ssh.log"
TEST_CONFIG_BASE_VERSION= TEST_CONFIG_BASE_IMAGE= TEST_CONFIG_BASE_IMAGE_ID= TEST_CONFIG_BASE_CONTAINER_ID= \
	run_operator "$root/success-summary"
# shellcheck disable=SC2016 # Markdown backticks are literal.
grep -Fq '`preflight` `success-no-mutation`' "$root/success-summary"
assert_absent '(^| )(deploy|rollback)( |$)' "$root/kamal.log"
assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"

for mode in preflight deploy; do
	: > "$root/kamal.log"
	: > "$root/ssh.log"
	printf candidate > "$root/running-state"
	for control in 'TEST_COMMAND=[]' 'TEST_GROUP_ROWS=0'; do
		if (export "$control"; run_operator "$root/groups-$mode" "$mode") 2> "$root/groups-current-stderr"; then
			printf 'inactive groups passed %s: %s\n' "$mode" "$control" >&2
			exit 1
		fi
		grep -Fq 'phase: current-database' "$root/groups-current-stderr"
	done
	run_operator "$root/grouped-current-$mode" "$mode"
	grep -Fq 'success-no-mutation' "$root/grouped-current-$mode"
	rm -f "$root/running-state"
	TEST_PRIOR_WORK_PROJECTS_ENTRY=CUKUP_WORK_PROJECTS=client-portal,docs \
	TEST_PRIOR_WEBHOOK_ENTRY=CUKUP_SIDEVIEW_WEBHOOK=legacy-fixture \
		run_operator "$root/same-sha-$mode-summary" "$mode" "$prior"
	grep -Fq 'success-no-mutation' "$root/same-sha-$mode-summary"
	assert_absent '(^| )(deploy|redeploy|rollback|app boot|app start|build pull)( |$)' "$root/kamal.log"
	assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"
done

: > "$root/kamal.log"
: > "$root/ssh.log"
if TEST_PUBLISH_CONCLUSION=failure run_operator "$root/failed-publication-summary" deploy 2> "$root/failed-publication-stderr"; then
	printf 'failed publication unexpectedly authorized deployment\n' >&2
	exit 1
fi
grep -Fq 'failed-before-deploy' "$root/failed-publication-summary"
grep -Fq 'deployment failed at phase: source-authorization' "$root/failed-publication-stderr"
test ! -s "$root/kamal.log"
test ! -s "$root/ssh.log"

: > "$root/kamal.log"
: > "$root/ssh.log"
if TEST_LOCKED=1 run_operator "$root/locked-summary" 2> "$root/locked-stderr"; then
	printf 'held deployment lock unexpectedly passed preflight\n' >&2
	exit 1
fi
# shellcheck disable=SC2016 # Markdown backticks are literal.
grep -Fq '`preflight` `failed-before-deploy`' "$root/locked-summary"
# shellcheck disable=SC2016 # Markdown backticks are literal.
grep -Fq 'phase `remote-lock`' "$root/locked-summary"
grep -Fq 'deployment failed at phase: remote-lock' "$root/locked-stderr"
assert_absent '(^| )(deploy|rollback)( |$)' "$root/kamal.log"
assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"

: > "$root/kamal.log"
: > "$root/ssh.log"
if TEST_RUNTIME_SECRET_VALUE=wrong run_operator "$root/mismatch-summary" 2> "$root/mismatch-stderr"; then
	printf 'runtime secret mismatch unexpectedly passed preflight\n' >&2
	exit 1
fi
grep -Fq 'runtime setting does not match protected environment: CUKUP_OIDC_ALLOWED_USER_ID' "$root/mismatch-stderr"
grep -Fq 'deployment failed at phase: runtime-configuration' "$root/mismatch-stderr"
assert_absent '(^| )(deploy|rollback)( |$)' "$root/kamal.log"
assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"

for control in TEST_RUNNING_API_HOST=wrong.example.test TEST_DATA_DIRECTORY=/srv/other TEST_BAD_IMAGE_SOURCE=1 TEST_CONFIG_BASE_VERSION= TEST_CONFIG_API_HOST= TEST_CONFIG_WORK_PROJECTS= TEST_CONFIG_WORK_PROJECTS=invalid_slug \
	TEST_CONFIG_IDS=test:lab TEST_CONFIG_IDS=second:lab,second:studio TEST_CONFIG_IDS=second:$(printf 'a%.0s' {1..65}); do
	: > "$root/kamal.log"
	: > "$root/ssh.log"
	if (export "$control"; run_operator "$root/target-summary" deploy) 2> "$root/target-stderr"; then
		printf 'unsafe deployment configuration unexpectedly passed: %s\n' "$control" >&2
		exit 1
	fi
	assert_absent '(^| )(redeploy|rollback|app start)( |$)' "$root/kamal.log"
	assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"
done

: > "$root/kamal.log"
: > "$root/ssh.log"
TEST_TRUST_BASELINE=1 run_operator "$root/trust-summary"
grep -Fq 'success-no-mutation' "$root/trust-summary"
grep -Fq -- '--legacy-trust-baseline' "$root/ssh.log"
assert_absent '(^| )(deploy|redeploy|rollback|app start)( |$)' "$root/kamal.log"
assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"

for control in TEST_BAD_BASELINE_NAME TEST_BAD_BASELINE_IMAGE TEST_BAD_BASELINE_ID TEST_BAD_BASELINE_CONTAINER_ID TEST_BAD_RUNTIME TEST_BAD_CANDIDATE_RUNTIME; do
	: > "$root/kamal.log"
	: > "$root/ssh.log"
	if (export "$control=1"; TEST_TRUST_BASELINE=1 run_operator "$root/negative-$control") > "$root/negative-log" 2>&1; then
		printf 'unsafe trust baseline or candidate unexpectedly passed: %s\n' "$control" >&2
		exit 1
	fi
	grep -Fq 'failed-before-deploy' "$root/negative-$control"
	if [[ "$control" == TEST_BAD_CANDIDATE_RUNTIME ]]; then
		grep -Fxq 'deployment failed at phase: image-verification' "$root/negative-log"
		assert_absent 'raw transport diagnostic' "$root/negative-log"
	fi
	assert_absent '(^| )(deploy|redeploy|rollback|app start)( |$)' "$root/kamal.log"
	assert_absent 'systemctl start cukup-backup.service' "$root/ssh.log"
done

for failure in TEST_DEPLOY_FAIL TEST_POST_RUNTIME_FAILURE TEST_RUNNING_WORK_PROJECTS TEST_RUNNING_IDS TEST_RUNNING_APNS TEST_POST_ENV_DRIFT; do
	: > "$root/kamal.log"
	: > "$root/ssh.log"
	rm -f "$root/running-state" "$root/running-state.recreated"
	if (export "$failure=1"; TEST_TRUST_BASELINE=1 run_operator "$root/recovery-$failure" deploy) > "$root/recovery-log" 2>&1; then
		printf 'failed deployment unexpectedly returned success\n' >&2
		exit 1
	fi
	grep -Fq 'failed-and-rolled-back' "$root/recovery-$failure"
	if [[ "$failure" == TEST_DEPLOY_FAIL ]]; then
		grep -Fxq 'deployment failed at phase: deploy' "$root/recovery-log"
	fi
	grep -Fq 'rollback verified' "$root/recovery-log"
	assert_absent 'raw transport diagnostic' "$root/recovery-log"
	grep -Fq '1111111111111111111111111111111111111111-trust-test app start' "$root/kamal.log"
	test "$(cat "$root/running-state")" = prior
	assert_absent '(^| )(deploy|rollback|prune|proxy)( |$)' "$root/kamal.log"
done

for prior_entry in '' 'CUKUP_WORK_PROJECTS=previous-client'; do
	: > "$root/kamal.log"
	rm -f "$root/running-state" "$root/running-state.recreated"
	if TEST_PRIOR_APNS='old:fixture==' TEST_CONFIG_APNS='new:fixture==' \
		TEST_PRIOR_IDS=old_id:studio TEST_CONFIG_IDS=second:studio,third:lab TEST_PRIOR_WORK_PROJECTS_ENTRY="$prior_entry" TEST_POST_RUNTIME_FAILURE=1 \
		run_operator "$root/normal-recovery-summary" deploy 2> "$root/normal-recovery-stderr"; then
		printf 'failed deployment unexpectedly returned success\n' >&2
		exit 1
	fi
	grep -Fq 'failed-and-rolled-back' "$root/normal-recovery-summary"
	grep -Fq "rollback verified: restored $prior" "$root/normal-recovery-stderr"
	test "$(cat "$root/running-state.rollback-env")" = "$prior_entry"
	test "$(cat "$root/running-state.rollback-ids")" = old_id:studio
	test "$(cat "$root/running-state.rollback-apns")" = 'old:fixture=='
done

: > "$root/kamal.log"
: > "$root/ssh.log"
rm -f "$root/running-state" "$root/running-state.recreated"
TEST_PRIOR_WEBHOOK_ENTRY=CUKUP_SIDEVIEW_WEBHOOK=legacy-fixture \
	run_operator "$root/legacy-webhook-upgrade-summary" deploy
grep -Fq '`deploy` `success`' "$root/legacy-webhook-upgrade-summary"
test "$(cat "$root/running-state")" = candidate
grep -Fq "$candidate app boot --version $candidate" "$root/kamal.log"

: > "$root/kamal.log"
: > "$root/ssh.log"
rm -f "$root/running-state" "$root/running-state.recreated"
if TEST_RUNNING_WEBHOOK=candidate-fixture run_operator "$root/candidate-webhook-drift-summary" deploy \
	2> "$root/candidate-webhook-drift-stderr"; then
	printf 'candidate with the retired webhook unexpectedly passed verification\n' >&2
	exit 1
fi
grep -Fq 'failed-and-rolled-back' "$root/candidate-webhook-drift-summary"
grep -Fq 'deployment failed at phase: post-deploy' "$root/candidate-webhook-drift-stderr"
grep -Fq 'rollback verified' "$root/candidate-webhook-drift-stderr"
assert_absent 'candidate-fixture' "$root/candidate-webhook-drift-stderr"
test "$(cat "$root/running-state")" = rolled-back

: > "$root/kamal.log"
: > "$root/ssh.log"
rm -f "$root/running-state" "$root/running-state.recreated"
if TEST_PRIOR_WEBHOOK_ENTRY=CUKUP_SIDEVIEW_WEBHOOK=legacy-fixture TEST_POST_RUNTIME_FAILURE=1 \
	run_operator "$root/legacy-webhook-recovery-summary" deploy 2> "$root/legacy-webhook-recovery-stderr"; then
	printf 'failed legacy-webhook upgrade unexpectedly returned success\n' >&2
	exit 1
fi
grep -Fq 'failed-and-rolled-back' "$root/legacy-webhook-recovery-summary"
grep -Fq 'rollback verified' "$root/legacy-webhook-recovery-stderr"
grep -Fq "$prior app start" "$root/kamal.log"
assert_absent 'legacy-fixture' "$root/kamal.log"
test "$(cat "$root/running-state")" = prior

for failure in TEST_STOP_FAILURE TEST_START_FAILURE TEST_RECREATED_RECOVERY; do
	rm -f "$root/running-state" "$root/running-state.recreated"
	if (export "$failure=1"; TEST_TRUST_BASELINE=1 TEST_POST_RUNTIME_FAILURE=1 \
		run_operator "$root/recovery-$failure" deploy) 2> "$root/recovery-stderr"; then
		printf 'failed recovery unexpectedly passed\n' >&2
		exit 1
	fi
	grep -Fq 'failed-rollback-unverified' "$root/recovery-$failure"
	assert_absent 'rollback verified' "$root/recovery-stderr"
done

rm -f "$root/running-state" "$root/running-state.recreated"
: > "$root/kamal.log"
for control in TEST_PULL_FAILURES=3 TEST_REMOTE_DIGEST_HEX=c; do
	: > "$root/kamal.log"
	: > "$root/sleep.log"
	if (export "$control"; TEST_TRUST_BASELINE=1 run_operator "$root/staging-failure" deploy) > "$root/staging-log" 2>&1; then
		printf 'deployment with an unavailable or mismatched staged image unexpectedly passed\n' >&2
		exit 1
	fi
	if [[ "$control" == TEST_PULL_FAILURES=3 ]]; then
		test "$(cat "$root/sleep.log")" = $'2\n4'
	else
		test ! -s "$root/sleep.log"
	fi
	grep -Fq 'failed-before-deploy' "$root/staging-failure"
	grep -Fxq 'deployment failed at phase: remote-image-staging' "$root/staging-log"
	assert_absent 'raw transport diagnostic' "$root/staging-log"
	assert_absent 'app boot|redeploy|rollback|app start' "$root/kamal.log"
	test ! -e "$root/running-state"
done

: > "$root/kamal.log"
: > "$root/sleep.log"
reset_remote_host
TEST_CONFIG_APNS='new:fixture==' TEST_CONFIG_IDS=second:studio,third:lab TEST_TRUST_BASELINE=1 TEST_PULL_FAILURES=1 run_operator "$root/deployed-summary" deploy
test "$(cat "$root/sleep.log")" = 2
grep -Fq '`deploy` `success`' "$root/deployed-summary"
test "$(cat "$root/running-state")" = candidate
test "$(grep -Fc "$candidate build pull" "$root/kamal.log")" = 2
grep -Fq "$candidate app boot --version $candidate" "$root/kamal.log"
assert_absent '(^| )(deploy|redeploy|rollback|prune|proxy)( |$)' "$root/kamal.log"
# Keep the three newest stopped releases and the older trust container; remove release tags nothing uses.
diff -u - "$root/remote/log" <<EOF
rm c-4
rmi ghcr.io/example-owner/cukup:$(printf '4%.0s' {1..40})
rmi ghcr.io/example-owner/cukup:$(printf '5%.0s' {1..40})
EOF

# A cleanup failure after a verified deploy keeps the new release.
rm -f "$root/running-state"
: > "$root/kamal.log"
reset_remote_host
TEST_PRUNE_FAILURE=1 TEST_TRUST_BASELINE=1 run_operator "$root/prune-failure-summary" deploy 2> "$root/prune-failure-stderr"
grep -Fq '`deploy` `success`' "$root/prune-failure-summary"
grep -Fxq 'old release cleanup failed; the deployed release is unaffected' "$root/prune-failure-stderr"
test "$(cat "$root/running-state")" = candidate
assert_absent 'rollback|app start' "$root/kamal.log"

# Keep the remote/application mocks, but run preservation against real SQLite
# files so missing tables, changed values, and SQL preparation errors are tested.
reset_counting_fixture() {
	local kind="$1"
	rm -f "$root/running-state"
	rm -f "$root"/counting-*
	: > "$root/kamal.log"
	: > "$root/ssh.log"
	reset_remote_host
	mkdir -p "$root/sqlite"
	rm -f "$root/sqlite/"*.sqlite
	"$real_bun" -e '
import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
for (const table of ["auth_tokens", "source_owners", "events", "target_overrides"]) {
  db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY); INSERT INTO ${table} VALUES ("preserved")`);
}
db.exec("PRAGMA user_version = 4");
if (["populated", "groups-only", "empty-defaults"].includes(process.argv[2])) {
  db.exec("CREATE TABLE project_groups (singleton INTEGER PRIMARY KEY, revision INTEGER, body TEXT)");
  db.query("INSERT INTO project_groups VALUES (1, 3, ?)").run(JSON.stringify([{ name: "Edited", track: "work", projects: [] }]));
  if (process.argv[2] !== "groups-only") db.exec("CREATE TABLE play_defaults (singleton INTEGER PRIMARY KEY, soft INTEGER, upper INTEGER)");
  if (process.argv[2] === "populated") db.exec("INSERT INTO play_defaults VALUES (1, 95, 130)");
}
if (process.argv[2] !== "legacy") {
  db.exec(`
    CREATE TABLE runner_credentials (token_id TEXT, token_hash TEXT, binding TEXT, machine TEXT, created_at TEXT, revoked_at TEXT);
    CREATE TABLE runner_sources (source_instance TEXT, machine TEXT);
    CREATE TABLE thread_counting_schema (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL);
    INSERT INTO thread_counting_schema VALUES (1, 1);
    CREATE TABLE thread_counting (thread_key TEXT PRIMARY KEY, mode TEXT);
    CREATE TABLE turn_claims (thread_key TEXT PRIMARY KEY, body TEXT, received_ms INTEGER);
    CREATE TABLE session_threads (source_instance TEXT, session_id TEXT, thread_key TEXT, PRIMARY KEY (source_instance, session_id));
  `);
  if (process.argv[2] !== "empty") db.exec(`
    INSERT INTO runner_credentials VALUES ("id", "hash", "binding", "desk", "today", NULL);
    INSERT INTO runner_sources VALUES ("source", "desk");
    INSERT INTO turn_claims VALUES ("thread-a", "claim", 1);
    INSERT INTO thread_counting VALUES ("thread-a", "excluded"), ("thread-b", "no-grace");
    INSERT INTO session_threads VALUES ("source", "session-a", "thread-a"), ("source", "session-b", "thread-b");
  `);
  if (process.argv[2] === "partial") db.exec("DROP TABLE session_threads; DROP TABLE thread_counting_schema");
}
db.close();
' "$root/sqlite/pre.sqlite" "$kind"
	cp "$root/sqlite/pre.sqlite" "$root/sqlite/candidate.sqlite"
	cp "$root/sqlite/pre.sqlite" "$root/sqlite/rollback.sqlite"
	if [[ "$kind" == groups-only ]]; then
		mutate_counting_fixture candidate 'CREATE TABLE play_defaults (singleton INTEGER PRIMARY KEY, soft INTEGER, upper INTEGER)'
	elif [[ "$kind" != populated && "$kind" != empty-defaults ]]; then
		mutate_counting_fixture candidate "CREATE TABLE project_groups (singleton INTEGER PRIMARY KEY, revision INTEGER, body TEXT); INSERT INTO project_groups VALUES (1, 1, '[{\"name\":\"Initial\",\"track\":\"work\",\"projects\":[]}]')"
	fi
}

mutate_counting_fixture() {
	"$real_bun" -e '
import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
try { db.exec(process.argv[2]); } finally { db.close(); }
' "$root/sqlite/$1.sqlite" "$2"
}

for kind in legacy empty populated partial groups-only empty-defaults; do
	reset_counting_fixture "$kind"
	TEST_SQLITE_DIRECTORY="$root/sqlite" run_operator "$root/counting-deploy-summary" deploy
	grep -Fq 'success' "$root/counting-deploy-summary"
	test "$(cat "$root/running-state")" = candidate
	reset_counting_fixture "$kind"
	if TEST_SQLITE_DIRECTORY="$root/sqlite" TEST_POST_RUNTIME_FAILURE=1 \
		run_operator "$root/counting-rollback-summary" deploy 2> "$root/counting-stderr"; then
		printf 'failed deployment unexpectedly passed with counting fixture %s\n' "$kind" >&2
		exit 1
	fi
	grep -Fq 'failed-and-rolled-back' "$root/counting-rollback-summary"
done

reset_counting_fixture legacy
mutate_counting_fixture candidate 'DROP TABLE project_groups'
if TEST_SQLITE_DIRECTORY="$root/sqlite" run_operator "$root/groups-missing" deploy 2> "$root/groups-stderr"; then exit 1; fi
grep -Fq 'failed-and-rolled-back' "$root/groups-missing"
reset_counting_fixture populated
if TEST_COMMAND='[]' TEST_SQLITE_DIRECTORY="$root/sqlite" run_operator "$root/groups-command" deploy 2> "$root/groups-stderr"; then exit 1; fi
grep -Fq 'failed-and-rolled-back' "$root/groups-command"

# New rows are allowed; existing settings, links, and the marker must survive.
reset_counting_fixture populated
mutate_counting_fixture candidate "UPDATE project_groups SET revision = 4, body = json_set(body, '\$[0].name', 'Renamed')"
mutate_counting_fixture candidate 'INSERT INTO thread_counting VALUES ("new-thread", "normal"); INSERT INTO session_threads VALUES ("new-source", "new-session", "new-thread")'
TEST_SQLITE_DIRECTORY="$root/sqlite" run_operator "$root/counting-added-summary" deploy
grep -Fq 'success' "$root/counting-added-summary"

for edit in 'UPDATE project_groups SET revision = 4' \
	"UPDATE project_groups SET revision = 5, body = json_set(body, '\$[0].name', 'Renamed')"; do
	reset_counting_fixture populated
	mutate_counting_fixture candidate "$edit; UPDATE play_defaults SET soft = 120, upper = 150"
	TEST_SQLITE_DIRECTORY="$root/sqlite" run_operator "$root/play-edit-summary" deploy
	grep -Fq 'success' "$root/play-edit-summary"
done

# First-time extension creation does not require those tables in an older backup.
reset_counting_fixture legacy
mutate_counting_fixture candidate 'CREATE TABLE thread_counting_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); INSERT INTO thread_counting_schema VALUES (1, 1); CREATE TABLE thread_counting (thread_key TEXT PRIMARY KEY, mode TEXT); INSERT INTO thread_counting VALUES ("new-thread", "excluded"); CREATE TABLE session_threads (source_instance TEXT, session_id TEXT, thread_key TEXT, PRIMARY KEY (source_instance, session_id)); INSERT INTO session_threads VALUES ("source", "session", "new-thread")'
TEST_SQLITE_DIRECTORY="$root/sqlite" run_operator "$root/counting-first-summary" deploy
grep -Fq 'success' "$root/counting-first-summary"

for mutation in \
	'DELETE FROM runner_credentials' \
	'UPDATE runner_sources SET machine = "other"' \
	'DELETE FROM thread_counting' \
	'DELETE FROM turn_claims' \
	'DROP TABLE play_defaults' \
	'DELETE FROM play_defaults' \
	'UPDATE project_groups SET revision = 4; DELETE FROM play_defaults' \
	"UPDATE project_groups SET revision = 4, body = json_set(body, '\$[0].name', 'Renamed'); UPDATE play_defaults SET soft = 180, upper = 240" \
	'UPDATE project_groups SET revision = 4; UPDATE play_defaults SET soft = 0' \
	'UPDATE project_groups SET revision = 4; UPDATE play_defaults SET upper = 94' \
	'UPDATE project_groups SET revision = 4; UPDATE play_defaults SET upper = 1441' \
	'UPDATE project_groups SET revision = 4; UPDATE play_defaults SET soft = 1.5' \
	'UPDATE play_defaults SET soft = 90' \
	'UPDATE play_defaults SET upper = 150' \
	'DELETE FROM project_groups' \
	'UPDATE project_groups SET revision = 1' \
	"UPDATE project_groups SET body = json_set(body, '\$[0].name', 'Reset')" \
	'UPDATE thread_counting SET mode = "normal"' \
	'DELETE FROM session_threads' \
	'UPDATE session_threads SET thread_key = "changed-thread"' \
	'DELETE FROM thread_counting_schema' \
	'UPDATE thread_counting_schema SET version = 2' \
	'DROP TABLE thread_counting' \
	'DROP TABLE session_threads' \
	'DROP TABLE thread_counting_schema' \
	'ALTER TABLE thread_counting RENAME COLUMN mode TO lost_mode' \
	'DELETE FROM auth_tokens' \
	'DELETE FROM source_owners' \
	'DELETE FROM events' \
	'DELETE FROM target_overrides' \
	'PRAGMA user_version = 5'; do
	for target in candidate rollback; do
		reset_counting_fixture populated
		mutate_counting_fixture "$target" "$mutation"
		failure=0
		if [[ "$target" == rollback ]]; then failure=1; fi
		if TEST_SQLITE_DIRECTORY="$root/sqlite" TEST_POST_RUNTIME_FAILURE="$failure" \
			run_operator "$root/counting-loss-summary" deploy 2> "$root/counting-stderr"; then
			printf 'lost data unexpectedly passed %s verification: %s\n' "$target" "$mutation" >&2
			exit 1
		fi
		if [[ "$target" == candidate ]]; then
			grep -Fq 'deployment failed at phase: post-deploy' "$root/counting-stderr"
			grep -Fq 'failed-and-rolled-back' "$root/counting-loss-summary"
		else
			grep -Fq 'failed-rollback-unverified' "$root/counting-loss-summary"
			assert_absent 'rollback verified' "$root/counting-stderr"
		fi
	done
done

# Even an empty backed-up table must not disappear.
for table in thread_counting session_threads; do
	for target in candidate rollback; do
		reset_counting_fixture empty
		mutate_counting_fixture "$target" "DROP TABLE $table"
		failure=0
		if [[ "$target" == rollback ]]; then failure=1; fi
		if TEST_SQLITE_DIRECTORY="$root/sqlite" TEST_POST_RUNTIME_FAILURE="$failure" \
			run_operator "$root/counting-empty-loss" deploy 2> "$root/counting-stderr"; then
			printf 'missing empty extension table unexpectedly passed %s verification: %s\n' "$target" "$table" >&2
			exit 1
		fi
		if [[ "$target" == candidate ]]; then
			grep -Fq 'failed-and-rolled-back' "$root/counting-empty-loss"
		else
			grep -Fq 'failed-rollback-unverified' "$root/counting-empty-loss"
		fi
	done
done

# The rewritten candidate has no parent. Ordinary authorization cannot use a manual publication.
candidate="$(git -C "$release" commit-tree 'HEAD^{tree}' -m rewritten)"
git -C "$release" checkout -q --detach "$candidate"
unset TEST_TRUST_BASELINE
export TEST_CONFIG_BASE_VERSION= TEST_CONFIG_BASE_IMAGE= TEST_CONFIG_BASE_IMAGE_ID= TEST_CONFIG_BASE_CONTAINER_ID=
export GITHUB_EVENT_NAME=workflow_dispatch
rm -f "$root/running-state"
if TEST_PUBLICATION_EVENT=workflow_dispatch run_operator "$root/manual-without-binding"; then
	printf 'manual publication unexpectedly passed outside the cutover\n' >&2
	exit 1
fi
grep -Fq 'source-authorization' "$root/manual-without-binding"

export CUKUP_HISTORY_CUTOVER
CUKUP_HISTORY_CUTOVER="$(jq -nc --arg candidate "$candidate" --arg prior "$prior" \
	--arg container "$(printf 'b%.0s' {1..64})" --arg image "sha256:$(printf 'a%.0s' {1..64})" \
	'{candidate:$candidate, prior_revision:$prior, container_id:$container, image_id:$image, digest:$image, run_id:"123"}')"
run_operator "$root/cutover-preflight"
grep -Fq 'success-no-mutation' "$root/cutover-preflight"

for control in TEST_BAD_BASELINE_ID=1 TEST_PUBLISHED_SHA=wrong GITHUB_EVENT_NAME=workflow_run; do
	: > "$root/kamal.log"
	if (export "$control"; run_operator "$root/cutover-rejected" deploy) 2> "$root/cutover-stderr"; then
		printf 'cutover accepted an invalid binding: %s\n' "$control" >&2
		exit 1
	fi
	assert_absent 'app boot|app start|build pull' "$root/kamal.log"
done
wrong_digest="$(jq -c --arg digest "sha256:$(printf 'c%.0s' {1..64})" '.digest=$digest' <<< "$CUKUP_HISTORY_CUTOVER")"
if CUKUP_HISTORY_CUTOVER="$wrong_digest" run_operator "$root/cutover-wrong-digest" deploy; then
	printf 'cutover accepted an unapproved digest\n' >&2
	exit 1
fi
grep -Fq 'image-verification' "$root/cutover-wrong-digest"

: > "$root/kamal.log"
if TEST_POST_RUNTIME_FAILURE=1 run_operator "$root/cutover-rollback" deploy; then
	printf 'cutover with a failed runtime check unexpectedly succeeded\n' >&2
	exit 1
fi
grep -Fq 'failed-and-rolled-back' "$root/cutover-rollback"
grep -Fq "$candidate app boot --version $candidate" "$root/kamal.log"
grep -Fq "$prior app start" "$root/kamal.log"
assert_absent 'redeploy| rollback ' "$root/kamal.log"

printf 'deployment preflight regression checks passed\n'
