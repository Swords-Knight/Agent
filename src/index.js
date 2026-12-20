/**
 * PDF Insight Agent
 * ----------------
 * An autonomous, task-oriented document-analysis agent on Cloudflare Workers.
 * NOT a chatbot: one request in, one complete report out.
 *
 * Agent pipeline:
 *   1. EXTRACT   - pull raw text out of the PDF locally with unpdf (serverless pdf.js)
 *   2. PLAN      - decide a strategy based on document size (direct vs map-reduce)
 *   3. ANALYZE   - extract key points from every section, in parallel (Cloudflare Workers AI)
 *   4. SYNTHESIZE - merge section findings into a final report (summary / key points / topics)
 *   5. SELF-CHECK- validate the output and repair it in-line when needed
 * Every stage is recorded in `agent_trace` so callers can audit what the agent did.
 */

import { extractText, getDocumentProxy } from 'unpdf'

// ------------------------------------------------------------------ config

const MAX_FILE_BYTES = 25 * 1024 * 1024 // 25 MB upload cap
const CHUNK_CHARS = 6000 // ~1.5k tokens per section analysis
const MAX_CHUNKS = 16 // hard cap => 96k characters analysed
const MAX_TOKENS = 3500

// Model preference order - first that answers wins.
// llama-3.3-70b (fp8-fast): fast, good Persian, solid JSON.
// gpt-oss-120b: stronger reasoning, a bit slower.
const MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/openai/gpt-oss-120b',
  '@cf/zai-org/glm-4.7-flash',
]

const LANG_DIRECTIVE = {
  fa: 'پاسخ را فقط به زبان فارسی بنویس؛ فقط نام‌های خاص و اصطلاحات فنی ضروری می‌توانند لاتین بمانند.',
  en: 'Write the output only in English.',
  auto: 'Write the output in the same language as the document itself.',
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, Authorization',
}

