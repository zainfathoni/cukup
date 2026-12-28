import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { unionIntervals, type Interval } from '../../service/aggregation.ts'

// Use a fixed seed so each generated Coq equation is reproducible.
let seed = 20261228
function draw(n: number) {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
	return Math.floor(seed * n / 2 ** 32)
}
const cases = Array.from({ length: 128 }, (_, i) => {
	const base = [0, -100, 1_800_000_000_000][i % 3]!
	return Array.from({ length: i % 32 }, () => {
		const startMs = base + draw(64)
		return { startMs, endMs: startMs + draw(18) - 4 }
	})
})

function literal(xs: Interval[]) {
	return '[' + xs.map(({ startMs, endMs }) => {
		assert(Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs))
		return `(${startMs},${endMs})`
	}).join(';') + ']'
}

const dir = mkdtempSync(join(import.meta.dir, '.proof-'))
try {
	const compile = (file: string) => execFileSync('coqc', ['-q', file], { cwd: dir, encoding: 'utf8' })
	copyFileSync(join(import.meta.dir, 'Union.v'), join(dir, 'Union.v'))
	const assumptions = compile('Union.v')
	assert.equal(assumptions.trim(), Array(3).fill('Closed under the global context').join('\n'))
	console.log('Coq: exact_union, no_double_count and repeat_history are closed')
	const proofs = ['From Coq Require Import List ZArith. Require Import Union. Import ListNotations. Open Scope Z_scope.']
	const expected = cases.map((input, i) => {
		const output = unionIntervals(structuredClone(input))
		proofs.push(`Example replay${i} : union ${literal(input)} = ${literal(output)}. Proof. vm_compute. reflexivity. Qed.`)
		return literal(output)
	})
	// Load isolated copies. A broken import, stale replacement or exception fails the run.
	const service = join(import.meta.dir, '../../service')
	copyFileSync(join(service, 'config.ts'), join(dir, 'config.ts'))
	const source = await Bun.file(join(service, 'aggregation.ts')).text()
	const mutations = [
		['splitOverlap', 'interval.startMs > current.endMs', 'interval.startMs > current.startMs'],
		['bridgeGap', 'interval.startMs > current.endMs', 'interval.startMs > current.endMs + 1'],
		['truncate', 'Math.max(current.endMs, interval.endMs)', 'interval.endMs'],
		['reverseSort', 'left.startMs - right.startMs', 'right.startMs - left.startMs'],
		['keepEmpty', 'interval.endMs > interval.startMs', 'interval.endMs >= interval.startMs'],
		['splitTouching', 'interval.startMs > current.endMs', 'interval.startMs >= current.endMs'],
	] as const
	for (const [name, from, to] of mutations) {
		assert.equal(source.split(from).length, 2)
		const file = join(dir, `${name}.ts`)
		writeFileSync(file, source.replace(from, to))
		const mutant: typeof import('../../service/aggregation.ts') = await import(file)
		const witness = cases.findIndex((input, i) => literal(mutant.unionIntervals(structuredClone(input))) !== expected[i])
		assert.notEqual(witness, -1, `${name} survived`)
		const input = cases[witness]!
		const wrong = literal(mutant.unionIntervals(structuredClone(input)))
		proofs.push(`Example ${name} : union ${literal(input)} <> ${wrong}. Proof. vm_compute. discriminate. Qed.`)
		console.log(`${name} case ${witness}: ${literal(input)} expected ${expected[witness]} got ${wrong}`)
	}
	writeFileSync(join(dir, 'Replay.v'), proofs.join('\n'))
	compile('Replay.v')
	console.log(`Coq checked ${cases.length} implementation results and ${mutations.length} mutation witnesses`)
} finally {
	rmSync(dir, { recursive: true, force: true })
}
await import('./check.ts')
