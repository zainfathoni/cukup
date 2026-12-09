/**
 * Generates the storyboard, captions, and transcript from src/scenes.js, and
 * checks the copy. Run it after scripts/voice.ts, which sets speech durations.
 *
 *   bun media/motion-explainer/scripts/docs.ts
 */
import { fileURLToPath } from 'node:url'
import { audience, duration, endCard, idea, timeline, video } from '../src/scenes.js'
import { copyProblems } from './copy-checks.ts'

// fileURLToPath decodes the URL, so a checkout path with spaces works.
const root = fileURLToPath(new URL('..', import.meta.url))
const scenes = timeline()

/* ---------- Checks ---------- */

const problems = copyProblems()
if (problems.length > 0) {
	console.error(problems.join('\n'))
	process.exit(1)
}

/* ---------- Formats ---------- */

const stamp = (seconds: number) => {
	const ms = Math.round(seconds * 1000)
	const h = String(Math.floor(ms / 3_600_000)).padStart(2, '0')
	const m = String(Math.floor(ms / 60_000) % 60).padStart(2, '0')
	const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
	return `${h}:${m}:${s}.${String(ms % 1000).padStart(3, '0')}`
}
const short = (seconds: number) =>
	`${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`
const kindLabel = { conceptual: 'Conceptual illustration', product: 'Product behavior · synthetic data', title: 'Title' }

/* ---------- Captions ---------- */

const close = scenes.at(-1)!
const endStart = close.lines.at(-1)!.end
const cues = [
	...scenes.flatMap((scene) => scene.lines.map((line) => ({ start: line.start, end: line.end, text: line.text }))),
	{ start: endStart + endCard.speechAt, end: duration, text: endCard.caption },
]
await Bun.write(
	`${root}captions.en.vtt`,
	`WEBVTT\n\nNOTE Captions of the narration. The same words are on screen. Generated from src/scenes.js.\n\n${cues
		.map((cue, index) => `${index + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}`)
		.join('\n\n')}\n`,
)

/* ---------- Transcript ---------- */

const transcript = `# Cukup: enough — transcript and text equivalent

This is a text equivalent of the motion explainer. A synthetic voice narrates every line below, and every line also appears on screen. Descriptions in italics explain the visuals.

All data is synthetic. Illustrations marked *conceptual* show ideas, not Cukup features.

${scenes
	.map(
		(scene) =>
			`## ${scene.title} (${short(scene.start)}–${short(scene.end)})\n\n*${kindLabel[scene.kind as keyof typeof kindLabel]}. ${scene.action}*\n\n${scene.lines.map((line) => line.text).join('\n\n')}`,
	)
	.join('\n\n')}

*End card:* **${endCard.url}**. ${endCard.invitation} ${endCard.status}.

${endCard.caption}
`
await Bun.write(`${root}transcript.md`, transcript)

/* ---------- Storyboard ---------- */

const escape = (text: string) => text.replaceAll('|', '\\|')
const storyboard = `# Storyboard: Cukup motion explainer

