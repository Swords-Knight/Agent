/* ============================================================================
 * PDF Insight Agent — single-file Cloudflare Worker, zero dependencies
 * این فایل: worker.js — کل ایجنت در همین یک فایل (بدون wrangler و بدون npm)
 * ایجنت سبک ابری: یک فایل PDF می‌گیرد، متن را استخراج می‌کند و با Workers AI
 * خلاصه‌ی متن + نکات کلیدی را به‌صورت JSON برمی‌گرداند. (chatbot نیست!)
 *
 * v1.1.1 (bugfix release - fixes "it works in English only"):
 *   - ?lang=auto (the default!) now REALLY answers in the document language:
 *     the document language is detected from the extracted text BEFORE the AI
 *     calls, so the model gets an explicit "write in X" instruction. Previously
 *     auto sent no language instruction and llama answered in English even for
 *     Persian/Arabic documents.
 *   - detectLang now distinguishes Persian from Arabic script and reports both.
 *   - web UI: ?key= / ?lang= URL prefill (stored in localStorage) + the key
 *     field marks itself required when the server has AGENT_KEY configured.
 *
 * v1.1.0 (consolidated into worker.js):
 *   - model catalog updated: llama-3.1/3.2 family was retired on Workers AI
 *     -> default @cf/meta/llama-3.3-70b-instruct-fp8-fast + new fallbacks
 *   - OpenAI-style responses (choices[0].message.content) now handled
 *   - smarter RTL orientation detection (visual vs logical order, per document)
 *   - optional drag-and-drop web UI served to browsers on GET /
 *   - wrangler.jsonc no longer needed: config is baked in / see README
 *
 * Endpoints:
 *   GET  /            -> agent info (JSON) / web UI (browsers)
 *   POST /            -> run the agent on a PDF
 *                        multipart/form-data { file }  OR  raw application/pdf body
 *                        query: ?lang=fa|en|auto   ?max_points=3..15   ?model=@cf/...
 *                        auth (if AGENT_KEY set): Authorization: Bearer <key>  or  ?key=
 *
 * Configuration (Worker bindings / env):
 *   AI            (binding, type "ai")      optional — preferred AI path on Cloudflare
 *   CF_ACCOUNT_ID + CF_API_TOKEN           optional — Workers AI REST fallback
 *   AGENT_KEY                                  optional — protects the endpoint
 *   AI_MODEL                                   optional — default @cf/meta/llama-3.3-70b-instruct-fp8-fast
 *
 * Run locally (Node >= 18):
 *   CF_ACCOUNT_ID=... CF_API_TOKEN=... node worker.js   (serves on http://localhost:8787)
 * ========================================================================== */

const CFG = {
  // Verified against the live Workers AI catalog — llama-3.1/3.2 was retired.
  MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  MODEL_FALLBACKS: ['@cf/mistralai/mistral-small-3.1-24b-instruct', '@cf/zai-org/glm-4.7-flash', '@cf/openai/gpt-oss-20b'],
  MAX_PDF_MB: 20,
  MAX_TEXT_CHARS: 60000,
  CHUNK_CHARS: 9000,
  CHUNK_OVERLAP: 250,
  MAX_POINTS: 10,
  AI_MAX_TOKENS: 1400,
  AI_MAP_TOKENS: 600,
  AI_TIMEOUT_MS: 45000,
};

class AgentError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* -------------------------------------------------------------------------- */
/* Worker entry                                                                */
/* -------------------------------------------------------------------------- */

const worker = {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env);
    } catch (e) {
      // AgentError carries a meaningful HTTP status (422 no text, 502 AI failure,
      // 413/420 limits) - do not flatten everything into a 500.
      return sendJson({ ok: false, error: msg(e) }, e instanceof AgentError ? e.status : 500);
    }
  },
};

export default worker;

