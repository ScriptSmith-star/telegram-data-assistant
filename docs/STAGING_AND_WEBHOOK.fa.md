<div dir="rtl">

# راهنمای تست روی تلگرام واقعی (Staging)، راه‌اندازی Webhook و بازیابی SQLite

> **شفافیت وضعیت تست:** در محیط سندباکس توسعه و در GitHub Actions CI، تمام تست‌های ربات روی **`MockTelegramTransport` (شبیه‌ساز آفلاین)** اجرا می‌شوند (دسترسی خروجی سندباکس به `api.telegram.org` مسدود است). بنابراین CI قبولی اتصال واقعی به سرورهای تلگرام را **تضمین نمی‌کند**؛ پیش از انتشار نهایی، اجرای چک‌لیست زیر روی یک محیط Staging ضروری است.

---

## ۱. پیش‌نیازهای محیط Staging

- **ربات تست مجزا:** در `@BotFather` یک ربات اختصاصی برای Staging بسازید (هرگز از توکن ربات Production استفاده نکنید).
- **ممنوعیت داده‌های واقعی:** از **هیچ حساب کاربری مشتری واقعی یا فایل CSV حاوی اطلاعات واقعی** استفاده نکنید.
- **دو حساب تلگرام تست:** یک حساب به‌عنوان `Owner` و یک حساب دوم برای تست کنترل دسترسی (RBAC).
- **تولید Secret امن برای Webhook (حداقل ۳۲ بایت، بدون مقدار نمونه):**

</div>

```bash
openssl rand -hex 32
```

<div dir="rtl">

---

## ۲. پیکربندی `.env` در Staging / Production

ربات در هر دو حالت `NODE_ENV=staging` و `NODE_ENV=production` به‌صورت **fail-closed** عمل می‌کند (اگر `BOT_TOKEN` یا `OWNER_TELEGRAM_ID` خالی، نمونه، کم‌آنتروپی یا برابر `100000001` باشد، یا `DEMO_MODE=true` یا `PROVIDER=mock` تنظیم شود، یا `WEBHOOK_URL` از `http://`، دامنه `*.example.com` یا مسیر `/health` استفاده کند، فرآیند با خطا متوقف می‌شود و وارد شبیه‌ساز نمی‌شود).

</div>

```env
NODE_ENV=production
BOT_TOKEN=<TOKEN_FROM_BOTFATHER>
OWNER_TELEGRAM_ID=<YOUR_NUMERIC_TELEGRAM_ID>
DATABASE_PATH=/app/data/bot.db
PROVIDER=live
DEMO_MODE=false
POLL_INTERVAL_SEC=60
DEFAULT_TZ=UTC
LOG_LEVEL=info
PORT=8080

# فقط در حالت Webhook (برای Long Polling خالی بگذارید):
# WEBHOOK_URL=https://staging-bot.yourdomain.tld/telegram/webhook
# WEBHOOK_SECRET=<64-char-hex-from-openssl-rand-hex-32>
```

<div dir="rtl">

---

## ۳. راه‌اندازی HTTPS Webhook (پشت Reverse Proxy)

ربات روی `PORT` (پیش‌فرض `8080`) یک سرور HTTP داخلی با مسیر `GET /health` و مسیر Webhook (در صورت تنظیم `WEBHOOK_URL`) اجرا می‌کند. **TLS باید روی Reverse Proxy (مانند Nginx، Caddy یا Traefik) خاتمه یابد** و در `NODE_ENV=production` تنها نشانی‌های `https://` پذیرفته می‌شوند.

نمونه Caddyfile حداقلی:

</div>

```caddyfile
staging-bot.yourdomain.tld {
    handle /telegram/webhook {
        reverse_proxy 127.0.0.1:8080
    }
    handle /health {
        reverse_proxy 127.0.0.1:8080
    }
    respond 404
}
```

<div dir="rtl">

پس از بالا آمدن ربات، ثبت Webhook و رد درخواست بدون Secret را بررسی کنید:

</div>

```bash
# بررسی وضعیت Webhook در تلگرام (مطمئن شوید last_error_message خالی است)
curl -s "https://api.telegram.org/bot${BOT_TOKEN}/getWebhookInfo" | jq .

# درخواست بدون هدر Secret باید 401 برگرداند
curl -i -X POST "https://staging-bot.yourdomain.tld/telegram/webhook" \
  -H "Content-Type: application/json" \
  -d '{"update_id":1}'
```

<div dir="rtl">

---

## ۴. چک‌لیست تست دستی پیش از انتشار (Staging)

- [ ] **کنترل دسترسی:** کاربر ناشناس `/price BTC` را ارسال کند → پیام رد دسترسی و دکمه درخواست عضویت؛ `Owner` درخواست را تأیید کند.
- [ ] **Long Polling:** اجرای ربات بدون `WEBHOOK_URL` و بررسی `/start`، `/price BTC`، `/convert 0.1 BTC EUR`، `/watch add BTC`.
- [ ] **Webhook:** تنظیم `WEBHOOK_URL` (`https://`) و `WEBHOOK_SECRET` تصادفی؛ بررسی `401` برای هدر خالی/اشتباه و `200` برای پیام واقعی تلگرام.
- [ ] **هشدار و واچ‌لیست:** ساخت هشدار `/alert BTC > ...` و تأیید دریافت دقیقاً یک‌بار و عدم تکرار پس از ری‌استارت.
- [ ] **آپلود CSV مصنوعی:** ارسال `samples/sales.csv` و تأیید نمایش خلاصه، دکمه دانلود CSV و ذخیره در `/history`.
- [ ] **قطع ارتباط و بازیابی:** قطع موقت اتصال خروجی یا ری‌استارت کانتینر؛ بررسی `/health` (`degraded` → `ok`) و عدم ارسال تکراری پیام‌های Outbox.
- [ ] **جلوگیری از اجرای هم‌زمان:** تلاش برای اجرای هم‌زمان دومین نمونه روی همان `DATABASE_PATH` → باید با خطای وجود قفل (`*.db.lock`) متوقف شود.

---

## ۵. محدودیت مقیاس‌پذیری و پشتیبان‌گیری / بازیابی SQLite

این سرویس برای **اجرای تک‌نمونه (Single-Instance)** با پایگاه‌داده SQLite (حالت WAL) و Long Polling یا Webhook طراحی شده است (کش قیمت، Rate Limiter و سشن‌های موقت ایمپورت درون حافظه فرآیند هستند و بین چند نمونه به اشتراک گذاشته نمی‌شوند). برای جلوگیری از اجرای هم‌زمان تصادفی، هنگام استارت فایل قفل اتمیک `<DATABASE_PATH>.lock` ساخته و هنگام خروج آزاد می‌شود.

### گرفتن بکاپ آنلاین (سازگار با WAL بدون نیاز به توقف ربات)

</div>

```bash
npm run backup -- backup ./data/bot.db ./backups/bot-$(date -u +%Y%m%d-%H%M%S).db
npm run backup -- verify ./backups/bot-<timestamp>.db
```

<div dir="rtl">

### بازیابی و ری‌استارت

</div>

```bash
# ۱. توقف ربات
docker compose down

# ۲. جایگزینی فایل اصلی و پاک‌سازی فایل‌های جانبی WAL/SHM قبلی
rm -f ./data/bot.db-wal ./data/bot.db-shm ./data/bot.db.lock
cp ./backups/bot-<timestamp>.db ./data/bot.db

# ۳. راه‌اندازی مجدد و بررسی سلامت
docker compose up -d
curl -s http://127.0.0.1:8080/health | jq .
```

<div dir="rtl">

</div>
