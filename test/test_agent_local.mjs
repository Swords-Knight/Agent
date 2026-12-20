// End-to-end test of the agent pipeline WITHOUT deploying to Cloudflare.
// It runs the exact Worker code locally (Node 20+) and replaces the env.AI
// binding with a small adapter that calls the Workers AI REST API directly.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=xxx CLOUDFLARE_ACCOUNT_ID=xxx \
//     node test/test_agent_local.mjs [file.pdf] [fa|en|auto]
import { readFile } from 'node:fs/promises'

const worker = await import('../src/index.js')

const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID
const TOKEN = process.env.CLOUDFLARE_API_TOKEN
const [pdfPath = 'test/sample.pdf', lang = 'fa'] = process.argv.slice(2)

if (!ACCOUNT || !TOKEN) {
  console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN first.')
  process.exit(1)
}

// Adapter that mimics the Workers AI binding (env.AI.run) over the REST API.
const env = {
  AI: {
    async run(model, options) {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/${model}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify(options),
        }
      )
      const data = await res.json()
      if (!data.success) throw new Error(data.errors?.[0]?.message ?? `HTTP ${res.status}`)
      return data.result
    },
  },
}

const bytes = await readFile(pdfPath)
const form = new FormData()
form.append('file', new File([bytes], pdfPath.split('/').pop(), { type: 'application/pdf' }))
form.append('lang', lang)

const request = new Request('http://localhost/api/analyze', { method: 'POST', body: form })
const t0 = Date.now()
const response = await worker.default.fetch(request, env)
const result = await response.json()

console.log('HTTP', response.status, 'in', ((Date.now() - t0) / 1000).toFixed(1), 's')
console.log(JSON.stringify(result, null, 2))
process.exit(response.ok ? 0 : 1)
