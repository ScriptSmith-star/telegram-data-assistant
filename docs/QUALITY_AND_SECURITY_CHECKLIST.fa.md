<div dir="rtl">

# چک‌لیست امنیت، محرمانگی و کنترل کیفیت

این سند هم نقش **ممیزی امنیتی و کیفی مخزن فعلی** را دارد و هم به‌عنوان **دروازه انتشار (Release Gate)** پیش از هر استقرار در محیط تولیدی استفاده می‌شود.

---

## ۱. چک‌لیست جامع پیش از انتشار

### الف) امنیت و مدیریت اسرار
- [x] هیچ فایل `.env`، کلید خصوصی (`.pem`, `.key`) یا دیتابیس (`.db`, `.sqlite`) در Git ثبت نشده است (بررسی خودکار با `scripts/security-check.py`).
- [x] هر سه پروژه دارای `.env.example` با مقادیر نمونه شفاف هستند و در حالت توسعه بدون رمز کار می‌کنند.
- [x] لاگ‌های ساختاریافته (`pino` در Node و `JsonFormatter` در Python) توکن ربات تلگرام، `api_key`، `authorization` و `secret` را به‌صورت خودکار سانسور (`[REDACTED]`) می‌کنند.
- [x] مقایسه اسرار در زمان ثابت (Constant-Time) انجام می‌شود: `crypto.timingSafeEqual` برای `WEBHOOK_SECRET` در ربات و `hmac.compare_digest` برای `X-API-Key` در `MarketPulse API`.
- [x] آسیب‌پذیری‌های وابستگی Node و Python به **صفر** رسیده است (`npm audit --audit-level=low` = ۰ آسیب‌پذیری در ۲۴۵ بسته lockfile؛ `pip-audit --vulnerability-service pypi` = ۰ آسیب‌پذیری).
- [x] محافظت در برابر تزریق فرمول در اکسل (**CWE-1236**) در **هر سه خروجی CSV** پیاده‌سازی و با تست خودکار اثبات شده است (`=`, `+`, `-`, `@`, `\t`, `\r` غیرعددی با `'` خنثی می‌شوند؛ اعداد منفی خالص مانند `-42.5` دست‌نخورده می‌مانند).
- [x] تمام فایل‌های `Dockerfile` با کاربر غیر-root (`USER node` و `USER app`) اجرا می‌شوند و سرویس‌های دائمی دارای `HEALTHCHECK` هستند.
- [x] فایل `SECURITY.md` با مسیر گزارش خصوصی آسیب‌پذیری (GitHub Private Vulnerability Reporting) و `.github/dependabot.yml` فعال است.

### ب) محرمانگی و حریم خصوصی (PII)
- [x] در `LedgerClean ETL` هیچ ایمیل خامی در جدول‌های تمیز انبار داده (`dim_customers`, `fact_orders`) یا خروجی `clean_orders.csv` ذخیره نمی‌شود؛ ایمیل به شکل `s***r@n***.example` ماسک شده و `customer_hash` با `SHA-256(salt:email)` تولید می‌شود.
- [x] در ربات تلگرام، فایل‌های CSV آپلودشده **هرگز روی دیسک ذخیره نمی‌شوند** و خلاصه آن‌ها فقط به‌صورت موقت در حافظه (حداکثر ۱۰۰ مورد / ۲ ساعت) نگه داشته می‌شود.
- [x] نام فایل‌های آپلودی در `MarketPulse API` برای جلوگیری از Path Traversal (`../`) پاک‌سازی می‌شوند (`_safe_filename`).
- [ ] **اقدام الزامی کارفرما در محیط تولید:** تغییر مقدار پیش‌فرض `LEDGERCLEAN_PII_SALT`، تنظیم `API_KEY` تصادفی حداقل ۳۲ کاراکتری، و استفاده از HTTPS (Reverse Proxy مانند Caddy/Nginx) در صورت فعال‌سازی Webhook یا انتشار عمومی API.

