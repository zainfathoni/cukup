# Fifteen-minute grace and thread settings

The owner asked to update the homepage video to explain fifteen-minute grace and thread settings. Preserve the accepted story about human attention, enough, and Work/Play/All. The viewer should understand how to keep normal collaboration counted while removing unattended routines from the estimate.

## Inputs and production route

Use the existing producer thread, T-01a2585e-3c57-70fb-9643-6659db2cffd7, with its Claude Code Opus 5.5 route. Reuse the editable project, deterministic browser renderer, paper-and-ink design, fonts, local Kokoro voice, and cached clips. The accepted voice uses af_heart at speed 0.94 with the Indonesian pronunciation of Cukup. This is a revision of the accepted video, not a new visual direction.

The calculation and control source is commit 92a78e3d176e473250ce19b9177a77bf8a26577c in zainfathoni/cukup, published on origin/thread-counting-controls. Do not use the producer's older local main as the source of truth. Read service/aggregation.ts, service/store.ts, plugin/index.ts, README.md, and docs/adr/0009-remove-completed-turn-grace.md at that commit. The coordinator owns release, service deployment, plugin publication, and the rest of the app.

## Product facts

- Normal counts a turn plus fifteen minutes after a completed turn. Overlapping intervals count once. Time is clipped to now and report boundaries. The separate fifteen-minute missing-end cap remains.
- No grace counts turns only. Excluded counts neither turns nor grace. These are explicit whole-thread settings, not automatic detection of scheduled turns. Manual turns in the same thread receive the same setting.
- Ask the agent to exclude a thread, remove its grace, or restore normal counting. Alternatively, open the Amp command palette and choose cukup: Thread counting. Both controls require the signed-in user's approval. Do not invent a dashboard toggle.
- Settings apply to linked historical sessions and future sessions across installations. Original turn records and Work/Play classification stay unchanged. Old installations must sync their available thread links. Unlinked sessions remain normal until then.
- Work is configured Work projects, with an eight-hour weekday goal. Play is all other projects plus Unassigned, optional, with a three-hour daily soft limit and four-hour upper limit. Play cannot fill a Work shortfall. All is their union; its weekday limits are eleven and twelve hours. Date overrides change the Work goal and All limits, not Play limits.
- The estimate is not measured attention. Use synthetic project names and activity only. The new controls are implemented, but do not imply Cukup identifies human-origin interactions.

## Output and review

Keep the accepted 1920 × 1080, 30 fps H.264/AAC format, with audible English narration, captions, transcript, and editable source. Aim for about three minutes; allow up to three and a half minutes if the new rules need the reading time. Recompute every displayed time through the service code. The unchanged morning example now totals eighty-two minutes. A short synthetic routine example should show the effect of each thread setting without implying that it subtracts overlapping normal work.

Inspect the contact sheet, dense rule scenes, new transitions, and end card before the final render. The producer performs the technical preview gate. The coordinator independently checks the transferred final file and shows it inline to the owner. The new video remains a candidate until the owner accepts it. Do not publish it as accepted.

Own media/motion-explainer and the media URL constants in service/dashboard/explainer.ts. Keep caches and models out of Git. Save the current evidence, exact commands, size, SHA-256, caption timing, narration checks, and retained-file manifest. The coordinator will remove the obsolete homepage notice after the candidate is accepted. Send the result and transfer allowlist to T-01a25850-eec3-73a9-874b-f0411b5db6a5. Produce it yourself without another thread.