/** Embedded single-page web UI (Persian, RTL, no framework). */
const UI_HTML = `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>PDF Insight Agent — تحلیل‌گر هوشمند اسناد</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;500;600;700&display=swap" rel="stylesheet" />
<style>
  :root {
    --bg: #f4f6fb; --card: #ffffff; --ink: #16213e; --muted: #64748b;
    --accent: #4f46e5; --accent-2: #7c3aed; --accent-soft: #eef2ff; --line: #e2e8f0;
    --ok: #059669; --err: #dc2626; --err-soft: #fef2f2; --ok-soft: #ecfdf5;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f172a; --card: #1e293b; --ink: #e2e8f0; --muted: #94a3b8;
      --accent: #818cf8; --accent-2: #a78bfa; --accent-soft: #27304d; --line: #334155;
      --err-soft: #3b1214; --ok-soft: #0d2b21;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: 'Vazirmatn', Tahoma, sans-serif;
    background: var(--bg); color: var(--ink); line-height: 2;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 840px; margin: 0 auto; padding: 20px 16px 70px; }
  header { text-align: center; padding: 26px 0 4px; }
  .logo-badge {
    display: inline-flex; align-items: center; gap: 8px;
    background: var(--accent-soft); color: var(--accent);
    border-radius: 999px; padding: 5px 16px; font-size: 13px; font-weight: 600;
  }
  .logo-badge svg { width: 15px; height: 15px; }
  h1 { font-size: 30px; margin: 14px 0 4px; letter-spacing: -0.5px; }
  header .sub { color: var(--muted); margin: 0; font-size: 14.5px; }
  .card {
    background: var(--card); border: 1px solid var(--line); border-radius: 18px;
    padding: 22px 24px; margin-top: 18px;
    box-shadow: 0 1px 3px rgba(15, 23, 42, .07);
  }
  /* ---- dropzone ---- */
  #dropzone {
    border: 2px dashed #c7d2fe; border-radius: 14px; padding: 34px 20px;
    text-align: center; cursor: pointer; transition: all .18s ease;
  }
  #dropzone:hover, #dropzone.over { border-color: var(--accent); background: var(--accent-soft); }
  #dropzone svg { width: 42px; height: 42px; color: var(--accent); }
  #dropzone .t1 { font-weight: 600; margin-top: 8px; }
  #dropzone .t2 { color: var(--muted); font-size: 13px; margin-top: 2px; }
  .file-chip {
    display: none; align-items: center; gap: 10px; margin-top: 14px;
    background: var(--accent-soft); border-radius: 12px; padding: 10px 14px; font-size: 14px;
  }
  .file-chip.show { display: flex; }
  .file-chip svg { width: 18px; height: 18px; color: var(--accent); flex-shrink: 0; }
  .file-chip .name { font-weight: 600; overflow-wrap: anywhere; }
  .file-chip button {
    margin-inline-start: auto; border: 0; background: transparent; color: var(--muted);
    font-family: inherit; cursor: pointer; font-size: 13px; text-decoration: underline;
  }
  .controls { display: flex; gap: 12px; margin-top: 16px; flex-wrap: wrap; align-items: stretch; }
  .controls label { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); flex: 1; min-width: 150px; }
  .controls select {
    font-family: inherit; font-size: 14px; padding: 9px 12px; border-radius: 11px;
    border: 1px solid var(--line); background: var(--card); color: var(--ink); cursor: pointer;
  }
  .btn {
    border: 0; border-radius: 12px; cursor: pointer; font-family: inherit;
    background: linear-gradient(120deg, var(--accent), var(--accent-2)); color: #fff;
    font-size: 15px; font-weight: 600; padding: 11px 30px; transition: transform .15s ease, opacity .15s;
    align-self: flex-end; min-height: 44px;
  }
  .btn:hover:not(:disabled) { transform: translateY(-1px); }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  /* ---- stepper ---- */
  .stepper { display: flex; flex-wrap: wrap; gap: 8px 26px; }
  .st { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 13.5px; }
  .st .dot {
    width: 24px; height: 24px; border-radius: 50%; display: inline-flex; align-items: center;
    justify-content: center; font-size: 12px; background: var(--line); color: var(--muted); flex-shrink: 0;
  }
  .st.active { color: var(--accent); font-weight: 600; }
  .st.active .dot { background: var(--accent); color: #fff; animation: pulse 1.1s infinite; }
  .st.done { color: var(--ok); }
  .st.done .dot { background: var(--ok); color: #fff; }
  @keyframes pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(79,70,229,.35);} 50% { box-shadow: 0 0 0 6px rgba(79,70,229,0);} }
  .timer { margin-top: 12px; font-size: 13px; color: var(--muted); }
  /* ---- results ---- */
  h2 { font-size: 16px; margin: 0 0 10px; display: flex; align-items: center; gap: 8px; }
  h2 svg { width: 17px; height: 17px; color: var(--accent); }
  #summary { margin: 0; font-size: 15px; }
  ol.points { margin: 0; padding-inline-start: 20px; }
  ol.points li { margin-bottom: 8px; font-size: 14.5px; }
  ol.points li::marker { color: var(--accent); font-weight: 700; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip {
    background: var(--accent-soft); color: var(--accent); border-radius: 999px;
    padding: 3px 14px; font-size: 13px; font-weight: 500;
  }
  .chip.meta { background: transparent; border: 1px solid var(--line); color: var(--muted); }
  .chip.meta b { color: var(--ink); font-weight: 600; }
  details.trace summary { cursor: pointer; font-weight: 600; font-size: 14.5px; }
  ol.trace { margin: 12px 0 0; padding-inline-start: 20px; font-size: 13.5px; color: var(--muted); }
  ol.trace li { margin-bottom: 6px; }
  ol.trace code { font-family: ui-monospace, monospace; font-size: 12.5px; color: var(--accent); direction: ltr; display: inline-block; }
  .note { margin-top: 10px; font-size: 12.5px; color: var(--muted); }
  .error-card { border-color: #fecaca; background: var(--err-soft); }
  .error-card h2 { color: var(--err); }
  .error-card p { margin: 0; font-size: 14.5px; }
  footer { text-align: center; margin-top: 34px; color: var(--muted); font-size: 13px; }
  footer a { color: var(--accent); text-decoration: none; font-weight: 600; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <span class="logo-badge">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a7 7 0 0 1 7 7c0 2.4-1.2 4.1-2.5 5.6-.8.9-1.5 1.8-1.5 2.9V19a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2v-1.5c0-1.1-.7-2-1.5-2.9C6.2 13.1 5 11.4 5 9a7 7 0 0 1 7-7z"/><path d="M9.5 21h5"/></svg>
      ایجنت تحلیل سند — نه چت‌بات
    </span>
    <h1>PDF Insight Agent</h1>
    <p class="sub">سند PDF را بده؛ خلاصه، نکات کلیدی و موضوعات را تحویل بگیر. یک درخواست، یک گزارش کامل.</p>
  </header>

  <section class="card" id="uploadCard">
    <div id="dropzone">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 18v-6"/><path d="m9 15 3-3 3 3"/></svg>
      <div class="t1">انتخاب فایل PDF</div>
      <div class="t2">یا فایل را اینجا رها کنید — حداکثر ۲۵ مگابایت (PDF باید لایه متنی داشته باشد)</div>
    </div>
    <input type="file" id="fileInput" accept="application/pdf,.pdf" hidden />
    <div class="file-chip" id="fileChip">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>
      <span class="name" id="fileName"></span>
      <button type="button" id="clearFile">تغییر فایل</button>
    </div>
    <div class="controls">
      <label>
        زبان گزارش
        <select id="lang">
          <option value="fa" selected>فارسی</option>
          <option value="en">English</option>
          <option value="auto">زبان خودِ سند</option>
        </select>
      </label>
      <button class="btn" id="analyzeBtn" disabled>تحلیل سند</button>
    </div>
  </section>

  <section class="card" id="statusCard" hidden>
    <div class="stepper" id="stepper">
      <span class="st"><span class="dot">۱</span> دریافت و اعتبارسنجی فایل</span>
      <span class="st"><span class="dot">۲</span> استخراج متن از PDF</span>
      <span class="st"><span class="dot">۳</span> تحلیل و استخراج نکات</span>
      <span class="st"><span class="dot">۴</span> نگارش گزارش نهایی</span>
    </div>
    <div class="timer">زمان سپری‌شده: <span id="timer">۰</span> ثانیه — بسته به حجم سند ممکن است تا یک دقیقه طول بکشد.</div>
  </section>

  <div id="results" hidden>
    <section class="card">
      <h2><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>خلاصه سند</h2>
      <p id="summary">—</p>
    </section>
    <section class="card">
      <h2><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>نکات کلیدی</h2>
      <ol class="points" id="points"></ol>
    </section>
    <section class="card">
      <h2><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><path d="M7 7h.01"/></svg>موضوعات</h2>
      <div class="chips" id="topics"></div>
    </section>
    <section class="card">
      <h2><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>مشخصات تحلیل</h2>
      <div class="chips" id="metaChips"></div>
      <div class="note" id="truncNote" hidden>توجه: سند خیلی طولانی بوده و فقط بخش اول آن (حدود ۹۶ هزار نویسه) پردازش شده است.</div>
    </section>
    <details class="card">
      <summary>گزارش مراحل ایجنت (agent trace)</summary>
      <ol class="trace" id="trace"></ol>
    </details>
  </div>

  <section class="card error-card" id="errorCard" hidden>
    <h2><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>خطا در تحلیل</h2>
    <p id="errorMsg"></p>
  </section>

  <footer>
    ساخته‌شده با Cloudflare Workers و Workers AI —
    <a href="https://github.com/Swords-Knight/Agent" target="_blank" rel="noopener">کد روی GitHub</a>
  </footer>
</div>

<script>
(function () {
  'use strict'
  var file = null
  var steps = Array.prototype.slice.call(document.querySelectorAll('.st'))
  var stepTimer = null, clockTimer = null, t0 = 0
  var $ = function (id) { return document.getElementById(id) }
  var faNum = function (n) { return Number(n).toLocaleString('fa-IR') }

  function pick(f) {
    hideError()
    if (!f) return
    if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') { showError('فقط فایل PDF پذیرفته می‌شود.'); return }
    if (f.size > 25 * 1024 * 1024) { showError('حجم فایل بیشتر از ۲۵ مگابایت است.'); return }
    file = f
    $('fileName').textContent = f.name + ' — ' + faNum((f.size / 1024).toFixed(0)) + ' کیلوبایت'
    $('fileChip').classList.add('show')
    $('analyzeBtn').disabled = false
  }

  $('dropzone').addEventListener('click', function () { $('fileInput').click() })
  $('dropzone').addEventListener('dragover', function (e) { e.preventDefault(); $('dropzone').classList.add('over') })
  $('dropzone').addEventListener('dragleave', function () { $('dropzone').classList.remove('over') })
  $('dropzone').addEventListener('drop', function (e) {
    e.preventDefault(); $('dropzone').classList.remove('over')
    pick(e.dataTransfer.files && e.dataTransfer.files[0])
  })
  $('fileInput').addEventListener('change', function (e) { pick(e.target.files && e.target.files[0]) })
  $('clearFile').addEventListener('click', function () {
    file = null; $('fileInput').value = ''
    $('fileChip').classList.remove('show'); $('analyzeBtn').disabled = true
  })

  function startStepper() {
    $('results').hidden = true
    $('statusCard').hidden = false
    steps.forEach(function (s) { s.className = 'st' })
    var i = 0
    steps[0].classList.add('active')
    clearInterval(stepTimer)
    stepTimer = setInterval(function () {
      if (i < steps.length - 1) {
        steps[i].classList.replace('active', 'done')
        i++
        steps[i].classList.add('active')
      }
    }, 2800)
    t0 = Date.now()
    clearInterval(clockTimer)
    clockTimer = setInterval(function () { $('timer').textContent = faNum(Math.floor((Date.now() - t0) / 1000)) }, 1000)
    $('timer').textContent = '۰'
  }
  function stopStepper(ok) {
    clearInterval(stepTimer); clearInterval(clockTimer)
    steps.forEach(function (s) { s.classList.remove('active'); if (ok) s.classList.add('done') })
    setTimeout(function () { $('statusCard').hidden = true }, ok ? 500 : 1400)
  }

  function chip(parent, text) {
    var s = document.createElement('span'); s.className = 'chip'; s.textContent = text; parent.appendChild(s)
  }
  function metaChip(parent, label, value) {
    var s = document.createElement('span'); s.className = 'chip meta'
    var b = document.createElement('b'); b.textContent = label + ': '
    s.appendChild(b); s.appendChild(document.createTextNode(value == null ? '—' : value))
    parent.appendChild(s)
  }

  function render(j) {
    $('summary').textContent = j.summary || '—'
    var ol = $('points'); ol.textContent = ''
    ;(j.key_points || []).forEach(function (p) {
      var li = document.createElement('li'); li.textContent = p; ol.appendChild(li)
    })
    var tp = $('topics'); tp.textContent = ''
    ;(j.topics || []).forEach(function (t) { chip(tp, t) })
    var m = j.meta || {}
    var mc = $('metaChips'); mc.textContent = ''
    metaChip(mc, 'فایل', m.filename)
    metaChip(mc, 'صفحات', m.pages != null ? faNum(m.pages) : '—')
    metaChip(mc, 'کلمات', m.words != null ? faNum(m.words) : '—')
    metaChip(mc, 'استراتژی', m.strategy === 'map-reduce' ? 'بخش‌بندی (map-reduce)' : 'یک‌مرحله‌ای (direct)')
    metaChip(mc, 'مدل', (m.model || '').split('/').pop())
    metaChip(mc, 'زمان', m.elapsed_ms != null ? faNum((m.elapsed_ms / 1000).toFixed(1)) + ' ثانیه' : '—')
    $('truncNote').hidden = !m.truncated
    var tr = $('trace'); tr.textContent = ''
    ;(j.agent_trace || []).forEach(function (s) {
      var li = document.createElement('li')
      var code = document.createElement('code'); code.textContent = s.step
      li.appendChild(code)
      li.appendChild(document.createTextNode(' — ' + s.detail + ' (' + faNum(s.ms) + ' م‌ث)'))
      tr.appendChild(li)
    })
    $('results').hidden = false
    $('results').scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  function showError(msg) {
    $('errorMsg').textContent = msg || 'خطای ناشناخته‌ای رخ داد.'
    $('errorCard').hidden = false
    $('errorCard').scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  function hideError() { $('errorCard').hidden = true }

  $('analyzeBtn').addEventListener('click', function () {
    if (!file) return
    var btn = $('analyzeBtn')
    btn.disabled = true; btn.textContent = 'در حال تحلیل…'
    hideError()
    startStepper()
    var fd = new FormData()
    fd.append('file', file)
    fd.append('lang', $('lang').value)
    fetch('/api/analyze', { method: 'POST', body: fd })
      .then(function (res) {
        return res.json().catch(function () { return {} }).then(function (data) { return { ok: res.ok, data: data } })
      })
      .then(function (r) {
        if (!r.ok || !r.data.ok) throw new Error(r.data.error || ('HTTP ' + r.ok))
        render(r.data)
        stopStepper(true)
      })
      .catch(function (e) {
        stopStepper(false)
        showError(e && e.message ? e.message : 'ارتباط با سرور برقرار نشد.')
      })
      .then(function () { btn.disabled = false; btn.textContent = 'تحلیل سند' })
  })
})()
</script>
</body>
</html>
`


