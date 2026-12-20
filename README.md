# PDF Insight Agent

A **single-file, zero-dependency** agent that takes a PDF, extracts its text, and returns a **summary + key points** as structured JSON — powered by the **Cloudflare API (Workers AI)**.

It is an *agent*, not a chatbot: one request in, one structured answer out. There is no conversation loop and no UI state — you send a document, the agent runs its pipeline, and it responds with the analysis.

- Live demo: <https://pdf-insight-agent-b2n4.zai-ai.site>
- The entire agent is one file: [`agent.js`](agent.js) (~40 KB, no npm dependencies)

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
   3. ANALYZE   Cloudflare Workers AI (llama-3.1-8b-instruct, with fallbacks)
   |            strict-JSON prompts + self-correction retry + JSON salvage
   |
   4. VALIDATE  schema check, clamp/normalize, language detection
   |
   -> { ok, summary, key_points[], language, stats{...} }
```

Extraction features: page-tree walk with resource inheritance, object streams (`/ObjStm`), compressed streams (`FlateDecode`, `ASCII85Decode`), `ToUnicode` CMaps (2-byte CID fonts), literal/hex strings, UTF-16BE, WinAnsi, kerning-aware `TJ` arrays, and visual-to-logical reordering of Arabic/Persian text (with digit-safe run handling).

## Try the live demo

```bash
curl -X POST "https://pdf-insight-agent-b2n4.zai-ai.site/?lang=en" \
  -H "Authorization: Bearer <AGENT_KEY>" \
  -F "file=@document.pdf"
```

The web UI at the same URL lets you drag-and-drop a PDF and pick the answer language (auto / Persian / English).

## Run it locally (Node >= 18)

The same file runs as a plain Node server — no install step:

```bash
CF_ACCOUNT_ID=your_account_id \
CF_API_TOKEN=your_api_token_with_workers_ai \
AGENT_KEY=choose_a_key \
node agent.js
# -> PDF Insight Agent listening on http://localhost:8787

curl -X POST "http://localhost:8787/?lang=fa" \
  -H "Authorization: Bearer choose_a_key" \
  -F "file=@document.pdf"
```

## Deploy on your Cloudflare account

**Option A — wrangler (recommended):**

```bash
npm create cloudflare@latest -- pdf-insight-agent   # or clone this repo
cd pdf-insight-agent
npx wrangler secret put AGENT_KEY                  # pick any access key
npx wrangler deploy                                 # uses wrangler.jsonc + AI binding
```

`wrangler.jsonc` already wires the `AI` binding (no API token inside the Worker).

**Option B — Cloudflare API only (no wrangler):**

```bash
ACCOUNT_ID=your_account_id
API_TOKEN=token_with_workers_scripts_edit

curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/pdf-insight-agent" \
  -H "Authorization: Bearer $API_TOKEN" \
  -F 'metadata={"main_module":"agent.js","compatibility_date":"2025-03-01","bindings":[{"type":"ai","name":"AI"},{"type":"plain_text","name":"AI_MODEL","text":"@cf/meta/llama-3.1-8b-instruct"}]};type=application/json' \
  -F "agent.js=@agent.js;type=application/javascript+module"

curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/pdf-insight-agent/secrets" \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"AGENT_KEY","text":"your_key","type":"secret_text"}'

# then enable the workers.dev subdomain:
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/scripts/pdf-insight-agent/subdomain" \
  -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json" \
  -d '{"enabled":true}'
```

## API reference

| Method | Path | Description |
|---|---|---|
| `POST` | `/` | Run the agent. Body: `multipart/form-data` with a `file` field, or raw bytes with `Content-Type: application/pdf`. |
| `GET` | `/` | Agent info + usage (JSON). |
| `OPTIONS` | `/` | CORS preflight. |

Query parameters:

| Param | Values | Default |
|---|---|---|
| `lang` | `auto` (document language), `fa`, `en`, `ar`, `de`, `fr`, `es`, `tr` | `auto` |
| `max_points` | 3–15 | 10 |
| `model` | any Workers AI chat model id | `@cf/meta/llama-3.1-8b-instruct` |

Auth (if `AGENT_KEY` is set): `Authorization: Bearer <key>` header, `X-API-Key`, or `?key=`.

Response:

```json
{
  "ok": true,
  "summary": "2-4 sentence executive summary",
  "key_points": ["specific fact 1", "..."],
  "language": "en",
  "stats": {
    "pages": 3, "characters": 10040, "chunks": 2,
    "plan": "map-reduce", "extraction_mode": "pages",
    "model": "@cf/meta/llama-3.1-8b-instruct", "elapsed_ms": 3135
  }
}
```

Errors are structured: `{"ok": false, "error": "..."}` with status 400 (bad input), 401 (bad key), 422 (no extractable text / encrypted), 502 (AI failure).

## Configuration

| Env / binding | Required | Purpose |
|---|---|---|
| `AI` (Workers AI binding) | either this or the two below | preferred AI path on Cloudflare |
| `CF_ACCOUNT_ID` + `CF_API_TOKEN` | fallback | Workers AI REST path (used by the local Node server) |
| `AGENT_KEY` | optional | protects the endpoint |
| `AI_MODEL` | optional | default `@cf/meta/llama-3.1-8b-instruct` |

## Tested

The agent was exercised end-to-end (locally and on the live deployment) with: a standard-font compressed PDF (ReportLab), a CID/TrueType-subset PDF with `ToUnicode` CMaps, a multi-page report, a hand-written PDF exercising `TJ` kerning arrays, a LibreOffice-generated PDF, and a Persian (RTL) PDF — including English and Persian answers via `?lang=`, and the chunked map-reduce path on a long document.

## Limitations

- No OCR: scanned/image-only PDFs return a 422 with a clear message.
- Encrypted PDFs are rejected.
- Text inside Form XObjects referenced via `Do` is not extracted.
- PDF/AI extraction heuristics can lose formatting on very unusual layouts.
- Workers AI free plan includes a daily neuron quota; llama-3.1-8b-instruct uses about 4 neurons per typical request.

## فارسی

این پروژه یک **ایجنت** تک‌فایل و بدون هیچ وابستگی است: فایل PDF را می‌گیرد، متن را استخراج می‌کند و با «Cloudflare Workers AI» خلاصه‌ی متن و نکات کلیدی را به‌صورت JSON برمی‌گرداند. استخراج متن فارسی/عربی (با تصحیح ترتیب راست‌به‌چپ) پشتیبانی می‌شود و با پارامتر `?lang=fa` پاسخ فارسی می‌گیرید.

## License

MIT
