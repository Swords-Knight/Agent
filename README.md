# PDF Insight Agent

A **single-file, zero-dependency** agent that takes a PDF, extracts its text, and returns a **summary + key points** as structured JSON — powered by the **Cloudflare API (Workers AI)**.

It is an *agent*, not a chatbot: one request in, one structured answer out. There is no conversation loop and no UI state — you send a document, the agent runs its pipeline, and it responds with the analysis.

- The entire agent is one file: [`worker.js`](worker.js) (~55 KB, no npm dependencies, no build step, no wrangler config)
- Live demo: <https://pdf-insight-agent-6at2.zai-ai.site> (mirror: <https://pdf-insight-agent-b2n4.zai-ai.site>)

**v1.1.1 — bugfix release (fixes "answers come back in English")**
- `?lang=auto` (the default!) now *really* answers in the document language: the language is detected from the extracted text **before** the AI calls, so the model gets an explicit "write in X" instruction. Previously auto sent no language instruction and llama answered in English even for Persian/Arabic documents.
- thrown agent errors now keep their real HTTP status (422 scanned/no-text, 502 AI failure) instead of collapsing into 500
- `detectLang` distinguishes Persian vs Arabic script
- web UI: `?key=…` / `?lang=…` URL prefill (remembered in localStorage) and the key field marks itself required when the server has `AGENT_KEY` configured

**v1.1.0 — consolidated into a single `worker.js`:**
- model catalog updated (the `llama-3.1/3.2` family was retired on Workers AI → default `@cf/meta/llama-3.3-70b-instruct-fp8-fast` + new fallbacks)
- OpenAI-style model responses (`choices[0].message.content`) now handled
- smarter RTL orientation detection for Persian/Arabic (visual vs logical order, per document)
- optional drag-and-drop web UI served to browsers on `GET /`
- `wrangler.jsonc` removed — all config is baked into the file / deploy command

## How the agent works

```
POST / (PDF bytes)
   |
   1. EXTRACT   zero-dependency PDF text extractor
   |            objects -> streams -> FlateDecode / ASCII85 -> ToUnicode CMaps
   |            -> Tj/TJ text operators -> RTL line reordering (Arabic/Persian)
   |
   2. PLAN      short document  -> single-pass analysis ("direct")
   |            long document   -> chunked map-reduce ("map-reduce")
   |
   3. ANALYZE   Cloudflare Workers AI (llama-3.3-70b-instruct-fp8-fast, with fallbacks)
   |            strict-JSON prompts + self-correction retry + JSON salvage
   |
   4. VALIDATE  schema check, clamp/normalize, language detection
   |
   -> { ok, summary, key_points[], language, stats{...} }
```

Extraction features: page-tree walk with resource inheritance, object streams (`/ObjStm`), compressed streams (`FlateDecode`, `ASCII85Decode`), `ToUnicode` CMaps (2-byte CID fonts), literal/hex strings, UTF-16BE, WinAnsi, kerning-aware `TJ` arrays, and visual-to-logical reordering of Arabic/Persian text (with digit-safe run handling — decided per document by voting, so modern logical-order PDFs are left intact).

## Try the live demo

```bash
curl -X POST "https://pdf-insight-agent-6at2.zai-ai.site/?lang=en" \
  -H "Authorization: Bearer <AGENT_KEY>" \
  -F "file=@document.pdf"
```

The web UI at the same URL lets you drag-and-drop a PDF and pick the answer language (auto / Persian / English / …). The endpoint is protected with an `AGENT_KEY` (send it as `Authorization: Bearer <key>` or `?key=`) so random visitors cannot burn your Workers AI quota.

## Run it locally (Node >= 18)

The same file runs as a plain Node server — no install step:

```bash
CF_ACCOUNT_ID=your_account_id \
CF_API_TOKEN=your_api_token_with_workers_ai \
AGENT_KEY=choose_a_key \
node worker.js
# -> PDF Insight Agent listening on http://localhost:8787

curl -X POST "http://localhost:8787/?lang=fa" \
  -H "Authorization: Bearer choose_a_key" \
  -F "file=@document.pdf"
```

## Deploy on your Cloudflare account

**Option A — Cloudflare API only (recommended, no wrangler):**

Your API token needs **Workers Scripts: Edit** permission (the *Edit Cloudflare Workers* template). A read-only token can list workers and run AI, but cannot upload them.

```bash
ACCOUNT_ID=your_account_id
API_TOKEN=token_with_workers_scripts_edit

curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/pdf-insight-agent" \
  -H "Authorization: Bearer $API_TOKEN" \
  -F 'metadata={"main_module":"worker.js","compatibility_date":"2025-03-01","bindings":[{"type":"ai","name":"AI"}]};type=application/json' \
  -F "worker.js=@worker.js;type=application/javascript+module"

curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/pdf-insight-agent/secrets" \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"AGENT_KEY","text":"your_key","type":"secret_text"}'

# then enable the workers.dev subdomain:
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/pdf-insight-agent/subdomain" \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled":true}'
```

The agent prefers the `AI` binding and falls back to `CF_ACCOUNT_ID` + `CF_API_TOKEN` (Workers AI REST) if the binding is absent, so it also runs on platforms without Workers bindings.

**Option B — wrangler:** create a minimal `wrangler.toml` next to `worker.js`:

```toml
name = "pdf-insight-agent"
main = "worker.js"
compatibility_date = "2025-03-01"

[ai]
binding = "AI"
```

then `npx wrangler secret put AGENT_KEY && npx wrangler deploy`.

## API reference

| Method | Path | Description |
|---|---|---|
| `POST` | `/` | Run the agent. Body: `multipart/form-data` with a `file` field, or raw bytes with `Content-Type: application/pdf`. |
| `GET` | `/` | Agent info + usage (JSON), or the drag-and-drop web UI in a browser. |
| `OPTIONS` | `/` | CORS preflight. |

Query parameters:

| Param | Values | Description |
|---|---|---|
| `lang` | `fa` `en` `ar` `de` `fr` `es` `tr` `auto` | Language of the answer. `auto` (default) = answer in the document language. |
| `max_points` | `3`–`15` | Maximum number of key points (default 10). |
| `model` | any `@cf/...` model | Override the model, e.g. `?model=@cf/openai/gpt-oss-20b`. |

Response example:

```json
{
  "ok": true,
  "summary": "The document describes ...",
  "key_points": ["...", "..."],
  "language": "en",
  "stats": {
    "pages": 12,
    "characters": 30947,
    "chunks": 4,
    "plan": "map-reduce",
    "extraction_mode": "pages",
    "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "elapsed_ms": 10235
  }
}
```

Errors: `400` bad input, `401` wrong `AGENT_KEY`, `413` too large, `422` no extractable text (scanned/encrypted PDFs — OCR is not supported), `502` AI failure.

## Security notes

- Never commit API tokens. On Cloudflare use the `AI` binding or a *secret*; the public deployment in this repo's demo keeps credentials only in server-side environment variables.
- If you deploy without `AGENT_KEY`, the endpoint is open to anyone with the URL — set a key to protect your AI quota.

## License

See [LICENSE](LICENSE).
