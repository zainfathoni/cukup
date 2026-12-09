---
status: accepted
---

# Completed-turn grace for all history

The owner chose fifteen minutes of grace after each normal completed turn, with explicit per-thread exceptions for unattended routines. Apply this rule to all historical reports. Grace estimates follow-up attention after processing. Apply grace before overlap union and clip it to the current time and report boundaries.

The owner found the earlier zero-, five-, and ten-minute rules too short. A single grace rule also inflated totals for unattended routines. Use three explicit settings: `normal` counts turns plus fifteen-minute grace; `no-grace` counts turns only; `excluded` counts neither. Do not infer a setting from titles, schedules, or project classification. A setting applies to the whole thread, including manual messages and linked history. A mixed-purpose thread needs a separate routine thread if its manual work must count differently.

This decision supersedes the completed-turn grace and preservation of grace-based totals in ADRs 0002, 0007, and 0008. Keep raw events, timestamps, attribution, targets, overlap union, and the separate 15-minute unmatched-start cap unchanged. No database rewrite is required: reports calculate totals from stored events. Historical totals and limit verdicts change when the service is deployed. Cached summaries and Sideview snapshots change on their next successful refresh; saved exports and prior Git snapshots do not change.

Automatic turns count unless their thread is explicitly excluded. This remains Legacy Working Time, not human attention or the future Agent Runtime metric. The rejection of runtime-derived human collaboration estimates remains in effect. Deployment and plugin publication require separate approval.

The plugin offers an agent tool and a command-palette picker. Both require approval from the signed-in Amp user before a change. The service stores hashed thread keys and links to existing sessions, not raw thread IDs or titles. Old sessions need their original plugin state to upload these links; unlinked sessions keep normal counting. Settings follow a thread across installations after links sync. Offline fallback uses locally cached settings and can be stale after a change on another installation.

Thread metadata uses separately versioned additive tables. The event database remains schema 4 so the previous release can open it during rollback. That release ignores thread exceptions and uses its old counting rule until the new release returns; settings and links remain stored. Backups and deployment preservation checks include the extension tables.
