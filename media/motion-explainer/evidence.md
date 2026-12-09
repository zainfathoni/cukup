# Evidence: Cukup motion explainer

The owner accepted this export for the public homepage.

## Export

| Property | Value |
| --- | --- |
| File | [`cukup-explainer.mp4`](cukup-explainer.mp4) |
| Size and SHA-256 | 10,486,281 bytes · `ddeb57fcf37554cb1f0877d484bafcdb4e37c2fe2bd8a7231b7c6de2a36d50ca` |
| Codec | H.264 High, yuv420p, `+faststart` (`moov` before `mdat`) |
| Dimensions | 1920 × 1080 |
| Frame rate | 30 fps, 5229 frames |
| Duration | 174.3 s |
| Audio | AAC LC, 48 kHz, mono, 128 kb/s target, 174.3 s. Narration only. |
| Poster | [`poster.png`](poster.png), 1920 × 1080, the last frame. Byte-identical to the accepted poster, because the end card did not change. |

The video explains Working Time with 15 minutes of grace after each completed turn in a Normal thread. A new scene, “Thread settings for routines”, follows the full-day total. It shows the Normal, No grace, and Excluded settings on a synthetic routine thread, how a person changes a setting, and what a setting covers. Then the accepted Work, Play, and All story continues with new numbers. Scenes 1–6 did not change. They decode almost identically to the accepted export at 6283411: over the first 62.3 s (1869 frames), the minimum PSNR is 82.7 dB.

The duration is 174.3 s, 35.1 s longer than the accepted 139.2 s. The brief aims at about three minutes and allows up to three and a half. The page label changes to “2 min 54 s”. Each caption line needs 0.3 s per word, plus 1 s, and at least its speech plus 0.8 s.

## Production notes

- Brief: [`production-brief.md`](production-brief.md), SHA-256 `7b4e1807a2a073f759684f3f1ab95261be739b5f58df78555010c3f481ad1e5c`.
- Source of truth: zainfathoni/cukup commit `92a78e3d176e473250ce19b9177a77bf8a26577c` (origin/thread-counting-controls). The producer checkout is origin/main `e40533f`, the merge of PR 59. Its tree is identical to `92a78e3`. The producer's earlier uncommitted edits were superseded by 6283411 and are kept in a Git stash, not in this change.
- The routine example is separate from the synthetic day. It adds one synthetic routine thread to the morning. Its turns are at 09:18–09:26 and 11:25–11:37. The first turn and its grace lie inside normal morning work, so Excluded visibly leaves that time counted. The first preview used 4- and 6-minute turns; they were too small to read, so they are now 8 and 12 minutes.
- The setting cards are explanations, not controls. Cukup has no dashboard toggle. The “Change a thread” box shows the agent request and the command palette item as text, not as a picture of Amp.
- The contact sheet ran out of memory on the 2 GB render machine with 38 frames, so `render.ts contact` now caps ImageMagick memory.

## Commands

Run from the repository root, with `CHROMIUM_PATH` set to Chrome for Testing 158:

```sh
bun media/motion-explainer/scripts/prepare.ts
bun media/motion-explainer/scripts/voice.ts
bun media/motion-explainer/scripts/docs.ts
bun media/motion-explainer/scripts/render.ts contact
bun media/motion-explainer/scripts/render.ts video     # 13 min 44 s on this machine
bun media/motion-explainer/scripts/render.ts poster
bun media/motion-explainer/scripts/inspect.ts
bun media/motion-explainer/scripts/verify-landing.ts   # with the local preview on port 4173
```

## Method

I inspected frames decoded from the final MP4, not source renders:

- Fifteen sheets at 2 fps: 349 frames, the full video.
- Ten frames per second across ±0.5 s of each of the ten scene boundaries.
- Full-resolution frames of the morning rule, each thread setting, the control boxes, the track rule boxes, and the Today card.
- An ffmpeg `scene` filter with a threshold of 0.12. It found no abrupt change. The video has no hard cuts, so any hit would have been a jump.

The contact sheet and transition stills were inspected before the final render. Frame inspection stands in for real-time viewing. Nobody watched the video at speed on a separate display.

## Faults prevented by the scene code

