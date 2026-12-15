import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

// The only alternate identity is the retained October 22 security baseline.
const baseline = process.argv[2] === '--legacy-trust-baseline'
const live = process.argv[2] === '--live' || baseline
if (process.argv.length > 2 && (!live || process.argv.length > 3)) {
	throw new Error('Unsupported runtime check mode.')
}
const expectedRevision = baseline
	? '963452075e9d7e2a47a482f297143af5ed4f76c0'
	: '38afee6c84fcf48c0edb2466aa4b27d287a59c30'
const expectedHash = baseline
	? 'b31e380ada17d202c5779a486376a350377480ef338410f25973512e30f69c37'
	: '10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235'
// The live check shares the service's 256 MiB limit. Reuse one buffer for the entire executable.
const digest = createHash('sha256')
const buffer = Buffer.alloc(64 * 1024)
const fd = openSync(process.execPath, 'r')
try {
	for (;;) {
		const bytes = readSync(fd, buffer)
		if (bytes === 0) break
		digest.update(buffer.subarray(0, bytes))
	}
} finally {
	closeSync(fd)
}
const hash = digest.digest('hex')
if (Bun.revision !== expectedRevision || hash !== expectedHash) {
	throw new Error('Runtime identity does not match the fixed pin.')
}

const database = new Database(':memory:')
try {
	if (database.query('SELECT 1 AS ready').values()[0]?.[0] !== 1) {
		throw new Error('Native SQLite check failed.')
	}
} finally {
	database.close()
}

async function verifyRevokedChain(host: string) {
	for (const timeoutMs of [10_000, 25_000, 45_000]) {
		console.log(`Checking revoked chain for ${host} (${timeoutMs} ms limit)`)
		const deadline = AbortSignal.timeout(timeoutMs)
		try {
			await fetch(`https://${host}`, { redirect: 'error', signal: deadline })
		} catch (error) {
			if (error instanceof Error && 'code' in error && error.code === 'CERT_REVOKED') return
			if (deadline.aborted && error === deadline.reason) {
				console.log('Revoked-chain check timed out.')
				continue
			}
			console.log('Revoked-chain check failed without CERT_REVOKED.')
			throw new Error('Unexpected error during revoked-chain check.')
		}
		console.log('Runtime accepted a revoked chain.')
		throw new Error('Runtime accepted a revoked chain.')
	}
	throw new Error('All revoked-chain attempts timed out.')
}

async function verifyValidChain() {
	for (const delay of [0, 2_000, 5_000]) {
		if (delay) await Bun.sleep(delay)
		const response = await fetch('https://example.com', { redirect: 'error', signal: AbortSignal.timeout(15_000) })
		console.log(`Valid TLS control returned HTTP ${response.status}.`)
		await response.body?.cancel()
		if (response.status === 200) return
	}
	throw new Error('Valid TLS control did not return HTTP 200 after three attempts.')
}

const identity = { revision: Bun.revision, sha256: hash, sqlite: true }
if (live) {
	console.log(JSON.stringify(identity))
} else {
	// Publication and preflight test the candidate image on the runner, before any live change.
	for (const host of ['dv-g3b-emudhra.we-have-a-problem.com', 'dv-g3b-aaa-emudhra.we-have-a-problem.com']) {
		await verifyRevokedChain(host)
	}
	await verifyValidChain()
	console.log(JSON.stringify({ ...identity, revokedChainsRejected: 2, controlStatus: 200 }))
}