async function handle(request, env) {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));
  if (request.method === 'GET') {
    const accept = request.headers.get('accept') || '';
    if (accept.includes('text/html')) return cors(new Response(HOME_HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    return cors(sendJson(info(env), 200));
  }
  if (request.method !== 'POST') {
    return cors(sendJson({ ok: false, error: 'Method not allowed. POST a PDF file.' }, 405));
  }

  if (env && env.AGENT_KEY) {
    const auth = request.headers.get('authorization') || '';
    const key = (auth.replace(/^Bearer\s+/i, '') || request.headers.get('x-api-key') || url.searchParams.get('key') || '').trim();
    if (key !== env.AGENT_KEY) {
      return cors(sendJson({ ok: false, error: 'Unauthorized. Send "Authorization: Bearer <key>" or "?key=<key>".' }, 401));
    }
  }

  const ct = (request.headers.get('content-type') || '').toLowerCase();
  let bytes;
  if (ct.includes('multipart/form-data')) {
    let file = null;
    try {
      const form = await request.formData();
      file = form.get('file') || form.get('pdf');
      if (!file || typeof file === 'string') {
        for (const v of form.values()) if (v && typeof v === 'object' && typeof v.arrayBuffer === 'function') { file = v; break; }
      }
    } catch (e) {
      return sendJson({ ok: false, error: 'Could not parse multipart form data: ' + msg(e) }, 400);
    }
    if (!file) return sendJson({ ok: false, error: 'multipart/form-data must contain a "file" field with the PDF.' }, 400);
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    bytes = new Uint8Array(await request.arrayBuffer());
  }

  if (!bytes || bytes.length < 200) return sendJson({ ok: false, error: 'PDF file is missing or too small.' }, 400);
  if (bytes.length > CFG.MAX_PDF_MB * 1024 * 1024) {
    return sendJson({ ok: false, error: 'PDF is too large (max ' + CFG.MAX_PDF_MB + ' MB).' }, 400);
  }
  const head = latin1(bytes.subarray(0, 1024));
  const pdfIdx = head.indexOf('%PDF-');
  if (pdfIdx < 0 || pdfIdx > 512) {
    return sendJson({ ok: false, error: 'This is not a PDF file (no %PDF- header found).' }, 400);
  }

  const opts = {
    lang: (url.searchParams.get('lang') || 'auto').toLowerCase(),
    maxPoints: clampInt(url.searchParams.get('max_points'), 3, 15, CFG.MAX_POINTS),
    model: url.searchParams.get('model') || (env && env.AI_MODEL) || CFG.MODEL,
  };

  const t0 = Date.now();
  const result = await runAgent(bytes, opts, env);
  result.stats.elapsed_ms = Date.now() - t0;
  return cors(sendJson(result, 200));
}

/* -------------------------------------------------------------------------- */
/* Agent pipeline: extract -> plan -> analyze -> validate                      */
/* -------------------------------------------------------------------------- */

async function runAgent(bytes, opts, env) {
  const doc = await extractPdfText(bytes);
  let text = doc.text;
  if (text.length > CFG.MAX_TEXT_CHARS) text = text.slice(0, CFG.MAX_TEXT_CHARS);

  // Resolve "auto" into a concrete language BEFORE the AI calls. Without an
  // explicit instruction the model answers in English even for Persian docs.
  let lang = opts.lang;
  if (!lang || lang === 'auto') {
    lang = detectLang(text.slice(0, 5000));
    if (!lang || lang === 'unknown') lang = 'en';
  }
  const eff = { ...opts, lang };

  const chunks = text.length > CFG.CHUNK_CHARS ? chunkText(text, CFG.CHUNK_CHARS, CFG.CHUNK_OVERLAP) : [text];
  const r = chunks.length > 1
    ? await analyzeMapReduce(chunks, eff, env)
    : await analyzeDirect(text, eff, env);

  const summary = String(r.parsed.summary || '').trim();
  const rawPoints = r.parsed.key_points || r.parsed.keyPoints || r.parsed.points || [];
  let points = (Array.isArray(rawPoints) ? rawPoints : [])
    .map((p) => (typeof p === 'string' ? p : (p && typeof p === 'object' && typeof p.point === 'string' ? p.point : '')))
    .map((p) => p.trim())
    .filter((p) => p.length > 1);
  if (points.length > opts.maxPoints) points = points.slice(0, opts.maxPoints);
  if (!summary || !points.length) throw new AgentError(502, 'The AI returned an unusable result.');

  return {
    ok: true,
    summary,
    key_points: points,
    language: typeof r.parsed.language === 'string' ? r.parsed.language.trim() : detectLang(summary + ' ' + points.join(' ')),
    stats: {
      pages: doc.pageCount,
      characters: text.length,
      chunks: chunks.length,
      plan: chunks.length > 1 ? 'map-reduce' : 'direct',
      extraction_mode: doc.mode,
      model: r.model,
      elapsed_ms: 0,
    },
  };
}

async function analyzeDirect(text, opts, env) {
  const r = await aiJson(env, SYSTEM_PROMPT, directPrompt(text, opts), CFG.AI_MAX_TOKENS, opts.model);
  return { parsed: r.parsed, model: r.model };
}

async function analyzeMapReduce(chunks, opts, env) {
  const collected = [];
  let modelUsed = opts.model;
  for (let i = 0; i < chunks.length; i++) {
    try {
      const r = await aiJson(env, SYSTEM_PROMPT, mapPrompt(chunks[i], i + 1, chunks.length, opts), CFG.AI_MAP_TOKENS, opts.model);
      modelUsed = r.model;
      const pts = Array.isArray(r.parsed.key_points) ? r.parsed.key_points : [];
      for (const p of pts) if (typeof p === 'string' && p.trim()) collected.push(p.trim());
    } catch (e) { /* skip a failed chunk, keep going */ }
  }
  if (!collected.length) throw new AgentError(502, 'AI analysis failed on all document chunks.');
  const r = await aiJson(env, SYSTEM_PROMPT, reducePrompt(collected, opts), CFG.AI_MAX_TOKENS, opts.model);
  return { parsed: r.parsed, model: r.model };
}

/* -------------------------------------------------------------------------- */
/* Prompts                                                                     */
/* -------------------------------------------------------------------------- */

const SYSTEM_PROMPT =
  'You are "PDF Insight Agent", an expert document analyst. ' +
  'You always reply with exactly one valid JSON object and nothing else - no markdown fences, no commentary.';

function langRule(lang) {
  if (!lang || lang === 'auto') return '';
  const names = { fa: 'Persian (Farsi)', en: 'English', ar: 'Arabic', de: 'German', fr: 'French', es: 'Spanish', tr: 'Turkish' };
  return '\n- Write "summary" and every item of "key_points" in ' + (names[lang] || lang) + '.';
}

function directPrompt(text, opts) {
  return 'Analyze the text of a PDF document below.\n\n' +
    'Respond with ONLY this JSON object:\n' +
    '{"summary":"...","key_points":["...","..."],"language":"<ISO 639-1 code of the document language>"}\n\n' +
    'Rules:\n' +
    '- "summary": 2-4 dense sentences saying what the document is about and its most important conclusions or numbers.\n' +
    '- "key_points": up to ' + opts.maxPoints + ' specific, informative points (each under 25 words): facts, findings, figures, decisions or recommendations.\n' +
    '- "language": the 2-letter code of the document\'s own language (e.g. "en", "fa").' + langRule(opts.lang) +
    '\n\nDOCUMENT TEXT:\n"""\n' + text + '\n"""';
}

function mapPrompt(chunk, idx, total, opts) {
  return 'Below is part ' + idx + ' of ' + total + ' of a longer PDF document.\n\n' +
    'List the essential facts, findings, figures and key points that appear in THIS part only.\n' +
    'Respond with ONLY this JSON object: {"key_points":["...","..."]}\n' +
    'Rules: 3-6 points, each under 22 words, phrased in the document\'s language.' + langRule(opts.lang) +
    '\n\nPART ' + idx + '/' + total + ':\n"""\n' + chunk + '\n"""';
}

function reducePrompt(points, opts) {
  return 'A PDF document was split into parts; key points were extracted from each part (listed below). ' +
    'Synthesize them into a final analysis of the whole document.\n\n' +
    'Respond with ONLY this JSON object:\n' +
    '{"summary":"...","key_points":["...","..."],"language":"<ISO 639-1 code>"}\n' +
    'Rules:\n' +
    '- "summary": 2-4 dense sentences for the WHOLE document (most important findings and numbers).\n' +
    '- "key_points": the ' + opts.maxPoints + ' most important, specific, non-duplicate points (each under 25 words).\n' +
    '- "language": the document\'s language code.' + langRule(opts.lang) +
    '\n\nEXTRACTED KEY POINTS:\n' + points.map((p) => '- ' + p).join('\n');
}

/* -------------------------------------------------------------------------- */
/* Workers AI access (binding preferred, REST fallback, model fallback)        */
/* -------------------------------------------------------------------------- */

async function callAI(env, { system, user, maxTokens, model }) {
  const errors = [];
  const models = [model || CFG.MODEL];
  for (const fb of CFG.MODEL_FALLBACKS) if (!models.includes(fb)) models.push(fb);
  for (const m of models) {
    try {
      const text = await runModel(env, m, system, user, maxTokens);
      if (text && text.trim()) return { text: text.trim(), model: m };
      errors.push(m + ': empty response');
    } catch (e) {
      const m2 = msg(e);
      errors.push(m + ': ' + m2);
      if (/\b(401|403)\b|authoriz|forbidden|credential/i.test(m2)) break; // auth error: other models won't help
    }
  }
  throw new AgentError(502, 'AI call failed - ' + errors.join(' | '));
}

async function runModel(env, model, system, user, maxTokens) {
  const payload = {
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    max_tokens: maxTokens,
    temperature: 0.2,
  };
  if (env && env.AI && typeof env.AI.run === 'function') {
    const r = await env.AI.run(model, payload);
    return normalizeAiOutput(pickModelText(r));
  }
  if (!env || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
    throw new AgentError(500, 'No AI access configured: provide an "AI" binding or CF_ACCOUNT_ID + CF_API_TOKEN.');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CFG.AI_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/accounts/' + env.CF_ACCOUNT_ID + '/ai/run/' + model, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.CF_API_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      const em = (data && data.errors && data.errors[0] && (data.errors[0].message || data.errors[0].code)) || ('HTTP ' + res.status);
      throw new Error(String(em));
    }
    return normalizeAiOutput(data.result ? pickModelText(data.result) : null);
  } finally {
    clearTimeout(timer);
  }
}

