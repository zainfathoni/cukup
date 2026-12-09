# Evidence: Cukup motion explainer

## Export

| Property | Value |
| --- | --- |
| File | [`cukup-explainer.mp4`](cukup-explainer.mp4) |
| Size and SHA-256 | 6,513,994 bytes · `d7879acf80b68ecfb15d9b028b50e860c9082389e154ce677fe21dadbd50c356` |
| Codec | H.264 High, yuv420p, `+faststart` |
| Dimensions | 1920 × 1080 |
| Frame rate | 30 fps, 3010 frames |
| Duration | 100.3 s |
| Audio | AAC LC, 48 kHz, mono, 128 kb/s target (93 kb/s measured), 100.3 s. Narration only. |
| Poster | [`poster.png`](poster.png), 1920 × 1080, the last frame. Byte-identical to the previous poster, because the end card did not change. |

The video explains the current Working Time rule: each completed Amp turn counts from start to end, with no added time ([ADR 0009](../../docs/adr/0009-remove-completed-turn-grace.md)). Only the product scene and the timing after it changed. Scenes 1–6 decode almost identically to the previous export: PSNR averages 83.8 dB over the first 62.3 s, with a minimum of 60.9 dB.

The duration is 100.3 s, 1.4 s longer than the previous 98.9 s. The two changed lines in the product scene need more time for speech. Each caption line needs 0.3 s per word, plus 1 s, and at least its speech plus 0.8 s.

## Method

I inspected frames decoded from the final MP4, not source renders:

- Nine sheets at 2 fps: 201 frames, the full video.
- Ten frames per second across ±0.5 s of each of the seven scene boundaries.
- Full-resolution frames of the morning example, the Today card, the “Next task” move, and the end card.
- An ffmpeg `scene` filter with a threshold of 0.12. It found no abrupt change. The video has no hard cuts, so any hit would have been a jump.

Frame inspection stands in for real-time viewing. Nobody watched the video at speed on a separate display.

## Findings fixed before the final render

| Fault | Fix |
| --- | --- |
| The 10:00 tick mark crossed “Overlap counts once”. The previous export had the same fault. | The label sits 20 px left of the bracket center, clear of the tick. |
| The Today card crop caught the top of the guidance text under the card. | `prepare.ts` hides that text before the screenshot. |
| `loudnorm` padded the mix to whole 100 ms frames, 67 ms past the timeline, so `render.ts` refused the video. | `mix.ts` trims the mix to the timeline after `loudnorm`. |

Earlier renders of the original cut had other faults, and the scene code still prevents them: detached connectors, hidden nodes that showed through, captions that wrapped out of their box, crowded totals, cards drawn over their source nodes, and an empty caption box between lines.

## Pacing and legibility

- `docs.ts` checks that each line holds for at least 0.3 s per word, plus 1 s. All 21 lines pass.
- Captions are 45–50 px at 1080p. Stage labels are 25–42 px. The closing lines are 84 px, and the URL is 132 px.
- The Today card is about 700 px wide. Its figure, “6h 37m”, is about 65 px high. Its limit line is about 17 px. The caption says the same numbers: “6h 37m” and “9h 0m”.
- During the “Next task” arrival at about 79 s, the “Your choice · conceptual” label passes just under the estimate note for less than a second. Both stay readable. The layout is unchanged from the previous export.

## Continuity

- Connectors are recomputed each frame from their two nodes. No frame showed a detached end.
- The turn bars grow from start to end and drop into the Working Time row. No extension grows after a turn.
- The morning union bars keep their identity through the zoom to the full day.
- A connector carries the day total to the Today card.

## Numbers

`prepare.ts` computes every number with the service code at commit `72b9117`, from synthetic events in `product/synthetic-day.ts`. It also fails if the rendered card disagrees with the data.

