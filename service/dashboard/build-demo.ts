import { fileURLToPath } from 'node:url'

const root = new URL('../../', import.meta.url)
const client = await Bun.build({
	entrypoints: [fileURLToPath(new URL('./client.ts', import.meta.url))],
	target: 'browser',
	minify: true,
})
if (!client.success) throw new AggregateError(client.logs, 'Demo client build failed')
const javascript = await client.outputs[0]!.text()
const css = await Bun.file(new URL('./dashboard.css', import.meta.url)).text() + '\n' +
	await Bun.file(new URL('./demo.css', import.meta.url)).text()
const output = new URL('dist/demo/', root)
const bundle = await Bun.build({
	entrypoints: [fileURLToPath(new URL('./demo-netlify.ts', import.meta.url))],
	target: 'node',
	format: 'esm',
	minify: true,
	define: { __DEMO_CSS__: JSON.stringify(css), __DEMO_JAVASCRIPT__: JSON.stringify(javascript) },
})
if (!bundle.success) throw new AggregateError(bundle.logs, 'Demo function build failed')
await Bun.write(new URL('functions/demo.mjs', output), bundle.outputs[0]!)
// A separate Netlify site: publish this directory and use its sibling functions directory.
// Unknown paths still reach our explicit 404, never the production service.
await Bun.write(new URL('public/_redirects', output), '/* /.netlify/functions/demo 200\n')
await Bun.write(new URL('netlify.toml', output), '[build]\n  publish = "public"\n  functions = "functions"\n\n[functions]\n  node_bundler = "esbuild"\n')
console.log(`Demo function: dist/demo/functions/demo.mjs (${bundle.outputs[0]!.size} bytes)`)
console.log(`Embedded assets: CSS ${Buffer.byteLength(css)} bytes; browser JS ${Buffer.byteLength(javascript)} bytes`)
console.log('Netlify publish: dist/demo/public; functions: dist/demo/functions. No environment variables required.')