// ------------------------------------------------------------------ helpers

class AgentError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const reply = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS },
  })

const asText = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim())
const asList = (v) => (Array.isArray(v) ? v.map(asText).filter(Boolean).slice(0, 20) : [])

function normalizeText(raw) {
  return asText(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
}

/** Split long text into paragraph-aware chunks under CHUNK_CHARS. */
function chunkText(text) {
  if (text.length <= CHUNK_CHARS) return { chunks: [text], truncated: false }
  const paragraphs = text.split(/\n{2,}/)
  const chunks = []
  let current = ''
  for (const p of paragraphs) {
    if (chunks.length >= MAX_CHUNKS) break
    if (current && current.length + p.length + 2 > CHUNK_CHARS) {
      chunks.push(current)
      current = ''
    }
    if (p.length > CHUNK_CHARS) {
      for (let i = 0; i < p.length && chunks.length < MAX_CHUNKS; i += CHUNK_CHARS) {
        chunks.push(p.slice(i, i + CHUNK_CHARS))
      }
    } else {
      current = current ? `${current}\n\n${p}` : p
    }
  }
  if (current && chunks.length < MAX_CHUNKS) chunks.push(current)
  const covered = chunks.reduce((n, c) => n + c.length, 0)
  return { chunks, truncated: covered < text.length - 50 }
}

/** Tolerant JSON extraction from an LLM answer. */
function parseJSON(text) {
  const raw = asText(text)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {}
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) {
    try {
      return JSON.parse(fence[1])
    } catch {}
  }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1))
    } catch {}
  }
  return null
}

