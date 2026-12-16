<div dir="rtl">

# سناریوی دموی زنده (۵ تا ۷ دقیقه)

این راهنما برای ارائه زنده و بدون استرس به کارفرما یا تیم فنی طراحی شده است. تمام مراحل به‌صورت **۱۰۰٪ آفلاین** و بدون نیاز به اینترنت، توکن تلگرام یا کلید API اجرا می‌شوند.

---

## پیش‌نیاز پیش از جلسه (۳۰ ثانیه)

پیش از شروع جلسه، تنها یک بار ترمینال را پاک و آماده کنید:

</div>

```bash
rm -rf /tmp/live-demo && mkdir -p /tmp/live-demo
make verify   # اطمینان از سبز بودن هر ۱۲۸ تست و ۸/۸ smoke
```

<div dir="rtl">

---

## بخش ۱ — ربات تلگرام: کنترل دسترسی و قیمت بازار (۲ دقیقه)

**پیام کلیدی برای کارفرما:** *«ربات به‌طور پیش‌فرض خصوصی است؛ حتی اگر آیدی آن پخش شود، هیچ‌کس بدون تایید مدیر یا کد دعوت یک‌بارمصرف به داده دسترسی ندارد.»*

</div>

```bash
npm run simulate -- --db /tmp/live-demo/bot.db
```

<div dir="rtl">

داخل شبیه‌ساز به‌ترتیب اجرا کنید:

</div>

```text
/as 222222222 Sara
/price BTC              # مسدود می‌شود و دکمه [Request access] نمایش می‌دهد
/click 1                # ارسال درخواست دسترسی (با کلید یکتا، بدون اسپم به ادمین)
/as 100000001 Owner
/click 1                # تایید عضویت سارا
/as 222222222 Sara
/price BTC              # نمایش قیمت با برچسب واضح (demo data)
/convert 0.5 BTC EUR    # تبدیل غیرمستقیم از طریق USD
/watch add BTC ETH EUR
```

<div dir="rtl">

---

## بخش ۲ — هشدار دقیقاً یک‌بار و تحلیل CSV (۱.۵ دقیقه)

**پیام کلیدی برای کارفرما:** *«هشدار و صف ارسال (Outbox) در یک تراکنش SQLite ثبت می‌شوند؛ حتی اگر سیستم وسط کار ری‌استارت شود، هشدار تکراری ارسال نمی‌شود.»*

</div>

```text
/as 100000001 Owner
/simulate BTC 65000
/as 222222222 Sara
/alert BTC > 66000
/as 100000001 Owner
/simulate BTC 67500     # هشدار بلافاصله ارزیابی و یک‌بار ارسال می‌شود
/jobs                   # تأیید نبود ارسال تکراری در چرخهٔ زمان‌بند
/jobs                   # سکوت کامل (بدون ارسال تکراری!)
/as 222222222 Sara
/report today           # جدول واچ‌لیست سارا با اسپارک‌لاین و دکمه Export CSV
/file samples/sales.csv # تحلیل ۵۰×۱۰: تشخیص ۲ تکراری، ۶ ایمیل خالی و مقادیر پرت >3σ
/click 1                # خروجی خلاصه CSV ایمن‌شده در برابر فرمول (CWE-1236)
```

<div dir="rtl">

---

## بخش ۳ — مدیریت خطا بدون افشای Stack Trace (۴۵ ثانیه)

</div>

```text
/as 100000001 Owner
/simulate fail          # شبیه‌سازی قطعی API بالادست
/price ADA              # کاربر فقط کد پیگیری خوانا مثل ERR-XXXXXX می‌بیند
/simulate reset
/errors                 # فهرست خطاهای اخیر برای ادمین
/health                 # وضعیت سرویس، دیتابیس و Circuit Breaker
/quit
```

<div dir="rtl">

---

## بخش ۴ — ماژول‌های همراه پایتون: API و ETL (۱.۵ دقیقه)

**پیام کلیدی برای کارفرما:** *«علاوه بر ربات اصلی تلگرام، دو ماژول همراه پایتون (برای API تحلیلی و پاک‌سازی داده‌های چندارزی) هم در همین مخزن اضافه شده‌اند که با قرارداد مشترک ۱۸ دارایی و تست یکپارچگی دقیق کار می‌کنند (این دو ماژول به‌طور جداگانه به‌عنوان سرویس تولیدی مستقل تأیید نشده‌اند).»*

</div>

```bash
# ماژول همراه ۱: MarketPulse API (FastAPI)
.venv/bin/python projects/marketpulse-api/scripts/demo.py

# ماژول همراه ۲: LedgerClean ETL (اجرای اول + اجرای دوم برای نمایش Idempotency)
# نکته: در محیط توسعه بدون LEDGERCLEAN_PII_SALT یک نمک موقت ساخته می‌شود؛ در staging/production تنظیم آن الزامی است.
PYTHONPATH=projects/ledgerclean-etl .venv/bin/python -m ledgerclean ingest --input projects/ledgerclean-etl/samples --db /tmp/live-demo/wh.db
PYTHONPATH=projects/ledgerclean-etl .venv/bin/python -m ledgerclean ingest --input projects/ledgerclean-etl/samples --db /tmp/live-demo/wh.db
PYTHONPATH=projects/ledgerclean-etl .venv/bin/python -m ledgerclean report --db /tmp/live-demo/wh.db --out /tmp/live-demo/out
PYTHONPATH=projects/ledgerclean-etl .venv/bin/python -m ledgerclean quarantine --db /tmp/live-demo/wh.db

# تست یکپارچگی بین‌ماژولی (ETL -> API -> Bot)
.venv/bin/python scripts/integration-check.py
```

<div dir="rtl">

نکات طلایی که هنگام نشان دادن خروجی به آن اشاره کنید:
1. فایل `orders_emea.csv` دارای UTF-8 BOM، جداکننده `;`، اعشار اروپایی (`2.400,00`) و فرمول مخرب (`=CMD|...`) است — در خروجی `clean_orders.csv` به `'=CMD|...` خنثی می‌شود.
2. هیچ ایمیل خامی در جدول‌های تمیز و خروجی CSV وجود ندارد (`s***r@n***.example` + هش SHA-256 با نمک).
3. فایل `/tmp/live-demo/out/report.html` را می‌توانید در مرورگر باز کنید؛ کاملاً آفلاین و دارای نمودارهای SVG داخلی است.

---

## بخش ۵ — نقشه جایگزین (در صورت محدودیت محیط یا زمان کوتاه)

- **اگر تنها ۱ دقیقه زمان دارید:** ویدئوی آماده [`docs/demo/telegram-data-assistant-demo.mp4`](demo/telegram-data-assistant-demo.mp4) (۳۳ ثانیه، HD) را پخش کنید و خروجی `npm run smoke` (۸/۸ سبز) را نشان دهید.
- **اگر بازتولید رسانه نیاز بود:** دستور `make media` تمام ۵ اسکرین‌شات، MP4 و GIF را از صفر و با اجرای زنده کد بازسازی می‌کند.

</div>
