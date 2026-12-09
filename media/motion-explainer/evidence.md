# Evidence: Cukup motion explainer

## Export

| Property | Value |
| --- | --- |
| File | [`cukup-explainer.mp4`](cukup-explainer.mp4) |
| Size and SHA-256 | 8,487,986 bytes · `c656112f8fafd5e95b95b8c55366ab173fe052027125447a6d16a4785d22789f` |
| Codec | H.264 High, yuv420p, `+faststart` (`moov` before `mdat`) |
| Dimensions | 1920 × 1080 |
| Frame rate | 30 fps, 4176 frames |
| Duration | 139.2 s |
| Audio | AAC LC, 48 kHz, mono, 128 kb/s target, 139.2 s. Narration only. |
| Poster | [`poster.png`](poster.png), 1920 × 1080, the last frame. Byte-identical to the previous poster, because the end card did not change. |

The video explains the Working Time rule, then the Work, Play, and All tracks, then the All limits. Each completed Amp turn counts from start to end, plus 10 minutes, including automatic turns. Overlapping time counts once. A new scene, “Work, Play, and All”, comes before the Today card and its limits. Scenes 1–6 did not change. They decode almost identically to the previous export: PSNR averages 83.1 dB over the first 62.3 s (1869 frames), with a minimum of 61.1 dB.

The duration is 139.2 s, 38.1 s longer than the 101.1 s ten-minute candidate. The brief allows the extra time for the track explanation. The page label changes to “2 min 19 s”. Each caption line needs 0.3 s per word, plus 1 s, and at least its speech plus 0.8 s.

## Production notes

- Brief: `video-play-limits-brief.md`, SHA-256 `407b28aa231462592f562955dc8fdf17e61b9045e117037dc72883845a167793`. The coordinator corrected one sentence of the earlier brief (`e511e73d…5000b`): date overrides change the Work goal, not Play, and so also change the All limits. The earlier wording, “Date overrides change Work only”, could read as if All limits never move. Nothing else in the brief changed.
- The correction changed one on-screen line in the Work box, the transcript and storyboard descriptions, and the storyboard tables. The narration, captions, and timing did not change: the line is not spoken. The new line is longer than one box line, so it breaks after “goal,”, and the three rule boxes are 35 px taller (285 px). They still clear the panel above and the caption below.
- The contact sheet and transition stills were inspected again before the final render. The preview-gate inputs are recorded with the corrected brief hash.
- Against the previous candidate (`bf3084c6…5b01ca`), the audio decodes bit for bit the same, and the captions and poster are byte-identical. Frames differ only from 78.4 s to 116.6 s. Outside the 78.6–108.6 s window where the boxes are on screen, the differences are encoder drift: the minimum PSNR there is 53.9 dB, and it stops at the keyframe at 116.67 s.

## Method

I inspected frames decoded from the final MP4, not source renders:

- Twelve sheets at 2 fps: 278 frames, the full video.
- Ten frames per second across ±0.5 s of each of the nine scene boundaries.
- Full-resolution frames of the track lanes, the three rule boxes with the All limits, and the Today card.
- An ffmpeg `scene` filter with a threshold of 0.12. It found no abrupt change. The video has no hard cuts, so any hit would have been a jump.

The contact sheet was inspected before the final render. Frame inspection stands in for real-time viewing. Nobody watched the video at speed on a separate display.

## Faults prevented by the scene code

Earlier renders had faults that the scene code still prevents: detached connectors, hidden nodes that showed through, captions that wrapped out of their box, crowded totals, cards drawn over their source nodes, an empty caption box between lines, the 10:00 tick crossing “Overlap counts once” (the label is now capped 16 px before the tick, whatever the overlap width), guidance text in the Today card crop, and a mix that ran past the timeline. In this revision, the preview showed three more faults, which are now fixed: the second “Overlap counts once” label crossed the 15:00 tick, so a dashed band through all three lanes now marks the overlap, with its label above the Work lane; the “Working Time” and “All” row labels crossed during their fade; and the two legends mixed during their fade. The old label and legend now leave before the new ones arrive.