/* Workers AI results come in several shapes depending on model generation:
 * plain string, {response}, {text}, or OpenAI-style {choices:[{message:{content}}]} */
function pickModelText(r) {
  if (r == null) return null;
  if (typeof r === 'string') return r;
  if (typeof r.response === 'string') return r.response;
  if (typeof r.text === 'string') return r.text;
  if (Array.isArray(r.choices) && r.choices[0]) {
    const c = r.choices[0];
    if (c.message && typeof c.message.content === 'string') return c.message.content;
    if (typeof c.text === 'string') return c.text;
  }
  return null;
}

/* Workers AI sometimes returns the model output as a pre-parsed object
 * (when the output is valid JSON) instead of a string. Normalize to text. */
function normalizeAiOutput(out) {
  if (typeof out === 'string') return out;
  if (out && typeof out === 'object') return JSON.stringify(out);
  return '';
}

async function aiJson(env, system, user, maxTokens, model) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await callAI(env, {
      system,
      user: attempt === 0 ? user : user + '\n\nREMINDER: your previous reply was not valid JSON. Reply again with ONLY the raw JSON object - no fences, no commentary.',
      maxTokens,
      model,
    });
    const parsed = extractJsonObject(r.text);
    if (parsed) return { parsed, model: r.model };
    lastErr = new AgentError(502, 'Model did not return valid JSON (got: ' + r.text.slice(0, 100) + ')');
  }
  throw lastErr;
}

function extractJsonObject(text) {
  if (!text) return null;
  if (typeof text === 'object') return text; // pre-parsed object from the AI gateway
  let t = String(text).trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  t = t.slice(a, b + 1);
  const attempts = [
    t,
    t.replace(/,\s*([}\]])/g, '$1'),                    // trailing commas
    salvageJsonStrings(t),                              // raw newlines inside string values
    salvageJsonStrings(t).replace(/,\s*([}\]])/g, '$1'),
  ];
  for (const cand of attempts) {
    try { return JSON.parse(cand); } catch (e) { /* try next */ }
  }
  return null;
}

/* Re-escape raw control characters that appear INSIDE string literals
 * (llama often emits literal newlines inside JSON string values). */
