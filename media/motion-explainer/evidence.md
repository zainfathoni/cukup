# Evidence: Cukup motion explainer

## Export

| Property | Value |
| --- | --- |
| File | [`cukup-explainer.mp4`](cukup-explainer.mp4) |
| Size and SHA-256 | 6,509,987 bytes · `895ab9e4d6287bf129be7c379bb1a0ea9eb69f6330a7e23d1aa9a2a9e852dda1` |
| Codec | H.264 High, yuv420p, `+faststart` |
| Dimensions | 1920 × 1080 |
| Frame rate | 30 fps, 3025 frames |
| Duration | 100.8 s |
| Audio | AAC LC, 48 kHz, mono, 128 kb/s target, 100.8 s. Narration only. |
| Poster | [`poster.png`](poster.png), 1920 × 1080, the last frame. Byte-identical to the previous poster, because the end card did not change. |

The video explains the current Working Time rule: each completed Amp turn counts from start to end, plus 5 minutes, including automatic turns. Overlapping time counts once. Only the product scene and the timing after it changed. Scenes 1–6 decode almost identically to the previous export: PSNR averages 83.1 dB over the first 62.3 s, with a minimum of 61.1 dB.

The duration is 100.8 s, 0.5 s longer than the previous 100.3 s, because the first product line now names the 5 minutes. Each caption line needs 0.3 s per word, plus 1 s, and at least its speech plus 0.8 s.

## Method

I inspected frames decoded from the final MP4, not source renders:

- Nine sheets at 2 fps: 202 frames, the full video.
- Ten frames per second across ±0.5 s of each of the seven scene boundaries.
- Full-resolution frames of the morning example, the zoom to the full day, the Today card, and the “Next task” arrival.
- An ffmpeg `scene` filter with a threshold of 0.12. It found no abrupt change. The video has no hard cuts, so any hit would have been a jump.

The contact sheet was inspected before the final render. Frame inspection stands in for real-time viewing. Nobody watched the video at speed on a separate display.

## Faults prevented by the scene code

Earlier renders had faults that the scene code still prevents: detached connectors, hidden nodes that showed through, captions that wrapped out of their box, crowded totals, cards drawn over their source nodes, an empty caption box between lines, the 10:00 tick crossing “Overlap counts once”, guidance text in the Today card crop, and a mix that ran past the timeline.

## Pacing and legibility

- `docs.ts` checks that each line holds for at least 0.3 s per word, plus 1 s. All 21 lines pass.
- Captions are 45–50 px at 1080p. Stage labels are 25–42 px. The closing lines are 84 px, and the URL is 132 px.
- Each 5-minute extension is about 29 px wide on the 09:00–12:00 axis, with the striped peach fill and its own legend entry.
- The Today card is about 700 px wide. Its figure, “7h 7m”, is about 65 px high. Its limit line is about 17 px. The caption says the same numbers: “7h 7m” and “9h 0m”.
- During the “Next task” arrival at about 79 s, the “Your choice · conceptual” label passes just under the estimate note for less than a second. Both stay readable.

## Continuity

- Connectors are recomputed each frame from their two nodes. No frame showed a detached end.
- Each turn bar grows from start to end, then a 5-minute extension grows after it. The bars drop into the Working Time row and merge.
- The morning union bars keep their identity through the zoom to the full day.
- A connector carries the day total to the Today card.

## Numbers

`prepare.ts` computes every number with the service code from synthetic events in `product/synthetic-day.ts`. The calculation is the coordinator's uncommitted five-minute version of `service/config.ts` (SHA-256 `8746b38d…20bc7`) and `service/aggregation.ts` (`60d2e812…d3406`) on top of `f859ff2`. `prepare.ts` also fails if the rendered card disagrees with the data.

