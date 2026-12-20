# PDF Insight Agent

ایجنتِ خودکار تحلیل اسناد PDF روی **Cloudflare Workers** — سند را می‌گیرد، **خلاصه**، **نکات کلیدی** و **موضوعات** را تحویل می‌دهد.

این پروژه چت‌بات نیست؛ یک ایجنت متمرکز و بی‌حافظه (stateless) است: یک درخواست = یک گزارش کامل. همه مراحل تصمیم‌گیری و اجرای ایجنت در پاسخ، زیر کلید `agent_trace` گزارش می‌شود.

## معماری ایجنت

| مرحله | کار |
| --- | --- |
| ۱. EXTRACT | استخراج متن از PDF به‌صورت محلی با `unpdf` (بیلد سرورلسِ pdf.js) — بدون هیچ سرویس بیرونی |
| ۲. PLAN | تصمیم‌گیری بر اساس حجم سند: سند کوتاه → تحلیل یک‌مرحله‌ای، سند بلند → بخش‌بندی و Map-Reduce |
| ۳. ANALYZE | استخراج موازیِ نکات هر بخش با **Cloudflare Workers AI** (مدل‌های Llama / GPT-OSS) |
| ۴. SYNTHESIZE | ادغام نکات بخش‌ها در یک گزارش نهایی (خلاصه + نکات کلیدی + موضوعات) |
| ۵. SELF-CHECK | اعتبارسنجی خروجی و ترمیم خودکار اگر خلاصه یا نکات ناقص باشد |

مدل‌ها به‌ترتیب تلاش می‌شوند و در صورت خطا، مدل بعدی جایگزین می‌شود:
`@cf/meta/llama-3.3-70b-instruct-fp8-fast` ← `@cf/openai/gpt-oss-120b` ← `@cf/zai-org/glm-4.7-flash`

## API

### `POST /api/analyze`

بدنه: `multipart/form-data`

| فیلد | الزامی | توضیح |
| --- | --- | --- |
| `file` | بله | فایل PDF (حداکثر ۲۵ مگابایت، باید لایه متنی داشته باشد) |
| `lang` | خیر | زبان گزارش: `fa` (پیش‌فرض) / `en` / `auto` (زبان خودِ سند) |

نمونه:

```bash
curl -X POST https://pdf-insight-agent.<account>.workers.dev/api/analyze \
  -F "file=@report.pdf" \
  -F "lang=fa"
```

پاسخ:

```json
{
  "ok": true,
  "meta": {
    "filename": "report.pdf", "pages": 3, "words": 1620,
    "strategy": "map-reduce", "chunks": 2, "truncated": false,
    "model": "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "language": "fa", "elapsed_ms": 14320
  },
  "summary": "…",
  "key_points": ["…", "…"],
  "topics": ["…", "…"],
  "agent_trace": [
    { "step": "extract", "detail": "3 صفحات، 1620 کلمه استخراج شد", "ms": 240 },
    { "step": "plan", "detail": "استراتژی: map-reduce با 2 بخش", "ms": 1 },
    { "step": "analyze:1/2", "detail": "8 نکته از بخش 1", "ms": 6120 },
    { "step": "synthesize", "detail": "ادغام 16 نکته بخش‌ها در گزارش نهایی", "ms": 7800 },
    { "step": "self-check", "detail": "خروجی معتبر است", "ms": 0 }
  ]
}
```

### بقیه مسیرها

- `GET /` → رابط وب (آپلود و مشاهده گزارش)
- `GET /api/health` → بررسی سلامت سرویس
- `GET /api/analyze` → راهنمای استفاده

کدهای خطا: `400` فایل ارسال نشده / `413` حجم زیاد / `415` فایل غیر PDF / `422` PDF بدون لایه متنی یا خراب / `502` خطای مدل AI / `401` کلید API نادرست (در صورت فعال‌بودن)

## دیپلوی

سه راه برای آنلاین‌کردن:

**۱) با wrangler (پیشنهادی):** یک API Token با پرمیشن‌های `Workers Scripts: Edit` و `Account Settings: Read` بسازید و:

```bash
CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account-id> npx wrangler deploy
```

**۲) با دکمه دیپلوی:** [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Swords-Knight/Agent)

**۳) با GitHub Actions:** در تنظیمات ریپو (Settings → Secrets and variables → Actions) دو secret بسازید (`CLOUDFLARE_API_TOKEN` و `CLOUDFLARE_ACCOUNT_ID`) و یک workflow با این محتوا اجرا کنید:

```yaml
name: Deploy to Cloudflare Workers
on: [push]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci
      - run: npx wrangler deploy
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

پس از دیپلوی، سرویس روی `https://pdf-insight-agent.<subdomain>.workers.dev` در دسترس است.

## تست بدون دیپلوی

می‌توانید کل خط تولید ایجنت را بدون دیپلوی و با همان کد Worker به‌صورت محلی تست کنید (اتصال به Workers AI از طریق REST):

```bash
CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account-id> \
  node test/test_agent_local.mjs test/sample.pdf fa
```

## ساختار پروژه

```
├── wrangler.jsonc               # تنظیمات Worker (اتصال Workers AI)
├── src/index.js                 # منطق ایجنت (extract → plan → analyze → synthesize → self-check) + API + رابط وب
├── test/make_sample_pdf.py      # تولید سند نمونه برای تست
└── test/test_agent_local.mjs    # تست end-to-end محلی (بدون نیاز به دیپلوی)
```

## محدودیت‌ها

- بیش از حدود ۹۶ هزار نویسه (حدود ۳۰ تا ۴۵ صفحه) پردازش نمی‌شود و سند کوتاه می‌شود (در پاسخ `truncated: true`).
- PDFهای اسکن‌شدهٔ خالص (بدون لایه متنی) پشتیبانی نمی‌شوند.
- روی پلن رایگان Cloudflare، اسناد خیلی بزرگ ممکن است به محدودیت CPU بخورد؛ برای اسناد حجیم پلن پولی توصیه می‌شود.

## امنیت (اختیاری)

به‌طور پیش‌فرض endpoint عمومی است. برای فعال‌کردن کلید اشتراکی:

```bash
npx wrangler secret put API_KEY
```

پس از آن همه درخواست‌ها باید هدر `Authorization: Bearer <API_KEY>` داشته باشند.

## لایسنس

[MIT](./LICENSE)