Generated from [\`src/scenes.js\`](src/scenes.js). Edit that file. Then, from the repository root, run \`scripts/voice.ts\`, \`scripts/docs.ts\`, and \`scripts/render.ts\` under \`media/motion-explainer/\`, in that order. Speech durations change the timeline, so the voice comes first.

- **Audience:** ${audience}
- **The one idea to remember:** ${idea}
- **Format:** ${video.width} × ${video.height}, ${video.fps} fps, ${duration.toFixed(1)} s. A synthetic voice narrates every line, and every line is also on screen, so the story works without sound.
- **Kinds:** *Conceptual* scenes illustrate ideas. Cukup does not count, detect, or show them. *Product* scenes show the current Working Time rule, the Work, Play, and All tracks, and the real Today card, with synthetic data and a synthetic project classification. *Title* scenes are words only.

Review the whole sequence in the [contact sheet](contact-sheet.png) before rendering.

## Scenes

| # | Scene | Time | Duration | Kind | Purpose | On-screen copy | Action | Transition |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
${scenes
	.map(
		(scene, index) =>
			`| ${index + 1} | ${scene.title} | ${short(scene.start)}–${short(scene.end)} | ${(scene.end - scene.start).toFixed(1)} s | ${kindLabel[scene.kind as keyof typeof kindLabel]} | ${escape(scene.purpose)} | ${scene.lines.map((line) => `“${escape(line.text)}”`).join('<br>')} | ${escape(scene.action)} | ${escape(scene.transition)} |`,
	)
	.join('\n')}

End card: **${endCard.url}** · ${endCard.invitation} · ${endCard.status}

## What is conceptual, and what is product behavior?

| Element | Kind | Source |
| --- | --- | --- |
| Person, agents, result cards, question tags | Conceptual | Invented for the story. Cukup does not see prompts, results, or reviews. |
| Attention ring | Conceptual | A metaphor. Nothing measures attention. |
| “AI can help” and “Stays with you” sort | Conceptual | A human practice. Cukup has no delegation feature. |
| Notice, Remember, Be kind | Conceptual | Self-compassion in everyday words. Not a feature, not therapy. |
| Turn bars, 10-minute extension, union row, 1h 12m | Product rule | [\`service/aggregation.ts\`](../../service/aggregation.ts), the same example as the landing page. |
| Full-day row and 7h 37m | Product rule | Synthetic events in [\`product/synthetic-day.ts\`](product/synthetic-day.ts), computed by the service code. |
| “garden” as a Work project, “lantern” as Play | Synthetic classification | An example in [\`product/synthetic-day.ts\`](product/synthetic-day.ts), as \`CUKUP_WORK_PROJECTS\` would set it. Not anyone’s real configuration. The video shows no control to classify projects. |
| Work and Play lanes: 5h 37m and 2h 50m | Product rule | Per-track unions from the service code. [\`product/synthetic-day.ts\`](product/synthetic-day.ts) checks each lane against \`buildTrackSummary\` in [\`service/dashboard/report-builder.ts\`](../../service/dashboard/report-builder.ts). |
| Work box: goal 8h Monday–Friday, none on weekends, date overrides change the Work goal, not Play, 2h 23m short | Product rule | The Work track in [\`service/dashboard/report-builder.ts\`](../../service/dashboard/report-builder.ts). |
| Play box: every other project and Unassigned, optional, soft limit 3h, upper limit 4h every day, cannot fill a Work shortfall | Product rule | The Play track in [\`service/dashboard/report-builder.ts\`](../../service/dashboard/report-builder.ts). |
| All box: overlap once, 7h 37m not 5h 37m + 2h 50m, limits 8h + 3h = 11h and 8h + 4h = 12h on a weekday | Product rule | The All track in [\`service/dashboard/report-builder.ts\`](../../service/dashboard/report-builder.ts). The animation checks that the All limits equal the Work goal plus the Play limits. |
| Today card: 7h 37m, WITHIN LIMIT, 3h 23m before the soft limit, soft limit 11h 0m, upper limit 12h 0m | Product view | A screenshot of the real renderer and CSS for the All track, from [\`scripts/prepare.ts\`](scripts/prepare.ts). |
| “Next task” card moved to “Tomorrow” | Conceptual | The person decides. Cukup has no button that stops agents, approves work, or enforces limits. |

## Factual limits kept in the copy

- Working Time is an estimate from Amp turns. The video says it is not measured attention.
- The video does not treat agent runtime as human effort. Parallel turns count once.
- Work is the configured Work projects. Every other project, and Unassigned, counts as Play. All joins both tracks and counts overlap once, so the two track totals can add up to more than All.
- Work has a goal: 8 hours Monday–Friday and none on weekends. Date overrides change the Work goal, not Play. Because the All limits add the Play limits to the Work goal, they change when the Work goal changes. Play is optional, with a 3-hour soft limit and a 4-hour upper limit every day. Play cannot fill a Work shortfall.
- All has limits, not a goal. On a weekday they are the Work goal plus the Play limits: 11 hours soft and 12 hours upper. 11 hours is not a Work goal.
- The project names and their classification are synthetic examples.
- Each completed turn counts from start to end, plus 10 minutes, including automatic turns. A turn that never reports an end counts only its first 15 minutes. The 10 minutes are an estimate, not measured attention.
- The video claims no change in quality, productivity, stress, burnout, or wellbeing, and shows no testimonials.
- Status: open source, Amp only, and one owner per installation. There is no public signup. Only Zain's own installation has been verified for self-hosting.
- The close sends people to cukup.dev to read. It does not offer access.
`
await Bun.write(`${root}storyboard.md`, storyboard)

console.log(`Duration ${duration.toFixed(1)} s · ${scenes.length} scenes · ${cues.length} cues · checks passed`)