| Value | Source | Shown |
| --- | --- | --- |
| Morning turns: 09:10–09:40, 09:32–09:50, 10:40–10:52 | Same example as the landing page | Turn rows |
| Counted until 09:45, 09:55, and 10:57 | `buildSessionIntervals`: end + 5 min | Striped extensions |
| Morning Working Time: 09:10–09:55 and 10:40–10:57, 62 min | `buildGlobalIntervals` | “1h 2m” |
| Full day: 7 union intervals, 427 min | Same, including a parallel turn and a turn with no end, capped at 15 min | “7h 7m” |
| Today: WITHIN LIMIT, 427 min, soft limit 540 min, upper limit 600 min, 113 min before the soft limit | `buildDashboardReport` → real `renderDashboardDocument`, default All track | The Today card |

The synthetic day is Tuesday 2026-09-15 in Asia/Jakarta. The events are the same as in the previous export; no activity was added. The weekday Work goal is 8h 0m. The All track adds 1 hour for the soft limit and 2 hours for the upper limit.

## Claims

- `docs.ts` checks that the copy does not invite people to sign up or make unsupported claims about what Cukup measures or improves.
- The kind chip labels every conceptual scene. Product scenes say “synthetic data”. The “Next task” card arrives labelled “Your choice · conceptual”, and lands in a “Tomorrow · your choice” slot. From then on the chip reads “Real Cukup view + conceptual choice”.
- The video says Working Time, including its 5 minutes, is an estimate, not measured attention.
- The video shows no Cukup control that stops agents, approves work, or enforces limits. The person moves the next task.
- The end card says Cukup is open source and supports Amp only and one owner per installation.

## Narration

| Check | Result |
| --- | --- |
| Voice | Kokoro-82M v1.0 through `kokoro-onnx`, voice `af_heart`, speed 0.94, synthesized locally on CPU |
| Script | Each spoken line is its caption line. Only the spoken forms of “5 minutes”, “7h 7m”, “9h 0m”, and “cukup.dev” differ, plus one comma in “write code, in minutes”. |
| Regeneration | All 22 clips were synthesized again. The 20 unchanged lines reproduced their previous lengths. |
| “Cukup” | Spoken as /tʃˈuːkʊp/ (“CHOO-koop”), not the English “kyoo-kup”. `voice.py` fails if it cannot make that replacement. |
| Loudness | −16.3 LUFS integrated, 4.0 LU range, −1.4 dBTP true peak |
| Timing | `mix.ts` fails if any clip runs past its line or overlaps the next clip. Silence detection on the final MP4 found speech inside every caption cue, narration in every scene, and no speech outside a caption. |
| Content and sync | Whisper `small.en` transcribed the MP4's audio. Inside each caption's own start and end time, all 22 windows contain their full line. It hears “Cukup” as “Chukup”, the intended sound. `medium.en` does not fit in the 2 GB render machine. |

## Website player

`scripts/verify-landing.ts` passed 27 of 27 checks against the local preview, in headless Chrome for Testing 158 through Playwright 1.65. It covered codec support, no autoplay, poster and metadata, play, pause, seek to 72 s with 206 byte ranges, English captions, keyboard access to the player and transcript, the transcript page, 1280 px light and dark, 390 px mobile emulation, reduced motion, and 320 px with 200% text. In the native player, the active cues at 64 s and 71 s are the two new Working Time lines.

The page links the changed video and captions under new URLs, `cukup-explainer-v4.mp4` and `captions-v4.en.vtt`, because the service caches them for an hour. The poster did not change and keeps `poster-v2.png`.

## Limits

- Nobody listened to the narration. I checked it by transcription, loudness, and timing, not by ear. Tone, warmth, and naturalness need a human review.
- The voice is synthetic. It is not a person's voice and does not claim to be.
- No music or sound effects.
- The Today card and the stage text use Debian's Noto Sans and Noto Sans Mono packages on the render machine. Other font builds can render them differently.
- The small brand tag in the corner is about 14 px high. It is decorative.
- Only the light color scheme is rendered.
- Nobody reviewed the video with a screen reader or on a real mobile device. Mobile results come from emulation.
- The owner has not yet accepted this candidate by viewing it.