## Pacing and legibility

- `docs.ts` checks that each line holds for at least 0.3 s per word, plus 1 s. All 28 lines pass.
- Captions are 45–50 px at 1080p. Stage labels are 25–42 px. The closing lines are 84 px, and the URL is 132 px.
- Each 10-minute extension is about 57 px wide on the 09:00–12:00 axis, with the striped peach fill and its own legend entry.
- The rule boxes use 26 px lines and 36 px names. The lane labels are 30 px, and the lane project names are 22 px.
- The Today card is about 700 px wide. Its figure, “7h 37m”, is about 65 px high. Its limit line is about 17 px. The caption says the same numbers: “3h 23m” and “11h”.
- During the “Next task” arrival at about 118 s, the “Your choice · conceptual” label passes just under the estimate note for less than a second. Both stay readable.

## Continuity

- Connectors are recomputed each frame from their two nodes. No frame showed a detached end.
- Each turn bar grows from start to end, then a 10-minute extension grows after it. The bars drop into the Working Time row and merge.
- The morning union bars keep their identity through the zoom to the full day.
- Each Work and Play bar rises out of the day row into its own lane. The day row stays and becomes All.
- A connector carries the All total to the Today card.

## Numbers

`prepare.ts` computes every number with the service code from synthetic events in `product/synthetic-day.ts`. The calculation is the coordinator's uncommitted version of `service/dashboard/report-builder.ts` (SHA-256 `98441262…c3bdb`), `service/config.ts` (`9c7eea96…709ee`), and `service/aggregation.ts` (`60d2e812…d3406`) on top of `71e0438`. These are inputs, not part of this media change. `prepare.ts` fails if the rendered card disagrees with the data. `synthetic-day.ts` fails if a lane disagrees with `buildTrackSummary`. The animation fails if the All limits are not the Work goal plus the Play limits.

The synthetic day sets `garden` as its only Work project, as `CUKUP_WORK_PROJECTS` would. So `lantern` counts as Play. This is an example, not the owner's configuration. The raw turns did not change.

| Value | Source | Shown |
| --- | --- | --- |
| Morning turns: 09:10–09:40, 09:32–09:50, 10:40–10:52 | Same example as the landing page | Turn rows |
| Counted until 09:50, 10:00, and 11:02 | `buildSessionIntervals`: end + 10 min | Striped extensions |
| Morning Working Time: 09:10–10:00 and 10:40–11:02, 72 min | `buildGlobalIntervals` | “1h 12m” |
| Full day: 7 union intervals, 457 min | Same, including a parallel turn and a turn with no end, capped at 15 min | “7h 37m” |
| Work (`garden`): 6 intervals, 337 min, goal 480 min, UNDER by 143 min | Per-track union, checked against `buildTrackSummary` | “5h 37m”, “2h 23m short” |
| Play (`lantern`): 14:00–14:50 and 15:40–17:40, 170 min, soft 180, upper 240, WITHIN | Same | “2h 50m”, “Soft limit 3h · upper limit 4h” |
| Overlap of Work and Play: 14:00–14:50, 50 min | 337 + 170 − 457 | Dashed band, “7h 37m, not 5h 37m + 2h 50m” |
| Today (All): WITHIN LIMIT, 457 min, soft limit 660 min, upper limit 720 min, 203 min before the soft limit | `buildDashboardReport` → real `renderDashboardDocument`, All track | The Today card, “Soft 8h + 3h = 11h (weekday)”, “Upper 8h + 4h = 12h” |

The synthetic day is Tuesday 2026-09-15 in Asia/Jakarta. The weekday Work goal is 8h 0m. All adds the Play limits to the Work goal: 3 hours for the soft limit and 4 hours for the upper limit. The video calls 11 hours an All soft limit, never a Work goal.

## Claims