/** Last-resort recovery when the model ignored the JSON instruction. */
function salvage(text) {
  const lines = asText(text)
    .replace(/```[\s\S]*?```/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const points = []
  const prose = []
  for (const line of lines) {
    const m = line.match(/^[-*•]\s+(.*)$/) || line.match(/^\d+[.)]\s+(.*)$/)
    if (m) points.push(m[1].trim())
    else prose.push(line)
  }
  return { summary: prose.join(' '), key_points: points }
}

// ------------------------------------------------------------------ LLM layer

const SYSTEM_PROMPT =
  'You are "PDF Insight Agent", an autonomous document-analysis agent. ' +
  'You always reply with a single valid JSON object and nothing else - no markdown fences, no commentary.'

const chat = (user) => [
  { role: 'system', content: SYSTEM_PROMPT },
  { role: 'user', content: user },
]

function contentOf(result) {
  const message = result?.choices?.[0]?.message
  return asText(message?.content ?? result?.response ?? result?.result)
}

/** Run one completion, walking down the model list on failure. */
async function askAI(env, user, trace) {
  let lastError = null
  for (const model of MODELS) {
    const started = Date.now()
    try {
      const result = await env.AI.run(model, {
        messages: chat(user),
        temperature: 0.2,
        max_tokens: MAX_TOKENS,
      })
      const text = contentOf(result)
      if (!text) throw new Error('empty model response')
      return { model, text, ms: Date.now() - started }
    } catch (err) {
      lastError = err
      trace.push({
        step: 'model-fallback',
        detail: `${model} failed: ${err?.message ?? err}`,
        ms: Date.now() - started,
      })
    }
  }
  throw new AgentError(502, `تماس با مدل Workers AI ناموفق بود: ${lastError?.message ?? 'خطای ناشناخته'}`)
}

