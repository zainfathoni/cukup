---
status: accepted
---

# Completed-turn grace for all history

The owner chose ten minutes of grace after every completed turn on 2026-12-09, including automatic turns and all historical reports. A short grace estimates follow-up attention after processing. It accepts some overcounting for unattended turns in exchange for a consistent rule. Apply grace before overlap union and clip it to the current time and report boundaries.

This replaces the five-minute rule approved earlier that day, which the owner found too short. The earlier no-grace rule removed the original 15-minute grace because automatic activity inflated totals, but it also left out follow-up time the owner wanted to estimate. The ten-minute rule replaces those settings without a cron-only exception or future-only cutoff.

This decision supersedes the completed-turn grace and preservation of grace-based totals in ADRs 0002, 0007, and 0008. Keep raw events, timestamps, attribution, targets, overlap union, and the separate 15-minute unmatched-start cap unchanged. No database rewrite is required: reports calculate totals from stored events. Historical totals and limit verdicts change when the service is deployed. Cached summaries and Sideview snapshots change on their next successful refresh; saved exports and prior Git snapshots do not change.

Automatic turns still count their duration. This remains Legacy Working Time, not human attention or the future Agent Runtime metric. The rejection of runtime-derived human collaboration estimates remains in effect. Deployment and plugin publication require separate approval.