| Value | Source | Shown |
| --- | --- | --- |
| Morning turns: 09:10–09:40, 09:32–09:50, 10:40–10:52 | Same example as the landing page | Turn rows |
| Counted until 09:40, 09:50, and 10:52 | `buildSessionIntervals`: start to end, no added time | Turn bars |
| Morning Working Time: 09:10–09:50 and 10:40–10:52, 52 min | `buildGlobalIntervals` | “52m” |
| Full day: 7 union intervals, 397 min | Same, including a parallel turn and a turn with no end, capped at 15 min | “6h 37m” |
| Today: WITHIN LIMIT, 397 min, soft limit 540 min, upper limit 600 min, 143 min before the soft limit | `buildDashboardReport` → real `renderDashboardDocument`, default All track | The Today card |

The synthetic day is Tuesday 2026-09-15 in Asia/Jakarta. The weekday Work goal is 8h 0m. The All track adds 1 hour for the soft limit and 2 hours for the upper limit. Only the first turn changed in the fixture: it now ends at 09:40, to match the landing page. The rest of the day is unchanged, and the result follows from it.

## Claims

- `docs.ts` checks that the copy does not invite people to sign up or make unsupported claims about what Cukup measures or improves.
- The kind chip labels every conceptual scene. Product scenes say “synthetic data”. The “Next task” card arrives labelled “Your choice · conceptual”, and lands in a “Tomorrow · your choice” slot. From then on the chip reads “Real Cukup view + conceptual choice”.
- The video says Working Time is an estimate, not measured attention. It does not say that automatic turns are excluded; they still count their duration.
- The video shows no Cukup control that stops agents, approves work, or enforces limits. The person moves the next task.
- The end card says Cukup is open source and supports Amp only and one owner per installation.

## Narration

| Check | Result |
| --- | --- |
| Voice | Kokoro-82M v1.0 through `kokoro-onnx`, voice `af_heart`, speed 0.94, synthesized locally on CPU |
| Script | Each spoken line is its caption line. Only the spoken forms of “6h 37m”, “9h 0m”, and “cukup.dev” differ, plus one comma in “write code, in minutes”. |
| Regeneration | All 22 clips were synthesized again, because the earlier clips were not kept. The 19 unchanged lines reproduced their earlier lengths, except “It is one prompt to ask” (21 ms shorter). |
| “Cukup” | Spoken as /tʃˈuːkʊp/ (“CHOO-koop”), not the English “kyoo-kup”. `voice.py` fails if it cannot make that replacement. |
| Loudness | −16.3 LUFS integrated, 4.0 LU range, −1.3 dBTP true peak |
| Timing | `mix.ts` fails if any clip runs past its line or overlaps the next clip. Silence detection on the final MP4 found speech inside every caption cue, narration in every scene, and no speech outside a caption. |
| Content and sync | Whisper `small.en` transcribed the MP4's audio. Inside each caption's own start and end time, all 22 windows contain their full line. It hears “Cukup” as “Chuukup” or “CHUCOP”, the intended sound. `medium.en` did not fit in the 2 GB render machine. |

## Website player

`scripts/verify-landing.ts` passed 27 of 27 checks against the local preview, in headless Chrome for Testing 158 through Playwright 1.65. It covered codec support, no autoplay, poster and metadata, play, pause, seek to 72 s with 206 byte ranges, English captions, keyboard access to the player and transcript, the transcript page, 1280 px light and dark, 390 px mobile emulation, reduced motion, and 320 px with 200% text. In the native player, the active cues at 64 s and 70 s are the two new Working Time lines.

The page links the changed video and captions under new URLs, `cukup-explainer-v3.mp4` and `captions-v3.en.vtt`, because the service caches them for an hour. The poster did not change and keeps `poster-v2.png`.

## Limits

- Nobody listened to the narration. I checked it by transcription, loudness, and timing, not by ear. Tone, warmth, and naturalness need a human review.
- The voice is synthetic. It is not a person's voice and does not claim to be.
- No music or sound effects.
- The Today card and the stage text use Debian's Noto Sans and Noto Sans Mono packages on the render machine. Other font builds can render them differently.
- The small brand tag in the corner is about 14 px high. It is decorative.
- Only the light color scheme is rendered.
- Nobody reviewed the video with a screen reader or on a real mobile device. Mobile results come from emulation.

## Acceptance

The owner accepted this video on 2026-12-09 and authorized the homepage update to be committed and pushed.