function salvageJsonStrings(t) {
  let out = '';
  let inStr = false;
  for (let k = 0; k < t.length; k++) {
    const c = t[k];
    if (!inStr) {
      if (c === '"') inStr = true;
      out += c;
    } else if (c === '\\' && k + 1 < t.length) {
      out += c + t[k + 1];
      k++;
    } else if (c === '"') {
      inStr = false;
      out += c;
    } else if (c === '\n') {
      out += '\\n';
    } else if (c === '\r') {
      out += '\\r';
    } else if (c === '\t') {
      out += '\\t';
    } else {
      out += c;
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Zero-dependency PDF text extraction                                         */
/* Supports: xref-less object scan, ObjStm, FlateDecode, ToUnicode CMaps,      */
/* Tj / TJ / ' / " operators, literal+hex strings, UTF-16BE, WinAnsi.          */
/* -------------------------------------------------------------------------- */

async function extractPdfText(bytes) {
  const s = latin1(bytes);
  checkEncrypted(s);
  const objects = await loadObjects(bytes, s);
  const pages = collectPages(objects);

  const pageTexts = [];
  for (const p of pages) {
    const fonts = buildFonts(objects, p.resources);
    let text = '';
    const items = p.dict.Contents ? (p.dict.Contents.t === 'arr' ? p.dict.Contents.v : [p.dict.Contents]) : [];
    for (const it of items) {
      const o = it && it.t === 'ref' ? objects.get(it.ref) : null;
      if (o && o.streamText) {
        text += '\n' + extractTextFromContent(o.streamText, (name) => fonts[name] || null);
      }
    }
    pageTexts.push(cleanText(text));
  }

  let all = normalizeRtl(cleanText(pageTexts.join('\n\n')));
  let mode = 'pages';
  if (usefulChars(all) < 40) {
    // Fallback: brute-force every stream that looks like a content stream.
    const parts = [];
    for (const o of objects.values()) {
      if (o.streamText && /\bBT\b/.test(o.streamText)) {
        parts.push(extractTextFromContent(o.streamText, () => null));
      }
    }
    const alt = normalizeRtl(cleanText(parts.join('\n')));
    if (usefulChars(alt) > usefulChars(all)) { all = alt; mode = 'streams'; }
  }
  if (usefulChars(all) < 40) {
    throw new AgentError(422, 'No extractable text found. The PDF may be scanned (image-only), encrypted, or use an unsupported encoding. OCR is not supported by this lightweight agent.');
  }
  return { text: all, pageCount: pages.length || 1, mode };
}

function latin1(bytes) {
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return out;
}

async function inflate(bytes) {
  try { return await inflateWith('deflate', bytes); }
  catch (e) { return await inflateWith('deflate-raw', bytes); }
}

async function decodeStreamChain(filters, data) {
  for (const f of filters) {
    if (f === 'FlateDecode') data = await inflate(data);
    else if (f === 'ASCII85Decode') data = ascii85Decode(data);
    else throw new AgentError(422, 'unsupported stream filter: ' + f);
  }
  return data;
}

function ascii85Decode(bytes) {
  let s = latin1(bytes);
  if (s.startsWith('<~')) s = s.slice(2);
  const tilde = s.indexOf('~');
  if (tilde !== -1) s = s.slice(0, tilde);
  s = s.replace(/\s+/g, '');
  const out = [];
  let group = [];
  for (let k = 0; k < s.length; k++) {
    const ch = s[k];
    if (ch === 'z' && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    if (ch < '!' || ch > 'u') continue; // ignore stray bytes
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      const val = group[0] * 52200625 + group[1] * 614125 + group[2] * 7225 + group[3] * 85 + group[4];
      out.push(Math.floor(val / 16777216), Math.floor(val / 65536) % 256, Math.floor(val / 256) % 256, val % 256);
      group = [];
    }
  }
  if (group.length) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    const val = group[0] * 52200625 + group[1] * 614125 + group[2] * 7225 + group[3] * 85 + group[4];
    const full = [Math.floor(val / 16777216), Math.floor(val / 65536) % 256, Math.floor(val / 256) % 256, val % 256];
    for (let k = 0; k < n - 1; k++) out.push(full[k]);
  }
  return new Uint8Array(out);
}

async function inflateWith(kind, bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(kind));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

function checkEncrypted(s) {
  let idx = 0;
  while ((idx = s.indexOf('trailer', idx)) !== -1) {
    const p = skipWs(s, idx + 7);
    if (s.startsWith('<<', p)) {
      try {
        const [d] = parseDict(s, p);
        if (d && d.Encrypt) throw new AgentError(422, 'The PDF is encrypted; this agent cannot decrypt it.');
      } catch (e) {
        if (e instanceof AgentError) throw e;
      }
    }
    idx += 7;
  }
}

async function loadObjects(bytes, s) {
  const objects = new Map();
  const found = [];
  const re = /(?:^|[^0-9])(\d{1,9})\s+(\d{1,3})\s+obj\b/g;
  let m;
  while ((m = re.exec(s))) found.push({ num: m[1], gen: m[2], body: m.index + m[0].length });

  for (const f of found) {
    try {
      const p = skipWs(s, f.body);
      if (s.startsWith('<<', p)) {
        const [dict, after] = parseDict(s, p);
        let q = skipWs(s, after);
        if (s.startsWith('stream', q)) {
          q += 6;
          if (s[q] === '\r') q++;
          if (s[q] === '\n') q++;
          let end = s.indexOf('endstream', q);
          if (end === -1) end = s.length;
          let trimmedEnd = end;
          while (trimmedEnd > q && (s[trimmedEnd - 1] === '\n' || s[trimmedEnd - 1] === '\r')) trimmedEnd--;
          objects.set(f.num + ' ' + f.gen, {
            dict, value: { t: 'dict', v: dict },
            streamText: null, hasStream: true, dataStart: q, dataEnd: trimmedEnd,
          });
        } else {
          objects.set(f.num + ' ' + f.gen, { dict, value: { t: 'dict', v: dict }, streamText: null, hasStream: false });
        }
      } else {
        const [v] = parseValue(s, p);
        objects.set(f.num + ' ' + f.gen, {
          dict: (v && v.t === 'dict') ? v.v : null, value: v, streamText: null, hasStream: false,
        });
      }
    } catch (e) { /* skip malformed object */ }
  }

  // Pass 2: decompress interesting streams, expand object streams.
  for (const o of objects.values()) {
    if (!o.hasStream || !o.dict) continue;
    const t = isName(o.dict.Type);
    if (o.dict.Length1 || o.dict.Length2 || o.dict.Length3) continue;    // embedded font programs
    if (t && t !== 'ObjStm') continue;                                   // XRef / Metadata / XObject ...
    const filters = filterNames(o.dict);
    let start = o.dataStart, end = o.dataEnd;
    const L = resolveLength(objects, o.dict);
    if (L !== null && Number.isFinite(L) && L >= 0 && start + L <= s.length) {
      let q = start + L;
      while (q < s.length && (s[q] === '\n' || s[q] === '\r' || s[q] === ' ' || s[q] === '\t')) q++;
      if (s.startsWith('endstream', q) || end >= s.length - 16) end = start + L;
    }
    let data = bytes.subarray(start, end);
    if (filters) {
      try { data = await decodeStreamChain(filters, data); } catch (e) { continue; }
    }
    o.streamText = latin1(data);
    if (t === 'ObjStm') { try { expandObjStm(o, objects); } catch (e) { /* ignore */ } }
  }
  return objects;
}

function expandObjStm(o, objects) {
  const text = o.streamText;
  const n = intVal(o.dict && o.dict.N);
  const first = intVal(o.dict && o.dict.First);
  if (!text || !n || first === null) return;
  const header = text.slice(0, first);
  const nums = header.match(/\d+/g) || [];
  if (nums.length < 2 * n) return;
  let pos = first;
  for (let k = 0; k < n; k++) {
    const [v, ni] = parseValue(text, pos);
    if (v === undefined || ni <= pos) break;
    const key = nums[2 * k] + ' 0';
    if (!objects.has(key)) {
      objects.set(key, { dict: (v && v.t === 'dict') ? v.v : null, value: v, streamText: null, hasStream: false });
    }
    pos = ni;
  }
}

function collectPages(objects) {
  let catalog = null;
  for (const o of objects.values()) {
    if (o.dict && isName(o.dict.Type) === 'Catalog') { catalog = o.dict; break; }
  }
  const pages = [];
  const seen = new Set();
  const getDict = (v) => {
    if (!v) return null;
    if (v.t === 'dict') return v.v;
    if (v.t === 'ref') { const o = objects.get(v.ref); return o ? o.dict : null; }
    return null;
  };
  const walk = (val, inheritedRes) => {
    if (!val || typeof val !== 'object') return;
    const d = getDict(val);
    if (!d) return;
    const t = isName(d.Type);
    const res = d.Resources ? d.Resources : inheritedRes;
    if (t === 'Page' && !seen.has(d)) {
      seen.add(d);
      pages.push({ dict: d, resources: res });
      return;
    }
    if (t === 'Pages' && d.Kids && d.Kids.t === 'arr') {
      for (const kid of d.Kids.v) walk(kid, res);
    }
  };
  if (catalog && catalog.Pages) walk(catalog.Pages, undefined);
  if (!pages.length) {
    for (const o of objects.values()) {
      if (o.dict && isName(o.dict.Type) === 'Page') pages.push({ dict: o.dict, resources: o.dict.Resources });
    }
  }
  return pages;
}

function buildFonts(objects, resourcesVal) {
  const fonts = {};
  if (!resourcesVal) return fonts;
  const rd = getDictVal(objects, resourcesVal);
  if (!rd || !rd.Font) return fonts;
  const fd = getDictVal(objects, rd.Font);
  if (!fd) return fonts;
  for (const [k, v] of Object.entries(fd)) {
    const fdict = getDictVal(objects, v);
    if (!fdict) continue;
    let cmap = null;
    if (fdict.ToUnicode && fdict.ToUnicode.t === 'ref') {
      const tuObj = objects.get(fdict.ToUnicode.ref);
      const tuText = tuObj ? tuObj.streamText : null;
      if (tuText && /beginbf(char|range)/.test(tuText)) cmap = parseCMap(tuText);
    }
    fonts[k] = { cmap };
  }
  return fonts;
}

function parseCMap(text) {
  const map = new Map();
  let maxCode = 0;
  const add = (code, str) => { if (code > maxCode) maxCode = code; map.set(code, str); };
  let m;
  const bfc = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((m = bfc.exec(text))) {
    const pr = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let p;
    while ((p = pr.exec(m[1]))) add(parseInt(p[1], 16), hexToUnicode(p[2]));
  }
  const bfr = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfr.exec(text))) {
    const rr = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g;
    let p;
    while ((p = rr.exec(m[1]))) {
      const lo = parseInt(p[1], 16), hi = parseInt(p[2], 16);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo || hi - lo > 65535) continue;
      if (p[3] !== undefined) {
        const base = parseInt(p[3], 16);
        if (!Number.isFinite(base)) continue;
        for (let c = lo; c <= hi; c++) add(c, String.fromCharCode(base + (c - lo)));
      } else if (p[4]) {
        const items = p[4].match(/<([0-9A-Fa-f]+)>/g) || [];
        for (let k = 0; k < items.length && lo + k <= hi; k++) add(lo + k, hexToUnicode(items[k].slice(1, -1)));
      }
    }
  }
  return map.size ? { map, size: map.size, maxCode } : null;
}

