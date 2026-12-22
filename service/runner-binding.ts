import { createHash } from 'node:crypto'

export function runnerBinding(user: string, origin: string, alias: string): string {
	return createHash('sha256').update(JSON.stringify([user, origin, alias])).digest('hex')
}

export function runnerAliases(contributors: ReadonlyMap<string, string>, hostname: string) {
	return new Map(Array.from(contributors, ([user, alias]) => [runnerBinding(user, `https://${hostname}`, alias), alias]))
}
