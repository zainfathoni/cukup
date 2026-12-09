---
status: accepted
---

# Remove completed-turn grace from all history

The owner approved removal of the 15-minute completed-turn grace on 2026-12-09. Automatic turns can create activity without human input, and the added time makes that activity larger. Apply the same start-to-end rule to all completed turns, including history, rather than add a cron-only exception or a future-only cutoff.

This decision supersedes the completed-turn grace and preservation of grace-based totals in ADRs 0002, 0007, and 0008. Keep raw events, timestamps, attribution, targets, overlap union, and the separate 15-minute unmatched-start cap unchanged. No database rewrite is required: reports calculate totals from stored events. Historical totals and limit verdicts can decrease when the changed service is deployed. Cached summaries and Sideview snapshots change on their next successful refresh; saved exports and prior Git snapshots do not change.

Automatic turns still count their duration. This remains Legacy Working Time, not human attention or the future Agent Runtime metric. The rejection of runtime-derived human collaboration estimates remains in effect. Deployment and plugin publication require separate approval.