Earlier renders had faults that the scene code still prevents: detached connectors, hidden nodes that showed through, captions that wrapped out of their box, crowded totals, cards drawn over their source nodes, an empty caption box between lines, the 10:00 tick crossing “Overlap counts once”, guidance text in the Today card crop, a mix that ran past the timeline, labels and legends that crossed during a fade, and an overlap label that crossed a tick. In this revision, the preview showed a 3 px grace stub left at a routine turn's end after its grace was removed. The stub is now hidden when no grace remains.

## Pacing and legibility

- `docs.ts` checks that each line holds for at least 0.3 s per word, plus 1 s. All 37 lines pass.
- Captions are 45–50 px at 1080p. Stage labels are 22–42 px. The closing lines are 84 px, and the URL is 132 px.
- Each 15-minute extension is about 86 px wide on the 09:00–12:00 axis, with the striped peach fill and its own legend entry.
- On the routine panel (shown at 90%), the routine turns are about 41 px and 62 px wide. Excluded turns become dashed outlines, with a “Not counted” legend entry.
- The setting cards and rule boxes use 26 px lines and 36 px names.
- The Today card is about 700 px wide. Its figure, “8h 7m”, is about 65 px high. Its limit line is about 17 px. The caption says the same numbers: “2h 53m” and “11h”.

## Continuity

- Connectors are recomputed each frame from their two nodes. No frame showed a detached end.
- Each turn bar grows from start to end, then a 15-minute extension grows after it. The bars drop into the Working Time row and merge.
- The day panel fades out before the routine panel fades in, and returns after it leaves.
- On the routine panel, grace grows under Normal and shrinks back under No grace. Under Excluded, the turns become outlines. The Working Time row follows each setting.
- Each Work and Play bar rises out of the day row into its own lane. The day row stays and becomes All.
- A connector carries the All total to the Today card.

## Numbers

`prepare.ts` computes every number with the service code at `92a78e3` from synthetic events in `product/synthetic-day.ts`. `prepare.ts` fails if the rendered card disagrees with the data. `synthetic-day.ts` fails if a lane disagrees with `buildTrackSummary`. The animation fails if the All limits are not the Work goal plus the Play limits, or if a thread setting produces a block that Normal does not.

The synthetic day sets `garden` as its only Work project, as `CUKUP_WORK_PROJECTS` would. So `lantern` counts as Play. This is an example, not the owner's configuration. The raw turns did not change.

| Value | Source | Shown |
| --- | --- | --- |
| Morning turns: 09:10–09:40, 09:32–09:50, 10:40–10:52 | Same example as the landing page | Turn rows |
| Counted until 09:55, 10:05, and 11:07 | `buildSessionIntervals`: end + 15 min | Striped extensions |
| Morning Working Time: 09:10–10:05 and 10:40–11:07, 82 min | `buildGlobalIntervals` | “1h 22m” |
| Full day: 7 union intervals, 487 min | Same, including a parallel turn and a turn with no end, capped at 15 min | “8h 7m” |
| Routine thread, Normal: counted until 09:41 and 11:52; Working Time 109 min | `countingMode: 'normal'` on the routine sessions, `buildGlobalIntervals` | “1h 49m” |
| Routine thread, No grace: counted until 09:26 and 11:37; 94 min | `countingMode: 'no-grace'` | “1h 34m” |
| Routine thread, Excluded: not counted; 82 min, the same as the normal threads alone | `countingMode: 'excluded'` | “1h 22m”, “Normal work still counts” |
| Work (`garden`): 6 intervals, 362 min, goal 480 min, UNDER by 118 min | Per-track union, checked against `buildTrackSummary` | “6h 2m”, “1h 58m short” |
| Play (`lantern`): 14:00–14:55 and 15:40–17:45, 180 min, soft 180, upper 240, WITHIN | Same | “3h 0m”, “Soft limit 3h · upper limit 4h” |
| Overlap of Work and Play: 14:00–14:55, 55 min | 362 + 180 − 487 | Dashed band, “8h 7m, not 6h 2m + 3h 0m” |
| Today (All): WITHIN LIMIT, 487 min, soft limit 660 min, upper limit 720 min, 173 min before the soft limit | `buildDashboardReport` → real `renderDashboardDocument`, All track | The Today card, “Soft 8h + 3h = 11h (weekday)”, “Upper 8h + 4h = 12h” |

