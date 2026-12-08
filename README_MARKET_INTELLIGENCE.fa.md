# توسعه Market Intelligence

## قابلیت‌ها
- کنترل کیفیت کندل: OHLC، حجم، زمان آینده، هم‌ترازی، تکراری و شکاف زمانی.
- اندیکاتورها: EMA20/50/200، RSI14، ATR14، MACD، ساختار HH/HL و LH/LL، شکست ساختار و واگرایی RSI.
- مراحل تشخیص حرکت: PRE_MOVE، EARLY_MOVE، CONFIRMED و FAKEOUT.
- تجمیع چندتایم‌فریمی فقط با کندل‌های زیرین کامل و پیوسته.
- ثبت سیگنال و نتایج فرضی با افق ۱، ۴ و ۲۴ ساعت، MFE/MAE و هزینه فرضی.
- نماهای read-only برای Grafana و نقش اختصاصی grafana_reader.
- گردش خودکار GitHub Actions هر پنج دقیقه پس از ادغام PR و تنظیم Secrets.

## استقرار
1. این Pull Request را بررسی و در main ادغام کنید.
2. Migration با نام 202612080001_market_intelligence_foundation را روی Supabase اجرا کنید.
3. در GitHub repository secrets، مقدارهای SUPABASE_URL و SUPABASE_SECRET_KEY را ثبت کنید.
4. برای FX و سهام، TWELVEDATA_API_KEY را در Secrets و ENABLE_TWELVEDATA_MARKETS=true را در Repository Variables ثبت کنید. دسترسی نمادها و کندل ۱۵ دقیقه باید در پلن ارائه‌دهنده باشد.
5. برای تکمیل تاریخچه اولیه، در GitHub به Actions → Market Intelligence → Run workflow بروید و مقدار backfill_days را یک‌بار روی 30 بگذارید. این کار فقط برای backfill اولیه است؛ اجرای زمان‌بندی‌شده بعدی incremental خواهد بود.
5. در Supabase SQL Editor برای نقش Grafana گذرواژه تعیین کنید:
   `ALTER ROLE grafana_reader WITH PASSWORD 'A_LONG_UNIQUE_PASSWORD';`
6. در Grafana یک PostgreSQL datasource با SSL فعال بسازید:
   - Host: db.olqstrkgbkpxulqtmjwi.supabase.co:5432
   - Database: postgres
   - User: grafana_reader
   - Password: همان گذرواژه تعیین‌شده در مرحله قبل
   - TLS/SSL mode: require
   - Access: Server / Proxy
   - PostgreSQL version: 17

## اجرای محلی
```powershell
npm ci
npm test
npm run market:universe:sync
npm run market:collect
npm run market:scan
npm run market:quality
npm run market:outcomes
```

## محدودیت‌های تفسیری
- امتیاز ۰ تا ۱۰۰ رتبه‌بندی قاعده‌محور است، نه احتمال موفقیت.
- بازده خالص فعلاً با فرض هزینه ثابت تخمینی محاسبه می‌شود؛ بعداً باید با هزینه واقعی هر بازار جایگزین شود.
- فارکس حجم متمرکز ندارد و نباید حجم آن مانند صرافی کریپتو تفسیر شود.
- سهام به تقویم بورس، تعطیلات، split و سیاست adjusted/unadjusted نیاز دارد.
- هیچ سفارش واقعی ارسال نمی‌شود.