function hexToUnicode(h) {
  const units = [];
  for (let k = 0; k + 3 < h.length; k += 4) units.push(parseInt(h.slice(k, k + 4), 16));
  if (!units.length && h.length >= 2) units.push(parseInt(h.slice(0, 2), 16));
  let out = '';
  for (let k = 0; k < units.length; k++) {
    const u = units[k];
    if (u >= 0xD800 && u <= 0xDBFF && k + 1 < units.length) { out += String.fromCharCode(u, units[k + 1]); k++; }
    else out += String.fromCharCode(u);
  }
  return out;
}

/* --- content stream interpreter --- */

function extractTextFromContent(content, fontFor) {
  const st = [];
  let curFontName = null;
  let out = '';
  const n = content.length;
  let i = 0;
  const fontCache = {};
  const font = () => {
    if (!(curFontName in fontCache)) fontCache[curFontName] = fontFor ? fontFor(curFontName) : null;
    return fontCache[curFontName];
  };
  const nl = () => { if (out && out.charCodeAt(out.length - 1) !== 10) out += '\n'; };
  const sp = () => { if (out && !/\s$/.test(out)) out += ' '; };
  const show = (raw) => { out += decodeText(font(), raw); };

  while (i < n) {
    const c = content[i];
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\x00') { i++; continue; }
    if (c === '%') { while (i < n && content[i] !== '\n' && content[i] !== '\r') i++; continue; }
    if (c === '(') { const r = readLiteralString(content, i); st.push(r.v); i = r.i; continue; }
    if (c === '<') {
      if (content[i + 1] === '<') { i = skipDictToken(content, i); st.push({ t: 'nulldict' }); continue; }
      const r = readHexString(content, i); st.push(r.v); i = r.i; continue;
    }
    if (c === '[') { const r = readContentArray(content, i); st.push(r.v); i = r.i; continue; }
    if (c === '/') { const r = readNameToken(content, i); st.push(r.v); i = r.i; continue; }
    if ((c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.') {
      const mm = /^[-+]?(\d+\.?\d*|\.\d+)/.exec(content.slice(i, i + 32));
      if (mm) { st.push(parseFloat(mm[0])); i += mm[0].length; } else i++;
      continue;
    }
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c === "'" || c === '"') {
      let j = i;
      while (j < n && /[A-Za-z0-9'"*]/.test(content[j])) j++;
      const op = content.slice(i, j);
      i = j;
      if (op === 'Tj') { const v = st[st.length - 1]; if (typeof v === 'string') show(v); }
      else if (op === 'TJ') {
        const v = st[st.length - 1];
        if (Array.isArray(v)) {
          for (const e of v) {
            if (typeof e === 'string') show(e);
            else if (typeof e === 'number' && e <= -150) sp();
          }
        }
      }
      else if (op === "'" || op === '"') { nl(); const v = st[st.length - 1]; if (typeof v === 'string') show(v); }
      else if (op === 'Tf') { const a = st[st.length - 2]; if (a && a.t === 'name') curFontName = a.v; }
      else if (op === 'Td' || op === 'TD') {
        const ty = st[st.length - 1], tx = st[st.length - 2];
        if (typeof ty === 'number' && typeof tx === 'number') {
          if (Math.abs(ty) > 0.8) nl();
          else if (Math.abs(tx) > 1.2) sp();
        } else nl();
      }
      else if (op === 'T*' || op === 'BT' || op === 'ET') { nl(); }
      else if (op === 'BI') { const ei = content.indexOf('EI', i); i = ei === -1 ? n : ei + 2; }
      st.length = 0;
      continue;
    }
    i++;
  }
  return out;
}

function readLiteralString(s, i) {
  i++;
  let out = '';
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      const d = s[i + 1];
      if (d === undefined) break;
      if (d === 'n') { out += '\n'; i += 2; }
      else if (d === 'r') { out += '\r'; i += 2; }
      else if (d === 't') { out += '\t'; i += 2; }
      else if (d === 'b') { out += '\b'; i += 2; }
      else if (d === 'f') { out += '\f'; i += 2; }
      else if (d >= '0' && d <= '7') {
        let oct = '';
        let j = i + 1;
        while (j < s.length && oct.length < 3 && s[j] >= '0' && s[j] <= '7') { oct += s[j]; j++; }
        out += String.fromCharCode(parseInt(oct, 8));
        i = j;
      }
      else if (d === '\r') { i += (s[i + 2] === '\n') ? 3 : 2; }
      else if (d === '\n') { i += 2; }
      else { out += d; i += 2; }
    } else if (c === '(') { depth++; out += c; i++; }
    else if (c === ')') { depth--; if (depth === 0) { i++; break; } out += c; i++; }
    else { out += c; i++; }
  }
  return { v: out, i };
}

function readHexString(s, i) {
  i++;
  let hex = '';
  while (i < s.length) {
    const c = s[i];
    if (c === '>') { i++; break; }
    if (/[0-9A-Fa-f]/.test(c)) hex += c;
    i++;
  }
  if (hex.length % 2) hex += '0';
  let out = '';
  for (let k = 0; k < hex.length; k += 2) out += String.fromCharCode(parseInt(hex.slice(k, k + 2), 16));
  return { v: out, i };
}

function readNameToken(s, i) {
  i++; // skip '/'
  let j = i;
  while (j < s.length && !' \t\r\n\x00\f\v<>[]{}/()%'.includes(s[j])) j++;
  return { v: { t: 'name', v: s.slice(i, j) }, i: j };
}

function readContentArray(s, i) {
  i++;
  const out = [];
  let guard = 0;
  while (i < s.length && guard++ < 200000) {
    const c = s[i];
    if (c === ']') return { v: out, i: i + 1 };
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\x00') { i++; continue; }
    if (c === '(') { const r = readLiteralString(s, i); out.push(r.v); i = r.i; continue; }
    if (c === '<') {
      if (s[i + 1] === '<') { i = skipDictToken(s, i); continue; }
      const r = readHexString(s, i); out.push(r.v); i = r.i; continue;
    }
    if (c === '/') { const r = readNameToken(s, i); out.push(r.v); i = r.i; continue; }
    if (c === '[') { const r = readContentArray(s, i); out.push(r.v); i = r.i; continue; }
    if ((c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.') {
      const mm = /^[-+]?(\d+\.?\d*|\.\d+)/.exec(s.slice(i, i + 32));
      if (mm) { out.push(parseFloat(mm[0])); i += mm[0].length; } else i++;
      continue;
    }
    i++;
  }
  return { v: out, i };
}

function skipDictToken(s, i) {
  let depth = 0;
  while (i < s.length) {
    if (s[i] === '<' && s[i + 1] === '<') { depth++; i += 2; }
    else if (s[i] === '>' && s[i + 1] === '>') { depth--; i += 2; if (depth <= 0) return i; }
    else i++;
  }
  return i;
}

/* --- string decoding (per current font) --- */

function decodeText(font, raw) {
  if (!raw) return '';
  if (raw.length >= 2 && raw.charCodeAt(0) === 0xFE && raw.charCodeAt(1) === 0xFF) {
    return utf16be(raw.slice(2));
  }
  const cmap = font && font.cmap;
  if (cmap && cmap.size > 0) {
    const main = cmap.maxCode > 255 ? 2 : 1;
    let best = null, bestHit = 0;
    for (const bpc of [main, main === 2 ? 1 : 2]) {
      const r = decodeViaMap(cmap, raw, bpc);
      if (r.hit > bestHit) { bestHit = r.hit; best = r.text; }
    }
    if (best !== null && bestHit >= 0.34) return best;
  }
  return winAnsiDecode(raw);
}

function decodeViaMap(cmap, raw, bpc) {
  let out = '', hit = 0, total = 0;
  for (let k = 0; k + bpc <= raw.length; k += bpc) {
    const code = (bpc === 2) ? ((raw.charCodeAt(k) << 8) | raw.charCodeAt(k + 1)) : raw.charCodeAt(k);
    total++;
    const m = cmap.map.get(code);
    if (m !== undefined) { out += m; hit++; }
  }
  return { text: out, hit: total ? hit / total : 0 };
}

function utf16be(s) {
  let out = '';
  for (let k = 0; k + 1 < s.length; k += 2) {
    out += String.fromCharCode((s.charCodeAt(k) << 8) | s.charCodeAt(k + 1));
  }
  return out;
}

const WINANSI = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026', 0x86: '\u2020',
  0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160', 0x8B: '\u2039', 0x8C: '\u0152',
  0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022',
  0x96: '\u2013', 0x97: '\u2014', 0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A',
  0x9C: '\u0153', 0x9E: '\u017E', 0x9F: '\u0178',
};

