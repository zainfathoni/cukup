import { runnerAliases, runnerBinding } from './runner-binding.ts'
import { configuredApiHostname, configuredFleetHostnames, configuredOidcAccounts, defaultServiceDatabasePath, isCanonicalFleetHostname } from './config.ts'
import { ServiceStore } from './store.ts'

function usage(): never {
	console.error(`Usage:
  bun run service:token issue [database]
  bun run service:token issue-runner <amp-user-id> <machine>
  bun run service:token rotate-runner <amp-user-id> <machine> <token-id>
  bun run service:token revoke-runner <token-id>
  bun run service:token list-runners
  bun run service:token rotate <token-id> [database]
  bun run service:token revoke <token-id> [database]
  bun run service:token list [database]`)
	process.exit(2)
}

export function runTokenAdmin(args: string[]): void {
	const [command, identifier, optionalDatabase] = args
	const needsIdentifier = command === 'rotate' || command === 'revoke'
	const database = needsIdentifier ? optionalDatabase : command === 'issue' || command === 'list' ? identifier : undefined
	const aliases = command === 'list-runners' ? runnerAliases(configuredOidcAccounts().contributors, configuredApiHostname()) : undefined
	const store = new ServiceStore(database ?? defaultServiceDatabasePath(), aliases)
	try {
		if (command === 'issue-runner' || command === 'rotate-runner') {
			const [, , machine, replace] = args
			if (!identifier || !machine || !isCanonicalFleetHostname(machine) ||
				(command === 'issue-runner' ? args.length !== 3 : args.length !== 4 || !replace)) usage()
			const fleet = configuredFleetHostnames()
			if (fleet.size && !fleet.has(machine)) throw new Error('Unknown Fleet machine')
			const alias = configuredOidcAccounts().contributors.get(identifier)
			if (!alias) throw new Error('Unknown contributor')
			const origin = `https://${configuredApiHostname()}`
			const issued = store.issueRunner(runnerBinding(identifier, origin, alias), machine, replace)
			console.log(JSON.stringify({ token_id: issued.tokenId, token: issued.token, origin, alias }))
			return
		}
		if (command === 'list-runners' && args.length === 1) {
			console.log(JSON.stringify(store.listRunners()))
			return
		}
		if (command === 'revoke-runner' && identifier && args.length === 2) {
			if (!store.revokeRunner(identifier)) throw new Error('Active runner credential not found')
			console.log(JSON.stringify({ revoked: true }))
			return
		}
		if (command === 'issue' && args.length <= 2) {
			const issued = store.issueBearer()
			console.log(JSON.stringify({ token_id: issued.tokenId, token: issued.token }))
			return
		}
		if (command === 'rotate' && identifier && args.length <= 3) {
			const issued = store.rotateBearer(identifier)
			console.log(JSON.stringify({ token_id: issued.tokenId, token: issued.token }))
			return
		}
		if (command === 'revoke' && identifier && args.length <= 3) {
			if (!store.revokeBearer(identifier)) throw new Error('Active bearer credential not found')
			console.log(JSON.stringify({ revoked: true }))
			return
		}
		if (command === 'list' && args.length <= 2) {
			console.log(JSON.stringify(store.listBearerMetadata()))
			return
		}
		usage()
	} finally {
		store.close()
	}
}

if (import.meta.main) runTokenAdmin(process.argv.slice(2))