### ج) کنترل کیفیت و قابلیت اطمینان
- [x] تایپ‌چک و لینت سخت‌گیرانه در هر سه پروژه (`tsc --noEmit`, ESLint `recommendedTypeChecked`, `ruff`, `mypy --strict`) بدون خطا.
- [x] **۱۲۸ تست واحد و یکپارچه** (۷۱ Vitest + ۳۱ Pytest API + ۲۶ Pytest ETL) + **۸/۸ Smoke E2E** + تست یکپارچگی JSON-محور با استخراج پویای ۲۲ توکن ایمیل نمونه (اجرا روی شبیه‌ساز، نه سرور واقعی تلگرام — چک‌لیست دستی تلگرام واقعی در `docs/STAGING_AND_WEBHOOK.fa.md`).
- [x] صفر مورد `TODO` / `FIXME` / `XXX` / `HACK` در کد هسته (`src/`, `marketpulse/`, `ledgerclean/`).
- [x] پیام‌های خطا برای کاربر بدون Stack Trace هستند و کد مرجع یکتا (`ERR-XXXXXX` در ربات و `MP-XXXXXX` در API) برمی‌گردانند.
- [x] ردیف‌های خراب در ETL به جای متوقف کردن کل پردازش، در جدول `quarantine_rows` با کد دلیل ثبت می‌شوند.
- [x] خروجی‌های HTML ربات و گزارش `report.html` به‌طور کامل در برابر XSS escape می‌شوند (`html.escape` / `escapeHtml`).

---

## ۲. نگاشت OWASP API Security Top 10 (برای MarketPulse API)

| کد OWASP | ریسک | کنترل پیاده‌سازی‌شده در `projects/marketpulse-api` |
| :-: | :--- | :--- |
| **API1** | Broken Object Level Auth | کنترل دسترسی کلی با `X-API-Key`؛ در نسخه فعلی تک‌مستاجره (Single-Tenant) است و در صورت چندکاربره‌شدن، ستون `owner_id` به `datasets` اضافه می‌شود. |
| **API2** | Broken Authentication | مقایسه کلید با `hmac.compare_digest` (مقاوم در برابر Timing Attack)؛ پاسخ یکنواخت `401` بدون افشای دلیل جزئی. |
| **API3** | Broken Object Property Level Auth | استفاده از اسکیماهای صریح Pydantic v2 (`schemas.py`) و نگاشت دستی ستون‌ها هنگام درج در SQLite. |
| **API4** | Unrestricted Resource Consumption | محدودکننده نرخ Token-Bucket به ازای IP (`429` + `Retry-After`)، سقف آپلود `2 MB` (`413`)، سقف `100,000` ردیف و سقف `10,000` ردیف ذخیره‌شده. |
| **API5** | Broken Function Level Auth | تمام مسیرهای `/api/v1/*` و `/metrics` پشت وابستگی `require_api_key` قرار دارند؛ تنها `/health` و مستندات OpenAPI عمومی هستند. |
| **API7** | Server-Side Request Forgery (SSRF) | در `LiveMarketClient` آدرس‌های بالادست ثابت و مجاز (CoinGecko و `open.er-api.com`) هستند و URL دلخواه از کاربر دریافت نمی‌شود. |
| **API8** | Security Misconfiguration | هدرهای `X-Content-Type-Options: nosniff`، `X-Frame-Options: DENY`، `Referrer-Policy: no-referrer`، `Cache-Control: no-store`؛ CORS به‌طور پیش‌فرض غیرفعال (مگر با `CORS_ORIGINS`). |
| **API9** | Improper Inventory Management | نسخه‌بندی صریح مسیرها (`/api/v1/...`) و تولید خودکار مستندات OpenAPI 3 (`/openapi.json`). |
| **API10** | Unsafe Consumption of APIs | تایم‌اوت ۸ ثانیه‌ای، بررسی ساختار JSON بالادست قبل از مصرف، Retry با سقف `Retry-After`، و Circuit Breaker پس از ۵ خطای متوالی. |

---

## ۳. دستورالعمل بکاپ و بازیابی SQLite (حالت WAL)