// ------------------------------------------------------------------ prompts

const directPrompt = (text, lang) =>
  [
    'Analyze the document below and return a JSON object with exactly these keys:',
    '- "summary": an executive summary of the document (4 to 7 sentences).',
    '- "key_points": an array of 8 to 12 specific, informative key points (facts, numbers, findings, decisions).',
    '- "topics": an array of 5 to 8 short topic labels.',
    '',
    lang,
    '',
    'DOCUMENT:',
    '"""',
    text,
    '"""',
  ].join('\n')

const sectionPrompt = (text, index, total, lang) =>
  [
    `Extract the most important information from SECTION ${index} of ${total} of a larger document. Return a JSON object with exactly these keys:`,
    '- "key_points": an array of up to 8 specific key points found in this section (facts, numbers, findings, decisions).',
    '- "topics": an array of 1 to 4 short topic labels for this section.',
    '',
    lang,
    '',
    `SECTION ${index}/${total}:`,
    '"""',
    text,
    '"""',
  ].join('\n')

const synthesisPrompt = (sections, lang) =>
  [
    'You are the synthesis stage of a document-analysis agent. Key points and topics were already extracted from every section of a document (data below). Produce the final analysis as a JSON object with exactly these keys:',
    '- "summary": an executive summary (4 to 7 sentences) covering purpose, main findings and conclusions.',
    '- "key_points": the 8 to 12 most important points of the whole document, merged and de-duplicated.',
    '- "topics": 5 to 8 short topic labels for the whole document.',
    '',
    lang,
    '',
    'EXTRACTED SECTION DATA (JSON):',
    JSON.stringify(sections),
  ].join('\n')

