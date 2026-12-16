<div dir="rtl">

# نمای کلی پورتفولیو فنی

این سند تصویری جامع و کوتاه برای کارفرما، مدیر فنی (CTO) یا ارزیاب استخدامی ارائه می‌دهد و نشان می‌دهد چگونه **سه پروژه مستقل اما هم‌افزا** در این مخزن، چرخه کامل مهندسی نرم‌افزار — از دریافت داده خام تا پردازش، API تحلیلی، ربات تعاملی، تست، امنیت و مستندسازی — را پوشش می‌دهند.

---

## ۱. جدول تطبیق پروژه‌ها و قابلیت‌ها

| پروژه | مسئله‌ای که حل می‌کند | پشته و استاندارد | خروجی قابل لمس |
| :--- | :--- | :--- | :--- |
| **۱. Telegram Data Assistant** (`/`) | نیاز تیم‌ها به دستیار خصوصی تلگرام برای قیمت بازار، هشدار دقیقاً یک‌بار، گزارش دوره‌ای و تحلیل سریع فایل CSV بدون نشت داده به سرویس ثالث | Node.js 24+, TypeScript strict (ESM), grammY, SQLite WAL, `zod` v4, `pino`, `croner` | ربات کامل + شبیه‌ساز آفلاین (`src/simulate.ts`) + سرور `/health` و webhook (`413`/`400`) + قفل تک‌نمونه و بکاپ اتمی WAL + **۶۸ تست Vitest** + **۸/۸ Smoke** |
| **۲. MarketPulse API** (`projects/marketpulse-api` — ماژول همراه) | نیاز به API پایدار و استاندارد برای دریافت نرخ ارز/رمزارز با مقاومت در برابر قطعی بالادست، تحلیل سری زمانی و پروفایلینگ CSV/JSON | Python 3.11+, FastAPI, Pydantic v2, `httpx`, SQLite WAL, Uvicorn | ۱۶ endpoint (OpenAPI `/docs` در prod/staging پیش‌فرض غیرفعال) + `API_KEY` اجباری و `PROVIDER=live` پیش‌فرض + Circuit Breaker + Rate-Limit با پاک‌سازی خودکار + **۳۱ تست Pytest** |
| **۳. LedgerClean ETL** (`projects/ledgerclean-etl` — ماژول همراه) | نیاز به تمیزسازی فایل‌های فروش چندارزی و نامنظم (CSV/TSV/JSON/JSONL) با فرمت‌های متفاوت اروپایی/آمریکایی، حذف تکراری، نام‌مستعارسازی ایمیل (Pseudonymization)، قرنطینه پاک‌سازی‌شده با TTL و تولید گزارش مدیریتی | Python 3.11+, Pydantic v2, SQLite Star Schema, HTML/SVG بدون وابستگی خارجی | ۶ دستور CLI (`ingest`, `report`, `runs`, `quarantine`, `purge-quarantine`, `verify`) + مهاجرت اتمی و بازپرکردن TTL + ۵ خروجی گزارشی + **۲۶ تست Pytest** |

---

## ۲. چگونه این سه پروژه به هم متصل می‌شوند؟

با وجود اینکه هر سه پروژه **کاملاً مستقل** نصب و اجرا می‌شوند، یکپارچگی آن‌ها از طریق `scripts/integration-check.py` به‌صورت خودکار تست می‌شود:

</div>

```mermaid
flowchart LR
    RAW["فایل‌های خام چندارزی<br/>EMEA (CSV; EU) · NA (CSV,) · APAC (JSONL)"]
    LC["پروژه ۳: LedgerClean ETL<br/>اعتبارسنجی · تبدیل ارز · ماسک PII<br/>قرنطینه ردیف‌های خراب"]
    DW[("SQLite Star Schema<br/>fact_orders + dims")]
    CSV["clean_orders.csv<br/>ایمن‌شده در برابر CWE-1236"]
    MP["پروژه ۲: MarketPulse API<br/>آپلود، پروفایل و تجمیع گروهی<br/>+ فید نرخ ارز مقاوم"]
    BOT["پروژه ۱: Telegram Data Assistant<br/>تحلیل سریع /file، هشدار دقیقاً یک‌بار<br/>گزارش روزانه و کنترل دسترسی RBAC"]

    RAW --> LC
    LC --> DW
    LC --> CSV
    MP -. "نرخ FX (--fx-url)" .-> LC
    CSV --> MP
    CSV --> BOT
    MP -. "تطبیق ریالی/دلاری دقیق" .- LC
```

<div dir="rtl">

**نتیجه واقعی آخرین اجرای `scripts/integration-check.py`:**
- `LedgerClean ETL` تعداد **۳ فایل** (۳۱ ردیف خام) را خواند: **۲۴ سفارش تمیز** بارگذاری شد، **۲ تکراری** (درون‌فایلی و بین‌فایلی) حذف شد و **۵ ردیف خراب** با کد دلیل به جدول `quarantine_rows` رفت.
- در اجرای دوم، هر **۳ فایل** از طریق `SHA-256` watermark به‌صورت خودکار رد شدند (`skipped=3`).
- `MarketPulse API` فایل خروجی `clean_orders.csv` را دریافت و پروفایل کرد (`24` ردیف، `0` تکراری) و مجموع سفارش‌های پرداخت‌شده دقیقاً برابر **`$16,119.65`** با گزارش ETL تطبیق پیدا کرد.
- شبیه‌ساز ربات تلگرام نیز فایل `clean_orders.csv` را از طریق `/file` بدون خطا و بدون افشای هیچ ایمیل خامی تحلیل کرد.

---

## ۳. شاخص‌های کیفی و عددی راستی‌آزمایی‌شده

| شاخص | مقدار فعلی | ابزار/دستور راستی‌آزمایی |
| :--- | :---: | :--- |
| تست‌های واحد و یکپارچه (آفلاین / شبیه‌ساز) | **۱۲۵ تست موفق** (۶۸ Vitest + ۵۷ Pytest) | `make verify` |
| سناریوی سرتاسری (E2E Smoke) | **۸ از ۸ موفق** (شامل بازیابی پس از ری‌استارت) | `npm run smoke` |
| تست یکپارچگی سه‌پروژه‌ای | **PASS** (تطبیق سنت‌به‌سنت `$16,119.65`) | `python scripts/integration-check.py` |
| آسیب‌پذیری‌های وابستگی Node و Python | **۰ آسیب‌پذیری** (`npm audit` = ۲۴۵ بسته lockfile؛ `pip-audit` = ۰) | `npm audit --audit-level=low` و `pip-audit` |
| کیفیت و تایپ پایتون | **۰ خطا** در ۲۲ فایل ماژول | `ruff check . && mypy` (`strict`) |
| اسکن اسرار و بهداشت مخزن | **۰ مورد** (توکن، `.env`، فایل DB، `TODO`) | `python scripts/security-check.py` |

---

## ۴. مخزن مکمل در همین حساب GitHub

برای مشاهده نمونه کار مکمل در حوزه **وب فول‌استک (Next.js 16 + PostgreSQL + Drizzle)**، مخزن [`ScriptSmith-star/flowpilot`](https://github.com/ScriptSmith-star/flowpilot) در همین حساب GitHub منتشر شده است. در مخزن فعلی هیچ‌یک از نام‌ها یا پروژه‌های `flowpilot` تکرار نشده و تمرکز به‌طور اختصاصی بر **ربات تلگرام، API تحلیلی FastAPI و خط لوله ETL پایتون** بوده است.

</div>