function winAnsiDecode(raw) {
  let out = '';
  for (let k = 0; k < raw.length; k++) {
    const code = raw.charCodeAt(k);
    if ((code >= 0x20 && code <= 0x7E) || (code >= 0xA0 && code <= 0xFF)) out += raw[k];
    else if (WINANSI[code]) out += WINANSI[code];
    else if (code === 0x0A || code === 0x0D || code === 0x09) out += ' ';
  }
  return out;
}

/* --- PDF low-level parser (dicts, refs, values) --- */

function parseDict(s, i) {
  const o = {};
  i += 2;
  i = skipWs(s, i);
  let guard = 0;
  while (i < s.length && guard++ < 100000) {
    if (s.startsWith('>>', i)) return [o, i + 2];
    if (s[i] === '/') {
      i++;
      let j = i;
      while (j < s.length && !' \t\r\n\x00\f\v<>[]{}/()%'.includes(s[j])) j++;
      const key = s.slice(i, j);
      i = skipWs(s, j);
      const [v, ni] = parseValue(s, i);
      if (v !== undefined) o[key] = v;
      i = skipWs(s, ni);
    } else {
      i++;
    }
  }
  return [o, i];
}

function parseValue(s, i) {
  i = skipWs(s, i);
  if (i >= s.length) return [undefined, i];
  const c = s[i];
  if (c === '<' && s[i + 1] === '<') { const [d, ni] = parseDict(s, i); return [{ t: 'dict', v: d }, ni]; }
  if (c === '<') { const r = readHexString(s, i); return [{ t: 'str', v: r.v }, r.i]; }
  if (c === '(') { const r = readLiteralString(s, i); return [{ t: 'str', v: r.v }, r.i]; }
  if (c === '[') {
    const r = readValueArray(s, i);
    return [{ t: 'arr', v: r.v }, r.i];
  }
  if (c === '/') {
    const r = readNameToken(s, i);
    return [r.v, r.i];
  }
  if ((c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.') {
    return readNumberOrRef(s, i);
  }
  if (/[A-Za-z]/.test(c)) {
    let j = i;
    while (j < s.length && /[A-Za-z]/.test(s[j])) j++;
    return [{ t: 'kw', v: s.slice(i, j) }, j];
  }
  return [undefined, i + 1];
}

function readValueArray(s, i) {
  i++;
  const out = [];
  let guard = 0;
  while (i < s.length && guard++ < 200000) {
    i = skipWs(s, i); // skip whitespace HERE so the ']' below is never stepped over
    if (i >= s.length) break;
    if (s[i] === ']') return { v: out, i: i + 1 };
    const [v, ni] = parseValue(s, i);
    if (v !== undefined) out.push(v);
    i = (ni > i) ? ni : i + 1;
  }
  return { v: out, i };
}

function readNumberOrRef(s, i) {
  const m = /^[-+]?(\d+\.?\d*|\.\d+)/.exec(s.slice(i, i + 32));
  if (!m) return [undefined, i + 1];
  const numStr = m[0];
  const after1 = i + numStr.length;
  let j = skipWs(s, after1);
  const m2 = /^\d+/.exec(s.slice(j, j + 16));
  if (m2) {
    const after2 = j + m2[0].length;
    const k = skipWs(s, after2);
    if (s[k] === 'R' && (k + 1 >= s.length || ' \t\r\n\x00\f\v<>[]{}/()%'.includes(s[k + 1]))) {
      return [{ t: 'ref', ref: parseInt(numStr, 10) + ' ' + parseInt(m2[0], 10) }, k + 1];
    }
  }
  return [parseFloat(numStr), after1];
}

function skipWs(s, i) {
  while (i < s.length && ' \t\r\n\x00\f\v'.includes(s[i])) i++;
  return i;
}

function isName(v) { return (v && typeof v === 'object' && v.t === 'name') ? v.v : null; }
function intVal(v) { return (typeof v === 'number') ? v : null; }
function filterNames(d) {
  if (!d || !d.Filter) return null;
  const f = d.Filter;
  if (f.t === 'name') return [f.v];
  if (f.t === 'arr') return f.v.map((x) => isName(x)).filter(Boolean);
  return null;
}
function resolveLength(objects, d) {
  if (!d || !d.Length) return null;
  const L = d.Length;
  if (typeof L === 'number') return L;
  if (L.t === 'ref') {
    const o = objects.get(L.ref);
    if (o && typeof o.value === 'number') return o.value;
  }
  return null;
}
function getDictVal(objects, v) {
  if (!v || typeof v !== 'object') return null;
  if (v.t === 'dict') return v.v;
  if (v.t === 'ref') { const o = objects.get(v.ref); return o ? (o.dict || null) : null; }
  return null;
}

/* --- helpers --- */

function cleanText(t) {
  t = (t || '').normalize('NFKC');
  t = t.replace(/\u00AD/g, '');
  t = t.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  t = t.replace(/[ \t\f]+/g, ' ');
  t = t.replace(/ *\n */g, '\n');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

function normalizeRtl(t) {
  /* Decide ONCE for the whole document whether Persian/Arabic text is stored in
   * visual (reversed, legacy generators) or logical (modern generators) order.
   * Vote per RTL line: common-Persian-word hits in original vs flipped line,
   * with sentence-punctuation position as the tie-breaker. */
  const lines = t.split('\n');
  let logical = 0, visual = 0;
  for (const line of lines) {
    if (!isRtlLine(line)) continue;
    const a = faWordHits(line);
    const b = faWordHits(fixRtlLine(line));
    if (b > a) visual++;
    else if (a > b) logical++;
    else {
      const s = line.trim();
      if (/^[.،؛:!?…]/.test(s)) visual++;         // terminal punct painted first => visual order
      else if (/[.،؛:!?…]\s*$/.test(s)) logical++; // terminal punct at end => logical order
    }
  }
  if (visual > logical && visual > 0) return lines.map(fixRtlLine).join('\n');
  return t;
}

const FA_COMMON = new Set(('از,به,که,در,و,این,برای,با,را,است,شد,شده,می,های,تا,یا,آن,نیز,اما,هر,بر,هم,بدون,بین,روی,' +
  'دیگر,بیشتر,خود,شود,کرد,کردن,کنند,بود,باشد,همه,چند,چون,پس,اگر,وقتی,زیرا,بنابراین,علاوه,برخی,چه,هیچ,' +
  'یک,دو,سه,بسیار,خواهد,دارد,دارند,نمی,شدن,مورد,طور,قبل,بعد,سال,نفر,روز,میلیون,میلیارد,درصد,گفت,افزود,' +
  'باید,نباید,میتوان,می‌توان,می‌شود,می‌دهد,می‌کند,آنان,وی,ما,شما,آنها,ایشان,دو,دیگری,سایر,مهم,امر,بخش,قسمت,مقابل,طبق,براساس').split(','));

function isRtlLine(line) {
  const chars = [...line];
  const nonSpace = chars.filter((c) => c !== ' ' && c !== '\t');
  if (nonSpace.length < 2) return false;
  let rtl = 0;
  for (const c of nonSpace) if (RTL_CHAR.test(c)) rtl++;
  return rtl / nonSpace.length >= 0.5;
}

function faWordHits(s) {
  let hits = 0;
  for (const w of s.split(/\s+/)) if (FA_COMMON.has(w)) hits++;
  return hits;
}

/* Most PDF generators store Arabic-script text in visual (left-to-right paint)
 * order, so extraction yields reversed lines. fixRtlLine restores logical
 * order for one line, re-reversing embedded LTR runs (numbers, latin words). */
const RTL_CHAR = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LTR_RUN = /[0-9A-Za-z\u06F0-\u06F9]+(?:[.,:\-/][0-9A-Za-z\u06F0-\u06F9]+)*[%\u066A]?/g;

function fixRtlLine(line) {
  const chars = [...line];
  const nonSpace = chars.filter((c) => c !== ' ' && c !== '\t');
  if (nonSpace.length < 2) return line;
  let rtl = 0;
  for (const c of nonSpace) if (RTL_CHAR.test(c)) rtl++;
  if (rtl / nonSpace.length < 0.5) return line; // not an RTL line
  const reversed = chars.reverse().join('');
  return reversed.replace(LTR_RUN, (run) => [...run].reverse().join(''));
}

function usefulChars(t) { return (t.match(/\S/g) || []).length; }

function chunkText(t, size, overlap) {
  const chunks = [];
  let start = 0;
  while (start < t.length) {
    let end = Math.min(start + size, t.length);
    if (end < t.length) {
      const slice = t.slice(start, end);
      const brk = Math.max(slice.lastIndexOf('\n\n'), slice.lastIndexOf('. '), slice.lastIndexOf('\n'));
      if (brk > size * 0.5) end = start + brk + 1;
    }
    const piece = t.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= t.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

function detectLang(t) {
  if (!t) return 'unknown';
  const ar = (t.match(/[\u0600-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/g) || []).length;
  const en = (t.match(/[A-Za-z]/g) || []).length;
  if (ar === 0 && en === 0) return 'unknown';
  if (ar > en) {
    // Persian-only letters: پ چ ژ گ ک ی — Arabic uses ك ي instead.
    const fa = (t.match(/[\u067E\u0686\u0698\u06AF\u06A9\u06CC]/g) || []).length;
    return fa > 0 ? 'fa' : 'ar';
  }
  return 'en';
}

function msg(e) { return (e && e.message) ? e.message : String(e); }
function clampInt(v, lo, hi, dflt) {
  const x = parseInt(v, 10);
  if (!Number.isFinite(x)) return dflt;
  return Math.max(lo, Math.min(hi, x));
}

function sendJson(obj, status) {
  return new Response(JSON.stringify(obj, null, 2) + '\n', {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function cors(res) {
  const h = res.headers;
  h.set('access-control-allow-origin', '*');
  h.set('access-control-allow-methods', 'GET, POST, OPTIONS');
  h.set('access-control-allow-headers', 'authorization, content-type, x-api-key');
  return res;
}

/* -------------------------------------------------------------------------- */
/* Optional drag-and-drop web UI (served to browsers on GET /)                   */
/* -------------------------------------------------------------------------- */

const HOME_HTML = [
  '<!doctype html><html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>PDF Insight Agent</title>',
  '<style>',
  ':root{color-scheme:dark}*{box-sizing:border-box}',
  'body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Vazirmatn,sans-serif;background:#0b1020;color:#e8ecf5}',
  'main{max-width:780px;margin:0 auto;padding:36px 20px 70px}',
  'h1{font-size:26px;margin:0 0 6px}',
  '.sub{color:#93a0bd;margin:0 0 6px}',
  '.fa{direction:rtl;text-align:right;color:#93a0bd;margin:0 0 8px}',
  '.card{background:#131a30;border:1px solid #232f52;border-radius:14px;padding:18px;margin-top:20px}',
  '.drop{border:2px dashed #2a3860;border-radius:12px;padding:26px 14px;text-align:center;color:#93a0bd;cursor:pointer;transition:.15s}',
  '.drop.on{border-color:#3b6ef5;color:#bcd0ff;background:#16203c}',
  '.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:12px}',
  'select,input[type=password]{padding:9px 12px;border-radius:10px;border:1px solid #2a3860;background:#1a2340;color:inherit;font-size:14px;flex:1;min-width:130px}',
  'button{padding:10px 18px;border-radius:10px;border:1px solid #3b6ef5;background:#3b6ef5;color:#fff;font-weight:600;font-size:15px;cursor:pointer}',
  'button:disabled{opacity:.45;cursor:default}',
  '#status{margin-top:12px;color:#93a0bd;min-height:18px}',
  '.err{color:#ff8d8d}',
  'h2{font-size:16px;margin:18px 0 6px;color:#bcd0ff}',
  'ul{margin:0;padding-inline-start:22px;line-height:1.75}',
  '.meta{color:#7f8db1;font-size:12.5px;margin-top:10px}',
  'pre{background:#0b1020;border:1px solid #232f52;border-radius:10px;padding:10px;overflow:auto;font-size:12px;max-height:280px}',
  '</style></head><body><main>',
  '<h1>PDF Insight Agent</h1>',
  '<p class="sub">One request in, one structured answer out - powered by Cloudflare Workers AI. Not a chatbot.</p>',
  '<p class="fa">فایل PDF را داخل کادر بکشید یا انتخاب کنید تا خلاصه‌ی متن و نکات کلیدی استخراج شود.</p>',
  '<div class="card">',
  '<div class="drop" id="drop">Drop a PDF here, or click to choose a file<input type="file" id="file" accept="application/pdf,.pdf" hidden></div>',
  '<div class="row">',
  '<select id="lang"><option value="auto">Auto language</option><option value="fa">فارسی</option><option value="en">English</option><option value="ar">العربية</option><option value="de">Deutsch</option><option value="fr">Fran&ccedil;ais</option><option value="es">Espa&ntilde;ol</option><option value="tr">T&uuml;rk&ccedil;e</option></select>',
  '<input type="password" id="key" placeholder="API key">',
  '<button id="go" disabled>Analyze</button>',
  '</div>',
  '<div id="status"></div>',
  '<div id="result" hidden>',
  '<h2>Summary</h2><p id="summary"></p>',
  '<h2>Key points</h2><ul id="points"></ul>',
  '<p class="meta" id="meta"></p>',
  '<details><summary>Raw JSON</summary><pre id="raw"></pre></details>',
  '</div></div>',
  '</main>',
  '<script>',
  '(function(){var q=new URLSearchParams(location.search);',
  // ?key= / ?lang= prefill (stored in localStorage so the user only types it once)
  'var keyI=document.getElementById("key"),langS=document.getElementById("lang");',
  'try{if(q.get("key")){keyI.value=q.get("key");localStorage.setItem("pdf_agent_key",q.get("key"))}else if(localStorage.getItem("pdf_agent_key"))keyI.value=localStorage.getItem("pdf_agent_key");',
  'if(q.get("lang")){langS.value=q.get("lang");localStorage.setItem("pdf_agent_lang",q.get("lang"))}else if(localStorage.getItem("pdf_agent_lang"))langS.value=localStorage.getItem("pdf_agent_lang");}catch(e){}',
  'try{history.replaceState(null,"",location.pathname)}catch(e){}',
  // mark the key as required when the server has AGENT_KEY configured
  'fetch("/",{headers:{accept:"application/json"}}).then(function(r){return r.json()}).then(function(j){',
  'if(j&&j.auth_required){keyI.placeholder="API key (required)";if(!keyI.value)keyI.style.borderColor="#ff8d8d";keyI.addEventListener("input",function(){keyI.style.borderColor=keyI.value?"":"#ff8d8d"})}}).catch(function(e){});',
  '})();',
  'var drop=document.getElementById("drop"),file=document.getElementById("file"),go=document.getElementById("go"),status=document.getElementById("status"),result=document.getElementById("result");',
  'drop.addEventListener("click",function(){file.click()});',
  'file.addEventListener("change",function(){go.disabled=!file.files.length;drop.textContent=file.files.length?("Selected: "+file.files[0].name):"Drop a PDF here, or click to choose a file"});',
  '["dragover","dragenter"].forEach(function(ev){drop.addEventListener(ev,function(e){e.preventDefault();drop.classList.add("on")})});',
  '["dragleave","drop"].forEach(function(ev){drop.addEventListener(ev,function(e){e.preventDefault();drop.classList.remove("on")})});',
  'drop.addEventListener("drop",function(e){if(e.dataTransfer.files.length){file.files=e.dataTransfer.files;go.disabled=false;drop.textContent="Selected: "+file.files[0].name}});',
  'go.addEventListener("click",function(){',
  '  var f=file.files[0];if(!f)return;',
  '  var q="?lang="+encodeURIComponent(document.getElementById("lang").value);',
  '  var key=document.getElementById("key").value.trim();',
  '  var fd=new FormData();fd.append("file",f);',
  '  var h={};if(key)h["Authorization"]="Bearer "+key;',
  '  go.disabled=true;result.hidden=true;status.className="";',
  '  status.textContent="Extracting text and analyzing with Workers AI...";',
  '  fetch(q,{method:"POST",body:fd,headers:h})',
  '    .then(function(r){return r.json()})',
  '    .then(function(j){',
  '      status.textContent="";',
  '      if(!j.ok){status.className="err";status.textContent=j.error||"Failed";return}',
  '      document.getElementById("summary").textContent=j.summary||"";',
  '      var ul=document.getElementById("points");ul.innerHTML="";',
  '      (j.key_points||[]).forEach(function(p){var li=document.createElement("li");li.textContent=p;ul.appendChild(li)});',
  '      var s=j.stats||{};',
  '      document.getElementById("meta").textContent="model: "+(s.model||"?")+" | pages: "+(s.pages||"?")+" | chars: "+(s.characters||"?")+" | chunks: "+(s.chunks||1)+" | plan: "+(s.plan||"direct")+" | "+(s.elapsed_ms||0)+" ms | language: "+(j.language||"?");',
  '      document.getElementById("raw").textContent=JSON.stringify(j,null,2);',
  '      result.hidden=false',
  '    })',
  '    .catch(function(e){status.className="err";status.textContent=String(e)})',
  '    .finally(function(){go.disabled=false})',
  '});',
  '</script></body></html>',
].join('\n');

function info(env) {
  return {
    ok: true,
    agent: 'pdf-insight-agent',
    version: '1.1.1',
    description: 'POST a PDF, get back a text summary and key points (Cloudflare Workers AI). Not a chatbot: one request in, one structured answer out.',
    usage: {
      method: 'POST /',
      body: 'multipart/form-data with a "file" field, or raw bytes with Content-Type: application/pdf',
      query: {
        lang: 'fa | en | ar | de | fr | es | tr | auto  (default: auto = answer in the document language)',
        max_points: '3-15 (default 10)',
        model: 'any @cf/... model (optional override)',
      },
      auth: 'Authorization: Bearer <AGENT_KEY>  (only if AGENT_KEY is configured)',
      example: 'curl -X POST "https://<worker-host>/?lang=fa" -H "Authorization: Bearer <key>" -F "file=@doc.pdf"',
    },
    auth_required: !!(env && env.AGENT_KEY),
  };
}

/* -------------------------------------------------------------------------- */
/* Optional local server for Node.js (ignored on Cloudflare)                   */
/* -------------------------------------------------------------------------- */

const IS_NODE = typeof process !== 'undefined' && !!(process.versions && process.versions.node);
if (IS_NODE) {
  (async () => {
    try {
      const { pathToFileURL } = await import('node:url');
      if (!process.argv[1] || import.meta.url !== pathToFileURL(process.argv[1]).href) return;
      const { createServer } = await import('node:http');
      const port = Number(process.env.PORT || 8787);
      createServer(async (req, res) => {
        try {
          const parts = [];
          for await (const chunk of req) parts.push(chunk);
          const body = Buffer.concat(parts);
          const headers = {};
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
          const init = { method: req.method, headers };
          if (req.method !== 'GET' && req.method !== 'HEAD' && body.length) init.body = body;
          const r = await worker.fetch(new Request('http://localhost:' + port + (req.url || '/'), init), process.env);
          const buf = Buffer.from(await r.arrayBuffer());
          const h = {};
          r.headers.forEach((val, key) => { h[key] = val; });
          res.writeHead(r.status, h);
          res.end(buf);
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: msg(e) }));
        }
      }).listen(port, () => {
        console.log('PDF Insight Agent listening on http://localhost:' + port +
          '  (set CF_ACCOUNT_ID + CF_API_TOKEN env vars, then: curl -X POST http://localhost:' + port + '/ -F "file=@doc.pdf")');
      });
    } catch (e) { /* not run directly - ignore */ }
  })();
}

export { runAgent, extractPdfText, callAI };