The synthetic day is Tuesday 2026-09-15 in Asia/Jakarta. Play is exactly at its 3h soft limit, which is WITHIN; the video shows the Play total, not a Play verdict.

## Claims

- `docs.ts` checks that the copy does not invite people to sign up or make unsupported claims about what Cukup measures or improves.
- The kind chip labels every conceptual scene. Product scenes say “synthetic data”, “synthetic thread”, or “synthetic projects”.
- The video says Working Time, including its 15 minutes, is an estimate, not measured attention.
- The video says Cukup does not detect routines, and that the user approves each change. It does not say that Cukup identifies human interactions.
- The video says Excluded removes only that thread's time: normal work at the same time still counts.
- The scope box says a setting covers the whole thread, manual turns too, linked history and future turns, on every installation after links sync; unlinked old sessions stay Normal; turn records and Work/Play stay the same.
- The Work box says “Date overrides change the Work goal and All limits, not Play limits”, as the brief says.
- The video shows no Cukup control that stops agents, approves work, or enforces limits, and no dashboard toggle for thread settings.
- The end card says Cukup is open source and supports Amp only and one owner per installation.

## Narration

| Check | Result |
| --- | --- |
| Voice | Kokoro-82M v1.0 through `kokoro-onnx`, voice `af_heart`, speed 0.94, synthesized locally on CPU |
| Script | Each spoken line is its caption line. Only the spoken forms of times and durations (for example “15 minutes”, “8h 7m”, “1h 58m”, “2h 53m”) and “cukup.dev” differ, plus one comma in “write code, in minutes”. |
| Regeneration | `voice.ts` caches clips by spoken text and `voice.py`. 12 new or changed lines were synthesized; the other 25 clips are reused byte for byte from the cache. |
| “Cukup” | Spoken as /tʃˈuːkʊp/ (“CHOO-koop”), not the English “kyoo-kup”. `voice.py` fails if it cannot make that replacement. |
| Loudness | −16.3 LUFS integrated, 3.4 LU range, −1.4 dBTP true peak |
| Timing | `mix.ts` fails if any clip runs past its line or overlaps the next clip. Silence detection on the final MP4 found speech inside every caption cue (37 of 37), narration in every one of the 11 scenes, and no speech outside a caption. |
| Content and sync | Whisper `small.en` transcribed the MP4's audio, and all 37 lines are heard. In the full-file pass, Whisper placed “Work and Play classification stays the same.” (cue 105.31–108.91 s) in the next window. A separate pass over 104.5–114 s hears it at 105.2–108.0 s, and silence detection puts that speech at 105.56–108.06 s. Whisper also splits “Keep the” across two closing cues, and writes “their sum” as “there some”, which sounds the same. |

## Website player

`scripts/verify-landing.ts` passed 27 of 27 checks against the local preview, in headless Chrome for Testing 158 through Playwright 1.65. It covered codec support, no autoplay, poster and metadata, play, pause, seek to 72 s with 206 byte ranges, English captions, keyboard access to the player and transcript, the transcript page, 1280 px light and dark, 390 px mobile emulation, reduced motion, and 320 px with 200% text. In the native player, the active cues at 80 s, 88 s, 93 s, and 145 s are the new Normal, Excluded, change-a-thread, and soft-limit lines, and the player shows 2:54. The served file has the same SHA-256 as the export.

The page links the changed video and captions under new URLs, `cukup-explainer-v7.mp4` and `captions-v7.en.vtt`, because the service caches them for an hour. The poster did not change and keeps `poster-v2.png`.

## Limits

- Production audio checks used transcription, loudness, and timing. Nobody listened to this candidate by ear.
- The voice is synthetic. It is not a person's voice and does not claim to be.
- No music or sound effects.
- The Today card and the stage text use Debian's Noto Sans and Noto Sans Mono packages on the render machine. Other font builds can render them differently.
- The small brand tag in the corner is about 14 px high. It is decorative.
- Only the light color scheme is rendered.
- Nobody reviewed the video with a screen reader or on a real mobile device. Mobile results come from emulation.
- The video does not show an override day.
- The page duration test expects “2 min 54 s”. The full repository check passes: 351 Bun tests, deployment regression checks, type checking, and both builds.
