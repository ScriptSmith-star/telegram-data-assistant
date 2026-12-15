<div dir="rtl">

# دستیار داده‌ای تلگرام — مجموعه سه‌پروژه‌ای پورتفولیو

[![CI](https://github.com/ScriptSmith-star/telegram-data-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/ScriptSmith-star/telegram-data-assistant/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/Tests-104%20unit%20%2B%208%20smoke-brightgreen)](#تست-و-راستی‌آزمایی)
[![npm audit](https://img.shields.io/badge/npm%20audit-0%20vulnerabilities-brightgreen)](SECURITY.md)

**زبان:** فارسی | [English (README.md)](README.md)

یک مجموعه **سه‌پروژه‌ای، واقعی، قابل اجرا و آفلاین‌محور** برای اتوماسیون، API و مهندسی داده. محور اصلی **Telegram Data Assistant** (ربات تلگرام با دسترسی خصوصی روی Node.js 20 و TypeScript) است که کنار دو پروژه مستقل **Python 3.11+** شامل **MarketPulse API** (سرویس REST با FastAPI) و **LedgerClean ETL** (خط لوله ETL با SQLite Star Schema و گزارش HTML/SVG) قرار گرفته است.

هر سه پروژه **بدون نیاز به توکن تلگرام یا کلید API** و با **پیکربندی صفر** به‌صورت محلی نصب و اجرا می‌شوند.

![پیش‌نمایش متحرک دمو](docs/demo/demo-preview.gif)

> **ویدئوی کامل دمو (HD 1280×720، H.264، ۳۳ ثانیه):** [`docs/demo/telegram-data-assistant-demo.mp4`](docs/demo/telegram-data-assistant-demo.mp4)
> تمامی اسکرین‌شات‌ها و فریم‌های ویدئو مستقیماً از **خروجی واقعی اجرای هر سه پروژه** با دستور `make media` تولید شده‌اند.

---

## سه پروژه مستقل در این مخزن

| # | پروژه | مسیر | پشته فنی | تست و کنترل کیفیت |
| :-: | :--- | :--- | :--- | :--- |
| **۱** | **Telegram Data Assistant** | `/` (ریشه) | Node 20+, TypeScript strict, grammY, SQLite WAL | `tsc`, ESLint, **۵۸ تست Vitest**, **۸/۸ Smoke E2E** |
| **۲** | **MarketPulse API** | [`projects/marketpulse-api/`](projects/marketpulse-api/README.md) | Python 3.11+, FastAPI, Pydantic v2, httpx, SQLite WAL | `ruff`, `mypy --strict`, **۲۶ تست Pytest**, دموی ASGI |
| **۳** | **LedgerClean ETL** | [`projects/ledgerclean-etl/`](projects/ledgerclean-etl/README.md) | Python 3.11+, Pydantic v2, SQLite Star Schema, SVG | `ruff`, `mypy --strict`, **۲۰ تست Pytest**, CLI verify |
| **+** | **یکپارچگی و امنیت** | [`scripts/`](scripts/) | Python 3.11+ و Bash | تست اتصال سه پروژه (ETL → API → Bot) + اسکنر اسرار |

> **شفافیت داده‌های دمو:** در حالت `PROVIDER=mock`، تمام قیمت‌ها، گزارش‌ها و هشدارها به‌وضوح با برچسب `(demo data)` نمایش داده می‌شوند. با تنظیم `PROVIDER=live`، قیمت واقعی رمزارز از CoinGecko و نرخ ارز از `open.er-api.com` دریافت می‌شود.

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

### ۲. پروژه دوم — MarketPulse API (FastAPI)

</div>

```bash
cd projects/marketpulse-api
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
python scripts/demo.py      # اجرای دموی کامل ASGI بدون نیاز به باز کردن پورت
python -m marketpulse       # یا اجرای سرور HTTP به همراه Swagger روی /docs
```

<div dir="rtl">

### ۳. پروژه سوم — LedgerClean ETL (خط لوله داده و گزارش‌ساز)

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

برای اجرای همزمان تمامی بررسی‌های کیفیت، **۱۰۴ تست واحد و یکپارچه**، **۸/۸ تست دود (Smoke)**، **تطبیق مالی سه‌پروژه‌ای** (`$16,119.65` دقیقاً یکسان بین ETL و API)، `npm audit` و اسکنر امنیتی:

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
- **[چک‌لیست امنیت، محرمانگی و کنترل کیفیت](docs/QUALITY_AND_SECURITY_CHECKLIST.fa.md):** نگاشت OWASP API Top 10، مدل تهدید، محافظت CWE-1236 و PII، و دستورالعمل بکاپ/بازیابی SQLite WAL.

</div>
