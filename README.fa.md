<div dir="rtl">

# دستیار داده‌ای تلگرام (Telegram Data Assistant) + ماژول‌های همراه

[![CI](https://github.com/ScriptSmith-star/telegram-data-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/ScriptSmith-star/telegram-data-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/Tests-128%20unit%20%2B%208%20smoke-brightgreen)](#تست-و-راستی‌آزمایی)
[![npm audit](https://img.shields.io/badge/npm%20audit-0%20vulnerabilities-brightgreen)](SECURITY.md)

**زبان:** فارسی | [English (README.md)](README.md)

پروژه اصلی این مخزن **Telegram Data Assistant** (ربات تلگرام با دسترسی خصوصی روی **Node.js 24+**، TypeScript strict ESM، grammY و SQLite WAL) است.

> **توضیح شفاف درباره محدوده مخزن:** پوشه‌های `projects/marketpulse-api/` و `projects/ledgerclean-etl/` **ماژول‌های همراه (Python 3.11+)** هستند که در جریان توسعه اولیه کنار ربات اضافه شده‌اند و به‌دلیل اشتراک قرارداد ۱۸ دارایی و تست یکپارچگی فعلاً در این مخزن نگه‌داری می‌شوند (در صورت تمایل در آینده می‌توان آن‌ها را به مخازن جداگانه منتقل کرد). این دو ماژول به‌طور جداگانه به‌عنوان سرویس‌های تولیدی مستقل تأیید نشده‌اند و در صورت استقرار باید با پیکربندی امنیتی خود (`API_KEY` و `LEDGERCLEAN_PII_SALT`) اجرا شوند.

در محیط توسعه (`development`)، هر سه بخش **بدون نیاز به توکن تلگرام یا کلید API** و با شبیه‌ساز/داده `mock` اجرا می‌شوند؛ در محیط‌های `staging` و `production` هر سه بخش به‌صورت **fail-closed** عمل می‌کنند و بدون تنظیم کلیدها/اسرار معتبر متوقف می‌شوند (`PROVIDER=live` پیش‌فرض و `mock` رد می‌شود).

![پیش‌نمایش متحرک دمو](docs/demo/demo-preview.gif)

> **ویدئوی کامل دمو (HD 1280×720، H.264، ۳۳ ثانیه):** [`docs/demo/telegram-data-assistant-demo.mp4`](docs/demo/telegram-data-assistant-demo.mp4)
> تمامی اسکرین‌شات‌ها و فریم‌های ویدئو مستقیماً از **خروجی واقعی اجرای هر سه بخش** با دستور `make media` تولید شده‌اند.

---

## اجزای این مخزن

| # | بخش | نقش | مسیر | پشته فنی | تست و کنترل کیفیت (آفلاین / شبیه‌ساز) |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **۱** | **Telegram Data Assistant** | پروژه اصلی | `/` (ریشه) | Node 24+, TypeScript strict, grammY, SQLite WAL | `tsc`, ESLint, **۷۱ تست Vitest**, **۸/۸ Smoke E2E** |
| **۲** | **MarketPulse API** | ماژول همراه | [`projects/marketpulse-api/`](projects/marketpulse-api/README.md) | Python 3.11+, FastAPI, Pydantic v2, httpx, SQLite WAL | `ruff`, `mypy --strict`, **۳۱ تست Pytest**, دموی ASGI |
| **۳** | **LedgerClean ETL** | ماژول همراه | [`projects/ledgerclean-etl/`](projects/ledgerclean-etl/README.md) | Python 3.11+, Pydantic v2, SQLite Star Schema, SVG | `ruff`, `mypy --strict`, **۲۶ تست Pytest**, CLI verify |
| **+** | **یکپارچگی و امنیت** | راستی‌آزمایی | [`scripts/`](scripts/) | Python 3.11+ و Bash | تطبیق دقیق JSON (ETL → API → Bot) + اسکنر اسرار |

> **شفافیت تست و داده‌های دمو:**
> - در حالت `PROVIDER=mock`، تمام قیمت‌ها، گزارش‌ها و هشدارها با برچسب `(demo data)` نمایش داده می‌شوند.
> - **تست‌های CI روی `MockTelegramTransport` (شبیه‌ساز) اجرا می‌شوند، نه سرور واقعی تلگرام.** پیش از انتشار نهایی، چک‌لیست تست Staging و Webhook را در [`docs/STAGING_AND_WEBHOOK.fa.md`](docs/STAGING_AND_WEBHOOK.fa.md) اجرا کنید.
> - در LedgerClean ETL، هش ایمیل با Salt به‌معنای **نام‌مستعارسازی (Pseudonymization)** است، نه ناشناس‌سازی کامل؛ همچنین ردیف‌های قرنطینه بدون PII خام و همراه با دوره نگه‌داری (TTL پیش‌فرض ۳۰ روز) ذخیره می‌شوند.

---

## گالری اسکرین‌شات‌ها (خروجی واقعی اجرا)

| خوش‌آمدگویی و کنترل دسترسی (RBAC) | قیمت لحظه‌ای، هشدار یک‌بار و گزارش |
| :---: | :---: |
| ![Welcome](docs/screenshots/welcome.png) | ![Market & Alerts](docs/screenshots/report-and-alert.png) |

| پروفایل خودکار CSV و بینش‌ها | مجموعه پروژه‌های پایتون (API و ETL) |
| :---: | :---: |
| ![CSV Summary](docs/screenshots/csv-summary.png) | ![Python Suite](docs/screenshots/python-suite.png) |

| مدیریت خطا، سلامت سرویس و امنیت |
| :---: |
| ![Security & Health](docs/screenshots/security-errors-health.png) |

---

## اجرای سریع (آفلاین و بدون پیکربندی)

### ۱. پروژه اول — ربات تلگرام (شبیه‌ساز تعاملی آفلاین)

</div>

```bash
npm install
npm run migrate
npm run simulate
```

<div dir="rtl">

برای اتصال به تلگرام واقعی، فایل `.env.example` را به `.env` کپی کرده و `BOT_TOKEN` و `OWNER_TELEGRAM_ID` را تنظیم کنید (`npm run dev`).

### ۲. ماژول همراه — MarketPulse API (FastAPI)

</div>

```bash
cd projects/marketpulse-api
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
python scripts/demo.py      # اجرای دموی کامل ASGI بدون نیاز به باز کردن پورت
python -m marketpulse       # یا اجرای سرور HTTP به همراه Swagger روی /docs
```

<div dir="rtl">

### ۳. ماژول همراه — LedgerClean ETL (خط لوله داده و گزارش‌ساز)

</div>

```bash
cd projects/ledgerclean-etl
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
python -m ledgerclean ingest --input samples --db ./data/warehouse.db
python -m ledgerclean ingest --input samples --db ./data/warehouse.db   # تست Idempotency (۳/۳ رد می‌شود)
python -m ledgerclean report --db ./data/warehouse.db --out ./out
python -m ledgerclean verify --db ./data/warehouse.db
```

<div dir="rtl">

---

## تست و راستی‌آزمایی

برای اجرای همزمان تمامی بررسی‌های کیفیت، **۱۲۸ تست واحد و یکپارچه**، **۸/۸ تست دود (Smoke)**، **تطبیق مالی و رکوردی مبتنی بر JSON** (`$16,119.65` paid دقیقاً یکسان بین ETL و API، بررسی ۲۲ توکن ایمیل نمونه با ۰ نشت، و جمع کل ۲۴ ردیف بین ETL، API و شبیه‌ساز ربات)، `npm audit`، `pip-audit` و اسکنر امنیتی:

</div>

```bash
make verify
# یا: bash scripts/verify-all.sh
```

<div dir="rtl">

---

## فهرست مستندات فارسی

- **[نمای کلی پورتفولیو](docs/PORTFOLIO_OVERVIEW.fa.md):** معرفی هر سه پروژه، معماری یکپارچه، دستاوردهای عددی و لینک پروژه مکمل `flowpilot`.
- **[سناریوی دموی زنده](docs/DEMO_SCRIPT.fa.md):** راهنمای گام‌به‌گام ارائه ۵ تا ۷ دقیقه‌ای برای کارفرما + نقشه جایگزین در صورت قطعی شبکه.
- **[تعریف محدوده و تخمین زمان](docs/SCOPE_AND_ESTIMATES.fa.md):** جدول In/Out-of-Scope، شکست کار (WBS) با تخمین سه‌نقطه‌ای PERT، مایلستون‌ها، مدیریت تغییر، ثبت ریسک و پرسش‌نامه کشف نیاز.
- **[پیشنهاد فنی اختصاصی](docs/TECHNICAL_PROPOSAL.fa.md):** پروپوزال کامل و آماده ارائه به کارفرما (KPI، نمودار Mermaid، توجیه فنی، SLA) + ۳ قالب کوتاه و آماده ارسال.
- **[راهنمای تست Staging، Webhook و بکاپ SQLite](docs/STAGING_AND_WEBHOOK.fa.md):** چک‌لیست تست روی تلگرام واقعی (بدون داده واقعی)، تنظیم HTTPS Webhook با Secret ≥۳۲ بایت، جلوگیری از اجرای هم‌زمان و دستورات بکاپ/بازیابی WAL.
- **[چک‌لیست امنیت، محرمانگی و کنترل کیفیت](docs/QUALITY_AND_SECURITY_CHECKLIST.fa.md):** نگاشت OWASP API Top 10، مدل تهدید، محافظت CWE-1236 و PII (نام‌مستعارسازی + قرنطینه پاک‌سازی‌شده)، و دستورالعمل بکاپ/بازیابی SQLite WAL.

</div>