- `docs.ts` checks that the copy does not invite people to sign up or make unsupported claims about what Cukup measures or improves.
- The kind chip labels every conceptual scene. Product scenes say “synthetic data”. The “Next task” card arrives labelled “Your choice · conceptual”, and lands in a “Tomorrow · your choice” slot. From then on the chip reads “Real Cukup view + conceptual choice”.
- The video says Working Time, including its 10 minutes, is an estimate, not measured attention.
- The video shows no Cukup control that stops agents, approves work, or enforces limits. The person moves the next task.
- The track scene has its own chip, “Cukup track rules · synthetic projects”. The lane labels name the synthetic projects. The video shows no control to classify projects.
- The video says Play cannot fill a Work shortfall, and that All is not the sum of the two tracks.
- The Work box says “Date overrides change the Work goal, not Play”. That is what `trackPeriod` does: an override changes the Work goal, and the All limits add the Play limits to that goal, so they change too. Play limits never change. The storyboard states the All consequence; the video shows no override day.
- The end card says Cukup is open source and supports Amp only and one owner per installation.

## Narration

| Check | Result |
| --- | --- |
| Voice | Kokoro-82M v1.0 through `kokoro-onnx`, voice `af_heart`, speed 0.94, synthesized locally on CPU |
| Script | Each spoken line is its caption line. Only the spoken forms of times and durations (for example “7h 37m”, “8h”, “3h and 4h”, “11h soft and 12h upper”) and “cukup.dev” differ, plus one comma in “write code, in minutes”. |
| Regeneration | `voice.ts` caches clips by spoken text and `voice.py`. Only the 8 new or changed lines were synthesized. The other 21 clips are reused byte for byte from the cache. A second run synthesized nothing. |
| “Cukup” | Spoken as /tʃˈuːkʊp/ (“CHOO-koop”), not the English “kyoo-kup”. `voice.py` fails if it cannot make that replacement. |
| Loudness | −16.3 LUFS integrated, 3.7 LU range, −1.4 dBTP true peak |
| Timing | `mix.ts` fails if any clip runs past its line or overlaps the next clip. Silence detection on the final MP4 found speech inside every caption cue (29 of 29), narration in every one of the 10 scenes, and no speech outside a caption. |
| Content and sync | Whisper `small.en` transcribed the MP4's audio. Inside each caption's own start and end time, all 29 windows contain their full line. In the last window, the first word, “Read”, starts at 132.40 s, just before the cue at 132.74 s, so the cue window misses it; a separate pass over 131–139.2 s hears the full line. Whisper writes “their sum” as “there some”, which sounds the same. It hears “Cukup” as “Chukup”, the intended sound. `medium.en` does not fit in the 2 GB render machine. |

## Website player

`scripts/verify-landing.ts` passed 27 of 27 checks against the local preview, in headless Chrome for Testing 158 through Playwright 1.65. It covered codec support, no autoplay, poster and metadata, play, pause, seek to 72 s with 206 byte ranges, English captions, keyboard access to the player and transcript, the transcript page, 1280 px light and dark, 390 px mobile emulation, reduced motion, and 320 px with 200% text. In the native player, the active cues at 80 s, 92 s, and 110 s are the new Work, Play shortfall, and soft-limit lines, and the player shows 2:19.

The page links the changed video and captions under new URLs, `cukup-explainer-v6.mp4` and `captions-v6.en.vtt`, because the service caches them for an hour and the owner viewed the v5 candidate. The poster did not change and keeps `poster-v2.png`.

## Limits

- Production audio checks used transcription, loudness, and timing. The coordinator also reviewed the complete narration with the media tool; these checks do not replace a human listening review.
- The voice is synthetic. It is not a person's voice and does not claim to be.
- No music or sound effects.
- The Today card and the stage text use Debian's Noto Sans and Noto Sans Mono packages on the render machine. Other font builds can render them differently.
- The small brand tag in the corner is about 14 px high. It is decorative.
- Only the light color scheme is rendered.
- Nobody reviewed the video with a screen reader or on a real mobile device. Mobile results come from emulation.
- The owner accepted the inline video preview on 2026-12-09.
- The video does not show an override day.
- The page duration test matches the “2 min 19 s” player label. The combined app and media checks pass in the coordinator checkout.
