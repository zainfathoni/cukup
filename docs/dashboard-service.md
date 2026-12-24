# Dashboard operations

The single-owner dashboard is deployed at `cukup.dev`. Ingestion stays at `api.cukup.dev`. This document does not authorize configuration or production changes.

## What does Live now show?

The overview and the read-only phone report use the same [project status](../service/dashboard/report.ts). Live now helps you see if a project needs attention before you reach its daily minimum. A thread can run even if you exclude its time from the quota.

**Unconfirmed** means Cukup has no recent update and received no stop. The [service](../service/dashboard/report-builder.ts) can infer **Not running** after a [timeout](../service/types.ts). A restart clears heartbeat history, so old turns can temporarily return to **Unconfirmed**. The time shown is the last observation, not the restart time.

Check Amp before you act on a minimum warning. A disconnected machine or a thread waiting for approval can stop sending updates. Fresh activity without a project temporarily pauses minimum warnings across tracks. Contributors cannot read reports or send thread identities.

Deploy the service before releasing the [plugins](../plugin/live.ts). Older plugins send starts and stops only. Long turns can show **Not running** and trigger a minimum warning while work continues. Update the plugins to receive heartbeats. A service rollback disables live updates after the next [capability check](../plugin/sync.ts). Working Time does not depend on these updates.

## How does the public demo stay separate?

