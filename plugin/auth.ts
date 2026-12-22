import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const CUKUP_OIDC_AUDIENCE = 'https://cukup.dev'

export function contributorDirectory(): string {
	return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'cukup', 'contributors')
}

export interface TokenProvider {
	getToken(): Promise<string>
	invalidate?(token: string): void
}

export class TokenProviderError extends Error {
	constructor(readonly kind: 'missing' | 'unsafe' | 'mint-failed') {
		super(tokenErrorMessage(kind))
		this.name = 'TokenProviderError'
	}
}

export function createFileTokenProvider(path: string | undefined): TokenProvider {
	return { async getToken() { return validateToken(readCredentialFile(path), 'missing') } }
}

export function readCredentialFile(path: string | undefined): string {
	if (!path || !isAbsolute(path)) throw new TokenProviderError('missing')
	let descriptor: number | undefined
	try {
		descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		const stat = fstatSync(descriptor)
		if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 ||
			(process.getuid && stat.uid !== process.getuid()) || stat.size > 16 * 1_024) {
			throw new TokenProviderError('unsafe')
		}
		return readFileSync(descriptor, 'utf8').trim()
	} catch (error) {
		if (error instanceof TokenProviderError) throw error
		throw new TokenProviderError('missing')
	} finally {
		if (descriptor !== undefined) closeSync(descriptor)
	}
}

type AmpShell = (
	strings: TemplateStringsArray,
	...values: unknown[]
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export function createOidcTokenProvider(shell: AmpShell, timeoutMs = 15_000): TokenProvider {
	let cached: { token: string; until: number } | undefined
	let pending: Promise<string> | undefined
	async function mint() {
		let result: Awaited<ReturnType<AmpShell>>
		const deadline = Promise.withResolvers<never>()
		const timer = setTimeout(() => deadline.reject(), timeoutMs)
		try {
			result = await Promise.race([shell`amp orb id-token --audience ${CUKUP_OIDC_AUDIENCE}`, deadline.promise])
		} catch {
			throw new TokenProviderError('mint-failed')
		} finally {
			clearTimeout(timer)
		}
		if (result.exitCode !== 0) throw new TokenProviderError('mint-failed')
		const token = validateToken(result.stdout.trim(), 'mint-failed')
		// Only the service verifies identity. The local expiry is a cache hint.
		try {
			const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
			if (Number.isSafeInteger(exp)) cached = { token, until: Math.min(exp * 1000 - 60_000, Date.now() + 540_000) }
		} catch { /* Opaque tokens are never reused. */ }
		return token
	}
	return {
		async getToken() {
			if (cached && Date.now() < cached.until) return cached.token
			cached = undefined
			return pending ??= mint().finally(() => { pending = undefined })
		},
		invalidate(token) { if (cached?.token === token) cached = undefined },
	}
}

export function unavailableTokenProvider(): TokenProvider {
	return {
		async getToken() {
			throw new TokenProviderError('missing')
		},
	}
}

function validateToken(token: string, kind: TokenProviderError['kind']): string {
	if (token.length < 32 || token.length > 16 * 1_024 || /\s/.test(token)) {
		throw new TokenProviderError(kind)
	}
	return token
}

function tokenErrorMessage(kind: TokenProviderError['kind']): string {
	switch (kind) {
		case 'missing':
			return 'Cukup credentials are unavailable.'
		case 'unsafe':
			return 'The Cukup token file must be owner-only (0600).'
		case 'mint-failed':
			return 'Amp workload identity minting failed.'
	}
}