const summaryRepairPrompt = (points, lang) =>
  [
    'Write ONE cohesive paragraph (4 to 6 sentences) that summarizes the document which produced the key points below. Plain text only - no JSON, no lists.',
    '',
    lang,
    '',
    'KEY POINTS:',
    ...points.map((p) => `- ${p}`),
  ].join('\n')

// ------------------------------------------------------------------ agent

class PdfInsightAgent {
  constructor(env, lang) {
    this.env = env
    this.lang = lang
    this.model = MODELS[0]
    this.trace = []
  }

  mark(step, detail, ms) {
    this.trace.push({ step, detail, ms })
  }

  async run(file) {
    const startedAt = Date.now()

    // ---- stage 1: EXTRACT ----------------------------------------------
    let t = Date.now()
    const bytes = new Uint8Array(await file.arrayBuffer())
    let pdf
    try {
      pdf = await getDocumentProxy(bytes)
    } catch (err) {
      throw new AgentError(422, `خواندن فایل PDF ممکن نیست (خراب یا رمزگذاری‌شده): ${err?.message ?? err}`)
    }
    let extraction
    try {
      extraction = await extractText(pdf, { mergePages: true })
    } catch (err) {
      throw new AgentError(422, `استخراج متن از PDF ناموفق بود: ${err?.message ?? err}`)
    }
    const rawText = Array.isArray(extraction.text) ? extraction.text.join('\n\n') : extraction.text
    const text = normalizeText(rawText)
    const pages = extraction.totalPages ?? pdf?.numPages ?? null
    const words = text ? text.split(/\s+/).length : 0
    this.mark('extract', `${pages ?? '?'} صفحات، ${words} کلمه استخراج شد`, Date.now() - t)
    if (words < 30) {
      throw new AgentError(
        422,
        'متن قابل استخراجی در این PDF پیدا نشد. احتمالاً سند اسکن‌شده/تصویری است و لایه متنی ندارد.'
      )
    }

    // ---- stage 2: PLAN --------------------------------------------------
    t = Date.now()
    const { chunks, truncated } = chunkText(text)
    const strategy = chunks.length > 1 ? 'map-reduce' : 'direct'
    this.mark(
      'plan',
      `استراتژی: ${strategy} با ${chunks.length} بخش${truncated ? ' (سند برای پردازش کوتاه شد)' : ''}`,
      Date.now() - t
    )

    // ---- stage 3: ANALYZE (parallel map) ---------------------------------
    const sectionData = []
    if (strategy === 'direct') {
      t = Date.now()
      const call = await askAI(this.env, directPrompt(chunks[0], LANG_DIRECTIVE[this.lang]), this.trace)
      this.model = call.model
      const parsed = parseJSON(call.text) ?? salvage(call.text)
      sectionData.push({
        summary: asText(parsed.summary),
        key_points: asList(parsed.key_points),
        topics: asList(parsed.topics),
      })
      this.mark('analyze', `تحلیل یک‌مرحله‌ای، ${sectionData[0].key_points.length} نکته کلیدی`, call.ms)
    } else {
      const results = await Promise.all(
        chunks.map((chunk, i) =>
          askAI(this.env, sectionPrompt(chunk, i + 1, chunks.length, LANG_DIRECTIVE[this.lang]), this.trace)
        )
      )
      results.forEach((call, i) => {
        this.model = call.model
        const parsed = parseJSON(call.text) ?? {}
        sectionData.push({ key_points: asList(parsed.key_points), topics: asList(parsed.topics) })
        this.mark(`analyze:${i + 1}/${chunks.length}`, `${asList(parsed.key_points).length} نکته از بخش ${i + 1}`, call.ms)
      })
    }

    // ---- stage 4: SYNTHESIZE (reduce) ------------------------------------
    let summary = strategy === 'direct' ? sectionData[0].summary : ''
    let keyPoints = strategy === 'direct' ? sectionData[0].key_points : []
    let topics = strategy === 'direct' ? sectionData[0].topics : []
    if (strategy === 'map-reduce') {
      t = Date.now()
      const call = await askAI(this.env, synthesisPrompt(sectionData, LANG_DIRECTIVE[this.lang]), this.trace)
      this.model = call.model
      const parsed = parseJSON(call.text) ?? salvage(call.text)
      summary = asText(parsed.summary)
      keyPoints = asList(parsed.key_points)
      topics = asList(parsed.topics)
      this.mark(
        'synthesize',
        `ادغام ${sectionData.reduce((n, s) => n + s.key_points.length, 0)} نکته بخش‌ها در گزارش نهایی`,
        Date.now() - t
      )
    }

    // ---- stage 5: SELF-CHECK ---------------------------------------------
    t = Date.now()
    const allPoints = sectionData.flatMap((s) => s.key_points)
    let repaired = false
    if (keyPoints.length < 3 && allPoints.length) {
      keyPoints = allPoints.slice(0, 12)
      repaired = true
    }
    if (topics.length < 2) {
      topics = [...new Set(sectionData.flatMap((s) => s.topics))].slice(0, 8)
      repaired = repaired || topics.length > 0
    }
    if (summary.length < 80 && allPoints.length) {
      const call = await askAI(
        this.env,
        summaryRepairPrompt(allPoints.slice(0, 16), LANG_DIRECTIVE[this.lang]),
        this.trace
      )
      const fixed = asText(parseJSON(call.text)?.summary ?? call.text).replace(/^["«']+|["»']+$/g, '')
      if (fixed.length > 40) {
        summary = fixed
        repaired = true
      }
    }
    this.mark('self-check', repaired ? 'خروجی ناقص بود و در همان مرحله ترمیم شد' : 'خروجی معتبر است', Date.now() - t)

    return {
      ok: true,
      meta: {
        filename: file.name || 'document.pdf',
        pages,
        words,
        chars: text.length,
        strategy,
        chunks: chunks.length,
        truncated,
        model: this.model,
        language: this.lang,
        elapsed_ms: Date.now() - startedAt,
      },
      summary,
      key_points: keyPoints.slice(0, 15),
      topics: topics.slice(0, 10),
      agent_trace: this.trace,
    }
  }
}

// ------------------------------------------------------------------ HTTP layer

async function handleAnalyze(request, env) {
  // Optional shared-secret protection: enable with `wrangler secret put API_KEY`
  if (env.API_KEY) {
    const provided =
      request.headers.get('authorization') ?? new URL(request.url).searchParams.get('key') ?? ''
    if (provided !== `Bearer ${env.API_KEY}` && provided !== env.API_KEY) {
      return reply({ ok: false, error: 'Unauthorized' }, 401)
    }
  }

  let form
  try {
    form = await request.formData()
  } catch {
    return reply({ ok: false, error: 'بدنه درخواست باید multipart/form-data باشد.' }, 400)
  }

  const file = form.get('file')
  if (!file || typeof file === 'string') {
    return reply({ ok: false, error: 'پارامتر «file» (فایل PDF) الزامی است.' }, 400)
  }
  const name = file.name || 'document.pdf'
  const looksPdf = file.type === 'application/pdf' || /\.pdf$/i.test(name)
  if (!looksPdf) {
    return reply({ ok: false, error: 'فقط فایل PDF پذیرفته می‌شود.' }, 415)
  }
  if (file.size > MAX_FILE_BYTES) {
    return reply({ ok: false, error: 'حجم فایل بیش از حد مجاز (۲۵ مگابایت) است.' }, 413)
  }

  const langRaw = asText(form.get('lang') ?? new URL(request.url).searchParams.get('lang')).toLowerCase() || 'fa'
  const lang = LANG_DIRECTIVE[langRaw] ? langRaw : 'fa'

  try {
    const agent = new PdfInsightAgent(env, lang)
    const result = await agent.run(file)
    return reply(result)
  } catch (err) {
    if (err instanceof AgentError) return reply({ ok: false, error: err.message }, err.status)
    return reply({ ok: false, error: `خطای داخلی: ${err?.message ?? err}` }, 500)
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS })
    }
    const url = new URL(request.url)

    if (url.pathname === '/api/health') {
      return reply({
        ok: true,
        agent: 'pdf-insight-agent',
        version: '1.0.0',
        models: MODELS,
        time: new Date().toISOString(),
      })
    }
    if (url.pathname === '/api/analyze' && request.method === 'POST') {
      return handleAnalyze(request, env)
    }
    if (url.pathname === '/api/analyze' && request.method === 'GET') {
      return reply({
        ok: true,
        usage: 'POST multipart/form-data با فیلدهای file (الزامی، PDF) و lang (fa | en | auto، پیش‌فرض fa)',
      })
    }
    if (request.method === 'GET' && !url.pathname.startsWith('/api/')) {
      return new Response(UI_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', ...CORS },
      })
    }
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  },
}