The public demo runs at [demo.cukup.dev](https://demo.cukup.dev/). It is a static site: Cloudflare serves files, and no server code runs. The Cloudflare Worker `cukup-demo` holds only static assets. The demo does not change the private dashboard or API routing.

The demo uses the real dashboard renderer, report builder, and controls with invented data. It starts on Work with 30 days selected. Its frozen date is August 31, 2026, at 23:00 Asia/Jakarta. The notice links to Atlas, which had an eight-hour weekday target through August 16, with half-days and days off. Stripes show when both Atlas projects were active. Each minute counts once. Studio's six-hour weekday limit starts on August 17 and does not affect Atlas.

The browser builds each report. The build writes one page for each path in [How are the app pages split?](#how-are-the-app-pages-split), with 30 days of Work. If the URL has a query, [demo-client.ts](../service/dashboard/demo-client.ts) builds the requested report from the same data. It sends no requests for reports. A link with an invalid query shows an error instead of default data. The demo has no database, account credentials, OAuth routes, report endpoint, or ingestion routes. Do not connect it to the private service.

Static files keep crawler traffic free. Cloudflare does not charge for or limit [requests to static assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/). Do not add a Worker script or turn on Workers Cache: both make requests count toward the plan limits. In December 2026, GPTBot requested about 143,000 filter combinations a day, which is more than the 100,000 daily requests of the free Workers plan.

Every response has `X-Robots-Tag: noindex, nofollow`. `robots.txt` blocks GPTBot from the whole site and other crawlers from `/app`. The AI crawler block for `cukup.dev` in Cloudflare returns `403` to GPTBot. That block is a Cloudflare setting, not part of this repository.

Run `bun run build:demo` to generate `dist/demo/`. It contains the public files and `wrangler.json`. To test the build in the local Cloudflare runtime, run `npx wrangler dev --config dist/demo/wrangler.json`. Then run `scripts/smoke-demo.sh http://localhost:8787`.

A push to `main` that changes `service/`, `package.json`, the lockfile, `tsconfig.json`, the smoke test, or the workflow runs the [demo workflow](../.github/workflows/deploy-demo.yml). To deploy again without a change, run the workflow manually from `main`. The workflow runs the checks, tests the build locally, deploys it with a pinned Wrangler version, and tests the live demo.

The workflow needs two secrets in the GitHub environment named `demo`. Restrict that environment to the `main` branch.

- `CLOUDFLARE_API_TOKEN`: a token from the **Edit Cloudflare Workers** template, limited to the account and the `cukup.dev` zone.
- `CLOUDFLARE_ACCOUNT_ID`: the ID of that account.

Do not give the demo environment production service secrets, and do not use the private-service deployment workflow for the demo.

`demo.cukup.dev` is a custom domain of the Worker, and Cloudflare manages its DNS record. If you create a `demo` record yourself, the deploy fails with error `100117`, because Wrangler does not replace it. Delete that record, then run the workflow again. The demo is offline until that run finishes.

For a local preview with the same data and editable sample groups, run `bun run service/dashboard/preview.ts`. The local preview renders reports on a local server. It also serves the signed-out page and explainer assets; the public demo does not.

## How are the app pages split?

With [project groups](self-hosting.md#project-groups), the owner can open **Edit groups** at `/app/groups`. Overview shows current policies. History includes archived commitments for the selected dates. Schedule shows the current week and a calendar for this month in Jakarta and the next two months. Select a date to compare group targets or select a group to see only its schedule. The public demo has no editor.

On narrow screens, select a month to see upcoming exceptions above the calendar. Consecutive dates with the same group targets and exceptions share one entry. Select a range to see its first date. From today onward, **All off** means that every group with a schedule on that date has a day off or a regular rest day. A dash indicates that at least one visible group has no schedule on that date. The calendar omits groups whose schedules have ended.

History links use a group number instead of its name. Select one group to compare its recorded time with its dated commitments. Each shared minute counts once. The chart for all groups splits shared minutes equally for display only. If the total includes work outside its schedule or combines separate minimum targets, Cukup shows the recorded time without a combined verdict.

Without groups, the private app and public demo use the same four pages:

| Page | Path | Content |
| --- | --- | --- |
| Overview | `/app` | Today, the current week, and the next day off |
| History | `/app/history` | Goal calendar by default, Goal comparison, and Weekly progress for Work; activity trends for All and Play |
| Activity | `/app/activity` | Selected day, Project and Executor filters, timeline, and sync details |
| Schedule | `/app/schedule` | Read-only three-month Work calendar |

Page links retain the track, date range, selected date, filter references, and history view. Reload and browser Back restore that context. Links use opaque references instead of project and executor labels. After the primary dashboard session key changes, open Activity again and select the filters to replace old links. The server rejects unknown references instead of showing unfiltered activity.

A day in History links to Activity. History goal rates always use the full Work track, regardless of Activity filters. Rates exclude today, the current week, days with no goal, and boundary weeks that are not fully inside the range.

Signed-out visitors still see the public introduction at `/`. Signed-in visitors and successful sign-ins go to `/app`. All four private pages require the owner session. The public demo redirects `/` to `/app` without authentication.

## How do I connect a phone?

Sign in with GitHub on the dashboard. Open **Phone access** and select **Get connection code**. Paste the code into the phone app within five minutes. A new code cancels the previous code. Only one phone can connect at a time.

Use the HTTPS dashboard host for both requests. The phone needs no browser cookie, executor credential, or Mac relay.

1. Send `POST /mobile/connect` with `Authorization: Bearer <code>` and no body. Save the returned `token` in the device Keychain. The service accepts the code once.
2. Send `POST /mobile/report` with `Authorization: Bearer <token>` and `Content-Type: application/json`. For Work, start with `{"track":"work","projects":[],"executors":[],"range":{"preset":30}}`. Use the same [selection and report types](../service/dashboard/report.ts) as the website. The report adds `read_only: true`. Use the server's All total and `as_of` time. Do not show zero for an unavailable panel.
3. On a report `401`, remove the token and private data. Ask the owner to connect again.

If the connection request times out, returns `401`, or the app cannot save the token, check **Phone access**. If the dashboard shows a connected phone, select **Disconnect phone**. Then get a new code. The service cannot return a token twice.

Browser sign-out does not disconnect the phone. To stop access, open **Phone access** and select **Disconnect phone** or **Cancel access**. This stops subsequent reads. It cannot erase reports already on the phone. Clear local data on app sign-out.

The [service store](../service/store.ts) keeps one owner-bound credential hash in a separate SQLite table. Service restarts preserve access. A database restore can restore an old grant. Check phone access after a restore and disconnect any previous phone before resuming service.

### How do I enable Live Activity updates?

TestFlight uses production APNs. In [Apple Developer Keys](https://developer.apple.com/account/resources/authkeys/list), select team `4DWX3LN39N`. Use a production Apple Push Notifications service (APNs) key for `dev.cukup.time`. Prefer a topic-specific key. An App Store Connect upload key cannot send pushes.

Save the `.p8` file securely. From its directory on your Mac, run this command with the original filename. It sends `KEYID:base64-of-p8` directly to the GitHub `production` environment secret. Do not paste the key or its encoded value into a message.

```sh
key=AuthKey_ABCDEFGHIJ.p8  # Replace with the downloaded APNs filename.
id=${key#AuthKey_}
test -s "$key" && { printf '%s:' "${id%.p8}"; openssl base64 -A -in "$key"; } |
  gh secret set CUKUP_APNS_PRODUCTION --repo zainfathoni/cukup --env production
```

For Debug, use a sandbox key and `CUKUP_APNS_SANDBOX`. The service reads each secret at deployment. Without the corresponding key, registration returns `503`. Phone reports still work. Keep both secrets out of recovery drills. Backups can contain active push tokens.

Use `POST /mobile/live-activity` with the same headers as `/mobile/report`. Both actions return `200` on success. Neither changes time records.

- Register with `{"action":"register","activity_id":"A","token":"abcd","track":"work","environment":"production"}`. Send the complete lowercase hex token. Use `work`, `play`, or `all`. Send new tokens in order with the same ID. Rotation does not extend the eight-hour limit.
- End locally and send `{"action":"end","activity_id":"A"}`. Use a new ID for the next activity. Disconnecting the phone removes its registrations.

The service sends `running`, `waiting`, `unconfirmed`, and `updated` (Unix seconds) in `content-state`. It uses the same project states as Live now. After 150 seconds without a signal, the project becomes unconfirmed. After 15 minutes of silence, it stops. When all projects stop, the service sends an `end` event with zero counts.

Optional `progress` contains up to two entries like `{"minutes":75,"target":480,"kind":"goal","shared":false}`. Only running projects and projects that await approval qualify. Each needs recorded time today and a positive daily target. Work minimums come first, then projects with more minutes. The target is the group minimum (`goal`), hard or soft limit (`limit`), or upper end of a `range`. `shared` means several projects use the same target. Pushes contain no names, IDs, or track.

## How do I test the Swift report decoder?

Run `bun run service/dashboard/mobile-fixtures.ts` from the repository root. Copy the JSON files from `dist/mobile-fixtures/` into the Swift test resources. Each file contains one complete synthetic report. The [generator](../service/dashboard/mobile-fixtures.ts) uses the dashboard report builder without a network connection or a private database.

| Sample | Expected result |
| --- | --- |
| `goals` | Work 570 minutes, Play 45, All 570. The next rest day is August 15. |
| `limits` | Work 420 minutes against a 360-minute limit. September 3 is a short day. September 4 is off. |
| `overlap` | Work meets its 10-minute goal. Play exceeds its 5-minute limit by 2 minutes. All is 10 minutes. |
| `day-off` | Today is off. Do not show a goal ring. |
| `sunday` | The Work group has a target range. The next day off is Monday, September 7, outside the weekly schedule. |
| `unscheduled` | The schedule has no known day off in the search period. |
| `unavailable` | The schedule and summary failed to load. Do not show zero. |

Use `next_work_day_off` on every track. The search starts today in Jakarta and ends on the last day of the second month after this one. At least one Work schedule must apply. All applicable Work schedules must be off. An explicit date exception gives `kind: day_off`. A regular rest day gives `kind: rest_day`. Without groups, the service uses the default Work schedule and date overrides.

A ready panel with `data: null` means no known day off in that period. Treat a missing panel on older servers or an unavailable panel as unknown. Keep the returned date in the service timezone.

## What external setup is required?

Create a dedicated GitHub OAuth application. Register this exact callback:

```text
https://${CUKUP_DASHBOARD_HOSTNAME}/auth/github/callback
```

Provision these values through protected runtime configuration:

- `CUKUP_GITHUB_OAUTH_CLIENT_ID`;
- `CUKUP_GITHUB_OAUTH_CLIENT_SECRET`;
- `CUKUP_GITHUB_ALLOWED_USER_ID`: the owner's immutable numeric ID, not a login name;
- `CUKUP_DASHBOARD_SESSION_KEYS`: comma-separated base64url 32-byte keys, newest first.

Keep the container port private to Kamal Proxy. Direct access would let a client forge trusted proxy headers.

Kamal Proxy 2.10.1 cannot set a health-check Host header. This limitation requires the host-independent `/up` route; public API liveness uses `/healthz`.

## How must session keys rotate?

Generate a key directly into the protected secret store. Do not capture its value in history, logs, or review artifacts.

1. Prepend the new key to the key ring.
2. Restart the service after approval.
3. Keep the prior key for at least seven days.
4. Remove it only after every session that used it has expired.

## Which browser cases need release checks?

For each dashboard release:

1. Verify exact host routing and credential separation.
2. Verify public TLS, `/up`, and API-host `/healthz`.
3. Test OAuth start, callback, report, and logout in a real browser.
4. Test guarded `Origin: null` logout.
5. Check URLs, logs, and assets for sensitive data.
6. Verify keyboard use, narrow layouts, reduced motion, and contrast.
7. Confirm that dashboard failures do not affect ingestion.
8. Verify database integrity, backup recovery, mixed-version ingestion, and the v4 rollback floor.

The `Origin: null` case matters because the `no-referrer` policy affects same-origin form navigation. Do not remove its fetch-site guard to fix logout.

## What does a signed-out visitor see?

A visitor without a session sees a static public page. It explains why Cukup exists, what turn-based Working Time can and cannot show, and the current release status. It keeps owner sign-in, but it does not change access: only the configured owner account can sign in. The page uses no script and no report data. Its illustration is synthetic.

The page can also embed the [motion explainer](../media/motion-explainer/README.md). The service loads its video, poster, captions, and transcript at start-up and serves each from one fixed public route: `/assets/explainer/*` and `/explainer/transcript`. The video supports byte ranges for seeking. Only the signed-out page's CSP adds `media-src 'self'`. If a file is missing or malformed, the service logs `explainer_unavailable` and shows the page without a player.

The page's initial HTML has a canonical link and Open Graph and Twitter/X card metadata, so link previews work without script. Every URL is absolute and uses the configured dashboard hostname, not a request header. The metadata is the same for every visitor. The signed-in dashboard has none. The [link-preview image](../media/og-image/README.md) is served at `/assets/og-image.png`. It is the one route that sends `Cross-Origin-Resource-Policy: cross-origin`, because other sites show it in their previews. The service accepts the file only as a 1200 × 630 PNG. Otherwise it logs `social_image_unavailable` and the page names no image.

The service image ships the four explainer files and the link-preview image only. The service never synthesizes or renders media. A change to any of them triggers a new service image through the publication path filter.

The deployment smoke check looks for the `/auth/github` link, not a page title. Old and new images both pass it, so a rollback does not fail the check. Preview the page at `/signed-out` with `bun run service/dashboard/preview.ts`.

## How do week changes affect filters?

Selecting a day in another ISO week clears both filter dimensions; selecting another day within the same week preserves them. Implicit Jakarta Sunday–Monday rollover also clears filters and reloads the report. Old-week options remain disabled during the transition, and superseded responses are not rendered.

## Where are implementation details defined?

Read [routing and configuration](../service/dashboard/backend.ts), [OAuth and sessions](../service/dashboard/auth.ts), and [report contracts](../service/dashboard/report.ts). Read [ADR 0004](adr/0004-personal-dashboard-and-explicit-attribution.md) for rationale, and [service operations](service-operations.md) for recovery.
