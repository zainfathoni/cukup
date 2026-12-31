# Self-host Cukup for one owner

Cukup is open source. Zain has verified this procedure only on his own installation. No independent installation has been verified.

Use a separate installation and an empty SQLite volume for each owner. Cukup supports Amp only. There is no public signup. Changing an allowed owner ID on a populated volume does not migrate data or revoke machine tokens. Do not reuse a populated volume for a different owner.

The service uses Asia/Jakarta for dates and Monday as the start of the week. These rules are not configurable. By default, new turns have no project attribution. They appear as Unassigned and count as Play. Use All to see time across all projects.

## 1. Set up the two hosts and owner accounts

Use a Linux `amd64` server with Docker Engine 28 or later, [Caddy](https://caddyserver.com/docs/install), `openssl`, and `jq`. Point two DNS names that you control at the server. The examples use `api.cukup.example.com` for sync and `cukup.example.com` for the dashboard. Replace these names in all commands and settings. Permit inbound TCP 80 and 443 for Caddy. Do not permit public access to port 3000.

Create a [GitHub OAuth App](https://github.com/settings/developers) in your own account. Use `https://cukup.example.com` as its homepage and `https://cukup.example.com/auth/github/callback` as its authorization callback URL. Generate a client secret. Use the `id` number from `https://api.github.com/users/YOUR-GITHUB-LOGIN` for `CUKUP_GITHUB_ALLOWED_USER_ID`, not the login name or the OAuth client ID.

Use your Amp account's `user_id` claim for `CUKUP_OIDC_ALLOWED_USER_ID`. To find it, run this in a fresh orb that belongs to your account, not in a shared thread. The command prints only the ID, not the token:

```sh
amp orb id-token --audience https://cukup.dev | python3 -c 'import base64,json,sys; p=sys.stdin.read().strip().split(".")[1]; print(json.loads(base64.urlsafe_b64decode(p+"="*(-len(p)%4)))["user_id"])'
```

Keep `https://cukup.dev` as the Amp token **audience**. The plugin and service use this same audience for all installations. It does not select an installation or set the plugin's network destination.

### Claim my turns in a shared thread

Use the owner’s private machine and a service that supports claims. Set `CUKUP_SERVICE_URL` and use the [owner token file](../plugin/AUTH.md). Check your workspace policy before you export a thread. Run these commands from the repository. Replace `THREAD` with the thread ID or URL and `studio` with the project slug or contributor alias. Append the saved Amp account email to preview or backfill if the active account is incorrect.

```sh
bun run claim-my-turns preview THREAD studio
bun run claim-my-turns backfill THREAD studio
bun run claim-my-turns undo THREAD
```

Preview shows Jakarta times and the changes to the project, Work, Play and All after overlap. A Work claim that overlaps Play can increase Work while All stays the same. Check the spelling if the command warns that a project is unlisted. Cukup counts unlisted projects as Play.

Backfill and undo ask for confirmation after a fresh preview. Backfill is a snapshot. Run it again for later turns or more elapsed grace. Undo removes all claims for this thread, even if you no longer have Amp access. It keeps collected events and thread settings. Undo before you change the account or project.

Any saved claim change invalidates all open claim previews, even for other threads. If you see a conflict, run preview again. You can claim the same turns again after undo with a fresh preview.

During a service deployment, use preview only. Wait until the deployment finishes before you backfill or undo a claim. If an existing claim changes after the backup, the data check can fail during deployment and again during rollback.

The [local command](../plugin/claim-my-turns.ts) reads the export in memory. It rejects owned threads and ignores relayed messages. If another person joins your turn, the command skips the entire exchange. It reports how many of your direct prompts it skipped. These include image-only prompts, timestamp mismatches, and cancelled, truncated or unfinished turns.

Your follow-ups keep the first prompt’s start time unless you cancel the turn or activity stops for more than 15 minutes. Only a successful result that matches an outstanding tool call in the same exchange can extend this window. A result cannot reopen an expired window. After cancellation or a longer gap, the command skips the unfinished prompts and starts at your next prompt. This can omit time from a long tool call.

Export timestamps estimate turn duration. Normal grace stops at the next prompt or the snapshot time, whichever comes first. No grace and Excluded still apply. The service trusts the owner machine to check authorship. It receives hashed thread and account keys, the selected slug and interval times. It does not receive the export.

If you roll back only the service, the same SQLite database keeps its claim counter. Versions without claim support ignore the claims. If an older version changes a claim, SQLite advances the counter. When you upgrade again, the service rejects previews from before that change.

Before you start the restored service, cancel all pending claim confirmations. Restoring a SQLite backup also restores the claim counter, so an old confirmation can become valid again. Claims added after the backup are lost. Claims undone after the backup return. After restart, run a fresh preview before you repeat any backfill or undo.

### Use more than one Amp account for the same owner

Keep the original ID in `CUKUP_OIDC_ALLOWED_USER_ID`. The owner keeps the full plugin and GitHub dashboard login. Use the contributor plugin for other accounts. It supports orbs and [private runners](#private-runners). You can also get account IDs without an orb: `amp account list --json | jq '.accounts[] | {email, userID}'`. Keep this output private.

Check workspace rules before you start. All turns in orbs the contributor owns share one alias. This includes turns that teammates start in the contributor's multiplayer threads. The plugin skips project lookup and thread links. The events contain timing, event type, opaque IDs, sequence numbers and the alias. Contributors cannot read personal reports or change settings.

The service uses the authenticated alias to select one active Work group. **Assigning an alias gives that contributor access to the group plan and today’s total across all projects in that group.** Unlisted, Play and archived aliases cannot read plans. The same rule applies to runner tokens. Check the assignments before you upgrade the service.

`work_hours_group_plan({weekStart: '2026-12-28'})` calls `GET /v1/group-plan?weekStart=2026-12-28`. Supply a Monday in Asia/Jakarta. The JSON result contains `group`, `timeZone`, `weekStart`, seven `days`, `today` and an ISO `asOf` timestamp. Each day has `date`, `targetMinutes`, `policyType` (`hard`, `soft`, `minimum` or `range`), `dayOff` (explicit zero) and `restDay` (regular rest). A range uses its lower bound. `today.date` and `today.recordedMinutes` always refer to the current Jakarta day. Unknown values are `null`. A failed request gives no estimate.

Each orb API request also sends a temporary [Amp identity token](https://ampcode.com/docs/orbs/handling-secrets#oidc) to the service. It can include the email address, user, workspace, project and thread IDs, visibility and multiplayer status. Cukup verifies the token but does not store the token or its raw claims. Multiplayer participants can access files and settings in the orb.

1. Get each contributor ID with the command above. Set `CUKUP_OIDC_CONTRIBUTORS=user_second:studio,user_third:lab` on the service. Replace the example IDs and aliases. Use commas without spaces. Keep the owner out of this list.
2. Check each alias against existing project slugs. Matching names combine activity in reports. Add each alias to the intended group if necessary. Unlisted aliases count as Play.
3. Build both plugins with `bun run build:plugin`. In each contributor's personal User Plugins repository, install only `dist/contributor.js` as `cukup-contributor.js`. Do not install the owner plugin or use a shared workspace plugin. Check for [project or system plugins](https://ampcode.com/docs/customize/plugins#plugin-locations-and-precedence) with the same name. They override the personal plugin. Set `CUKUP_SERVICE_URL` to the HTTPS API origin and `CUKUP_PROJECT_ALIAS` to the account's alias in its personal orb settings. No machine token or pairing code is necessary.
4. Start a fresh orb and send a message. Open **cukup: Tracking status** in the command palette or ask for `work_hours_sync_status`. Both show the alias, the last confirmed upload in Jakarta time, pending uploads and errors for this orb only. Confirm the alias on the owner's dashboard. A missing or mismatched alias blocks upload. Before changing an alias, finish pending uploads. Each account, origin and alias has a separate local queue.

**Historical gap** means that the plugin may have missed activity. The status shows the reason and the first and last observation times. These times do not measure lost time. A later upload cannot prove that earlier activity was complete. **Thread observation interrupted** means the plugin could not subscribe to thread updates. It tries again on the next session start, agent start or tool result. **Upload issue** indicates a delivery problem.

To dismiss a historical warning, select **Acknowledge tracking gap** in the command and confirm. This does not change totals or restore missing activity. The status tool is read-only.

To stop contributor access, revoke the runner tokens, remove the pair and recreate the container. Removing the pair blocks both access methods. Restoring the pair enables any tokens you did not revoke. Remove the plugin and reload existing threads to stop local recording. Existing activity stays in the dashboard.

### Private runners

Use a personal runner that executes only your threads. Do not enable this on a [shared runner](https://ampcode.com/docs/cli/runners#share-a-runner-with-your-workspace). Other members could read your files and credentials. The [adapter](../plugin/legacy-amp-adapter.ts) also checks whether Amp permits a label read before it observes a runner thread. Amp denies that operation for another member's thread. Cukup discards the labels. If the check fails, Cukup skips observation and can miss activity. Local CLI sessions with the same permissions also count.

The [contributor plugin](../plugin/contributor.ts) needs no orb or OIDC token on a runner. A stolen runner token can submit false activity under its assigned alias. The [service](../service/app.ts) denies access to reports and settings.

1. Configure the account ID and alias on the service as in steps 1 and 2 above. Install only the contributor bundle in that account's personal plugins. Skip the orb settings and orb test. On multi-account machines, first update the full owner plugin and set `CUKUP_OWNER_USER_ID` to the owner's Amp user ID in the owner's runner environment. If the contributor directory exists, local owner tracking stays off without this pin. Avoid system-wide and project copies.
2. On the service host, use a private shell with the running service's environment and database. Set `umask 077`. Run `bun run service:token issue-runner USER_ID desk > /secure-transfer/runner.json` from source, or use `bun /app/token-admin.js` in the container. Replace `desk` with the canonical Fleet hostname. Use one credential per account and machine. The label appears in reports. Do not change credentials during deployment.
3. Transfer the JSON through a secure channel. Never paste it into a thread, repository, orb or environment variable. On the runner, set `id` to the contributor's Amp user ID and install the file as follows. Remove the transfer copies after verification.

```sh
dir="${XDG_CONFIG_HOME:-$HOME/.config}/cukup/contributors"
name=$(printf '%s' "$id" | shasum -a 256 | cut -d' ' -f1)
mkdir -p -m 700 "$dir"
install -m 600 /secure-transfer/runner.json "$dir/$name.json"
```

4. Reload configuration or start a new private thread. Complete a turn. Check **cukup: Tracking status** for the alias, a confirmed upload and no pending events. Verify the machine label and group on the owner's dashboard. The plugin ignores the owner token and orb settings. A file for another account, origin or alias cannot upload. The plugin checks the account locally. The server authenticates possession of the issued credential, not the live Amp login.

Use the [token administrator](../service/token-admin.ts) with `list-runners` to see IDs, labels and aliases. Use `rotate-runner USER_ID desk TOKEN_ID` and install its JSON in place of the old file. The plugin reads it on the next sync. Keep the same label for retries. Use `revoke-runner TOKEN_ID` to stop one credential. An older service rejects these credentials and can display past runner events as orb events until you upgrade again.

## 2. Build and start the service

Run these commands only for a fresh install, from a clean source checkout. Keep the real environment file outside the checkout. Replace the placeholders with your hostnames, IDs, OAuth credentials, and a session key. To generate a session key, run `openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'` in a private terminal. Do not share the result.

To record project attribution for new turns, set `CUKUP_NEW_TURN_EVENT_SCHEMA_VERSION=2` in the service environment file. If you use local Amp executors, also set `CUKUP_FLEET_HOSTNAMES` to a comma-separated list of their exact OS hostnames. The service rejects the executor profile of a local machine that is not on this list. This blocks sync for that machine.

For separate schedules and limits, use [project groups](#project-groups). Otherwise, set `CUKUP_WORK_PROJECTS` in the same file to the exact Amp project slugs that count as Work, separated by commas. For example, use `CUKUP_WORK_PROJECTS=client-portal,documentation`. If unset or blank, no project counts as Work. All other projects and Unassigned count as Play. Recreate the container with the updated environment file to change the list. Reports apply the new list to past and future turns without rewriting stored data.

```sh
umask 077
mkdir -p "$HOME/.config/cukup-server"
install -m 600 .env.example "$HOME/.config/cukup-server/service.env"
${EDITOR:-vi} "$HOME/.config/cukup-server/service.env"

docker build --platform linux/amd64 -f Dockerfile.service -t cukup-service:self-host .
docker volume create cukup-data
docker run -d --name cukup --restart unless-stopped \
  --env-file "$HOME/.config/cukup-server/service.env" \
  --mount source=cukup-data,target=/var/lib/cukup \
  -p 127.0.0.1:3000:3000 cukup-service:self-host
```

Use a new volume name if `cukup-data` already exists. Keep the whole `/var/lib/cukup` directory on that volume, including SQLite sidecar files. Do not use the repository's production deployment script for a new install.

Configure both sites in your host's Caddyfile and reload Caddy. Caddy obtains and renews TLS certificates, preserves the request host, and sets `X-Forwarded-Proto`. Cukup trusts the proxy header, so keep its backend listener on loopback and give only trusted operators access to the server and Docker.

```caddyfile
api.cukup.example.com, cukup.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

From another machine, check that `https://api.cukup.example.com/healthz` returns 200, that the dashboard shows GitHub sign-in over HTTPS, and that port 3000 is not reachable on the server's public address. Sign in with the permitted GitHub account. Check that a different GitHub account cannot sign in. Use separate browser sessions to avoid reusing a valid dashboard cookie.

## 3. Build and configure the Amp plugin

These steps apply only to the owner. On a machine with Bun installed, run `bun install --frozen-lockfile` and `bun run build:plugin` in the checkout. Install `dist/plugin.js` as `cukup.js` in one of the [Amp plugin locations](https://ampcode.com/docs/customize/plugins#plugin-locations-and-precedence). For a local install, use `~/.config/amp/plugins/cukup.js` (or `$XDG_CONFIG_HOME/amp/plugins/cukup.js` when set). For orbs, use your own personal plugin repository, or put the bundle in `.amp/plugins/cukup.js` in a project that the orb checks out. Do not install two copies in the same executor.

Set `CUKUP_SERVICE_URL=https://api.cukup.example.com` in the environment of **each** executor that uses the plugin. Export it before starting local Amp. For orbs add it to your [personal Amp environment variables](https://ampcode.com/docs/orbs/handling-secrets) and start a fresh orb. Use the API origin over HTTPS, without a path. An unset or blank value disables all Cukup delivery, not local turn tracking. New turns recorded in this state stay Unassigned and count as Play after sync. If you already use Cukup, set the destination before you replace the plugin.

For each local machine, issue a separate bearer token on the server. Redirect the output to a new protected file. Do not print the token or pass it on a command line.

```sh
umask 077
docker exec cukup bun /app/token-admin.js issue > machine-token.json
```

Use a secure transfer method to copy the JSON to that machine. Keep the nonsecret `token_id` for revocation. On the local machine, use `jq` to extract the `token` field alone:

```sh
umask 077
install -d -m 700 "$HOME/.config/cukup"
jq -er .token machine-token.json > "$HOME/.config/cukup/token"
chmod 600 "$HOME/.config/cukup/token"
```

Remove the JSON transfer copies after you confirm sync. For a different file location, set `CUKUP_TOKEN_FILE` to an absolute path. Never copy a machine token to an orb. The plugin mints an Amp workload identity token in the orb instead.

Restart local Amp or start a fresh orb after setup. Complete a turn in each executor, then run the Cukup **Status** command. Check for authoritative status and no pending or rejected events. Check the dashboard for the corresponding activity. A missing or bad bearer and an Amp token from a different account must not authorize API requests. To test the latter, send a token from a second account to the test API without enabling event sync for that account.

To change days off from a thread, ask Amp to set or clear the work target for the applicable Asia/Jakarta dates. Review all dates in the **Update Cukup days off?** dialog and select **Apply changes** once. Use an Amp client that identifies the person who approved the dialog. The plugin stops at the first unconfirmed update, so some earlier dates can already have changed. Recorded work time does not change.

## 4. Verify restart and recovery

Restart with `docker restart cukup`. Check that existing totals remain and that a new turn syncs. For an online backup, use the SQLite backup command, not a copy of the running database:

```sh
umask 077
backup_dir=$(mktemp -d)
docker exec cukup bun /app/database-ops.js backup /var/lib/cukup/backups > "$backup_dir/result.json"
snapshot=$(jq -er .database_file "$backup_dir/result.json")
docker cp "cukup:/var/lib/cukup/backups/$snapshot" "$backup_dir/$snapshot"
docker cp "cukup:/var/lib/cukup/backups/${snapshot%.sqlite}.json" "$backup_dir/${snapshot%.sqlite}.json"
```

Keep the `.sqlite` file and its matching `.json` together in protected storage off the server. The copies in the service volume alone do not protect against volume loss. If you ran `docker cp` with `sudo`, make the protected copies readable by the operator who runs the restore. Restore only data for this same owner. Use a volume name that does not exist yet, for example `cukup-recovery`. Run the following commands in Bash:

```bash
set -o pipefail
docker volume create cukup-recovery
tar -C "$backup_dir" -cf - "$snapshot" "${snapshot%.sqlite}.json" |
  docker run --rm -i --network none --entrypoint sh \
    --mount source=cukup-recovery,target=/var/lib/cukup \
    cukup-service:self-host -ec '
      mkdir -m 700 /tmp/cukup-import
      tar -xf - -C /tmp/cukup-import
      bun /app/database-ops.js restore "/tmp/cukup-import/$1" /var/lib/cukup/cukup.sqlite
      bun /app/database-ops.js integrity /var/lib/cukup/cukup.sqlite
    ' sh "$snapshot"
```

Restore checks the backup metadata and checksum before it writes the new database. Do not use `--replace` for this test. Start an isolated container like in step 2 with `cukup-recovery`, the **same** private environment file, a different container name, and `-p 127.0.0.1:3001:3000` instead of port 3000. Check the restored API locally on the server by sending `Host: api.cukup.example.com` and `X-Forwarded-Proto: https` to that loopback port. Verify that the saved activity and existing machine token still work. For a complete recovery drill on a disposable install, switch Caddy to the restored container, verify dashboard totals, and sync a new turn. Do not point production traffic at a recovery drill. Keep the original volume until you confirm recovery.

## Project groups

To enable groups, put `groups.json` next to the SQLite database (`/var/lib/cukup/groups.json` in the container) and restart the service once. The service checks the file and saves the groups in SQLite. If the file has an error, startup stops. After the import, the service ignores the file and `CUKUP_WORK_PROJECTS`.

Select **Edit groups** on Overview, History or Schedule. Select an existing group or **New group**. In Amp, ask Cukup to change the group with `work_hours_groups`. Check the old and new settings before you approve. Both editors use the same database. If someone saves a change while you edit, reload the settings and apply your change again.

To read all upcoming exceptions, ask Amp, “Show upcoming days off for Lantern Garden.” To change them, give Amp the group name and dates together. For example, “For Lantern Garden, take December 30, 2027 through January 3, 2028 off. Set January 4 to a half day, set January 5 to 90 minutes and clear January 6.”

Each range includes the first and last dates. Use up to 366 distinct dates in Asia/Jakarta. The days-off tool (`work_hours_update_days_off`) changes only the selected dates in one group. You can include yesterday or other past dates. Amp warns you that these changes can affect historical comparisons. Check the old and new targets before you approve the batch. Recorded activity stays the same.

A half day uses the regular target. Specify whole minutes if the regular target has an odd number of minutes or two different bounds. Cukup skips regular rest days unless an exception already sets a positive target. For that exception, specify minutes or request a full day off. A half day is ambiguous because the regular target is zero. Clear an exception to restore the regular schedule. If any date is ambiguous, overlaps another selection or has no schedule, Cukup saves none of the changes.

Select **Play defaults** or ask Amp to change the daily Play limits. The soft limit starts at 180 minutes and the upper limit at 240 minutes. Use 1 to 1440 whole minutes for each. Set both to the same value for no tolerance. Overview uses these limits every day, including weekends, and adds them to Work for All. If an active Play group has a limit, Overview uses the Play group limits instead. Cukup keeps counting in all cases.

This example uses fictional projects. The first group takes Wednesday off on one date. The second works on Saturdays and one Sunday.

```json
[
  {
    "name": "Lantern Garden", "track": "work", "projects": ["lantern-garden"],
    "limit": "hard", "minutes": [210, 300, 300, 300, 300, 0, 0],
    "dates": { "2026-09-02": 0 }
  },
  {
    "name": "Paper Kite", "track": "work", "projects": ["paper-kite"],
    "limit": "soft", "minutes": [90, 0, 0, 0, 0, 120, 0],
    "dates": { "2026-09-06": 60 }
  }
]
```

Give each group a unique name and a `work` or `play` track. Use each exact project slug once. Unlisted projects and Unassigned stay in Play. Group assignments apply to all dates. They do not change stored events or thread counting.

For a dated commitment, enter the first day and the inclusive last day in Jakarta time. Leave the last day blank for an ongoing commitment. Cukup archives a group after its final period ends. Its past schedules remain in History. For an undated group, `archived: true` keeps the group in **History → All** only.

Use **New period** for a new schedule. To correct an existing schedule or its exceptions in the dashboard, select that period and confirm the correction before saving. General Amp group edits (`work_hours_groups`) can add a period or close an open one. They must preserve past schedules and existing exceptions. Only Work supports minimum targets and target ranges. Play is optional.

Enter one limit in whole minutes (0 to 1440) for each day, Monday through Sunday. Zero means a day off. An entry in `dates` replaces that day's limit in Jakarta time. Omit `limit`, `minutes`, and `dates` together for a group without a limit.

Overview and Amp status compare each group's time with its daily limit and the sum of this week's limits. A hard limit gives a firm warning. A soft limit gives a reminder. Neither stops the count. Schedule shows the current week and a three-month calendar for groups in the selected track. Tracks have no targets. Use group exceptions for days off. The service rejects changes to the old shared schedule.