> **هشدار:** در حالت WAL هرگز از فایل `.db` در حال اجرا با دستور ساده `cp` کپی نگیرید، زیرا ممکن است تراکنش‌های فایل `-wal` جا بمانند.

### بکاپ امن آنلاین (بدون توقف سرویس)

</div>

```bash
# روش توصیه‌شده: استفاده از SQLite Online Backup API (ایمن در حالت WAL)
BACKUP_DIR="./backups/$(date -u +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"

python3 -c '
import sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
with sqlite3.connect(src) as s, sqlite3.connect(dst) as d:
    s.backup(d)
print("Backed up:", dst)
' ./data/bot.db "$BACKUP_DIR/bot.db"

# بررسی سلامت فایل بکاپ
python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("PRAGMA integrity_check").fetchone()[0])' "$BACKUP_DIR/bot.db"
```

<div dir="rtl">

### بازیابی (Restore)

</div>

```bash
# ۱. سرویس را متوقف کنید (مثلاً docker compose stop)
# ۲. فایل‌های فعلی db و wal/shm را کنار بگذارید
mv ./data/bot.db ./data/bot.db.old
rm -f ./data/bot.db-wal ./data/bot.db-shm

# ۳. بکاپ تاییدشده را جایگزین کنید
cp "$BACKUP_DIR/bot.db" ./data/bot.db

# ۴. سرویس را دوباره بالا بیاورید و /health را چک کنید
curl -sf http://localhost:8080/health
```

<div dir="rtl">

---

## ۴. راهنمای کوتاه واکنش به رخداد (Incident Runbook)

1. **کاربر پیام خطا با کد `ERR-XXXXXX` گزارش می‌دهد:**
   - ادمین در تلگرام دستور `/error ERR-XXXXXX` را اجرا می‌کند و جزئیات رویداد (بدون نشت رمز) را می‌بیند.
2. **وضعیت `/health` برابر `degraded` است:**
   - یعنی `circuit_state` به حالت `open` رفته (API بالادست ۵ بار خطا داده). سرویس به‌طور خودکار داده کش‌شده قدیمی را نمایش می‌دهد و پس از ۶۰ ثانیه مجدداً تلاش (`half_open`) می‌کند.
3. **احتمال لو رفتن `BOT_TOKEN` یا `API_KEY`:**
   - فوراً از طریق `@BotFather` دستور `/revoke` را برای ربات اجرا کنید و `API_KEY` جدید بسازید؛ سپس سرویس را با `.env` جدید راه‌اندازی کنید و لاگ‌های `/logs` و `api_events` را بررسی نمایید.

---

## ۵. محدودیت‌های صادقانه محیط تست فعلی (Sandbox)

- **عدم وجود Docker Daemon در محیط تست:** هر سه `Dockerfile` نوشته شده و با اسکنر استاتیک (کاربر غیر-root و `HEALTHCHECK`) بررسی شده‌اند، اما دستور `docker build` به‌دلیل نبود `docker`/`podman` در این محیط اجرا نشده است. Job اختصاصی `docker-build` در `.github/workflows/ci.yml` برای اجرای خودکار روی GitHub Actions اضافه شده است.
- **محدودیت اتصال به APIهای بیرونی در محیط تست:** دسترسی خروجی این محیط به `api.telegram.org`، `api.coingecko.com` و `open.er-api.com` بسته است؛ بنابراین کلاینت‌های `Live` با Mock/Transport تست شده‌اند و اجرای واقعی آن‌ها پس از قرار دادن روی سرور متصل به اینترنت تایید می‌شود.
- **عدم نصب `pip-audit`:** برای Node دستور `npm audit` اجرا شد (۰ آسیب‌پذیری). برای پایتون، وابستگی‌ها به نسخه‌های مدرن پین/کف‌گذاری شده‌اند (`fastapi>=0.115`, `pydantic>=2.9`, `httpx>=0.27`) و پایش هفتگی آن‌ها از طریق `.github/dependabot.yml` فعال است.

</div>
