# سامانه هوشمند پایش و ارزیابی چندبازاری

نسخه 2.0 بر پایه پروژه قبلی Crypto Pump Scanner ساخته شده است. کدهای قدیمی Solana/DexScreener حفظ شده‌اند و یک لایه مستقل برای داده و ارزیابی بازارهای چندگانه اضافه شده است.

## وضعیت واقعی این بسته

- **حفظ‌شده:** جمع‌آوری توکن و Pair در Solana، Snapshotها، Signal Engine قدیمی و مانیتور Paper Evaluation.
- **اضافه‌شده:** هسته عمومی کندل، ذخیره‌سازی چندبازاری، جمع‌آوری کندل Binance Spot و Toobit Spot، جمع‌آوری FX/سهام با Twelve Data، ارزیابی عمومی اولیه، گزارش سلامت و replay تاریخی ساده؛ همچنین ابزار مقایسه OHLCV بین Toobit، Binance، Bybit، OKX، Gate و KuCoin.
- **آماده اما غیرفعال:** نمونه‌های EUR/USD، GBP/USD، AAPL و SPY. این موارد در `config/instruments.json` غیرفعال‌اند تا کلید Twelve Data تنظیم و دسترسی/سهمیه حساب بررسی شود.
- **اضافه‌شده در بسته Toobit:** کشف خودکار Spotهای دارای وضعیت `TRADING` و quote asset انتخابی، ثبت Universe در `market_instruments` و اتصال نمادهای کشف‌شده به `market:collect` و `market:scan`.
- **هنوز انجام نشده:** پوشش زنده Bybit، OKX، Gate.io و KuCoin؛ معاملات/Order Book تاریخی؛ داده بنیادی و اخبار؛ مدل آماری کالیبره‌شده؛ ارزیابی walk-forward کامل و داشبورد.
- **این نسخه ربات معامله‌گر نیست** و سفارش واقعی ارسال نمی‌کند.

## معماری

1. `src/market/providers/`: آداپتورهای تأمین داده.
2. `src/market/services/normalize.js`: اعتبارسنجی و حذف کندل تکراری.
3. `src/market/services/signals.js`: ارزیابی مستقل بر اساس کلاس دارایی.
4. `src/market/collect.js`: دریافت و ذخیره کندل‌ها.
5. `src/market/scan.js`: ثبت ارزیابی‌ها و سیگنال‌ها.
6. `src/market/backtest.js`: بازپخش ساده تاریخچه و محاسبه بازده آینده.
7. `supabase/migrations/`: ساخت جداول افزوده بدون حذف جداول قدیمی.

## نصب و راه‌اندازی

نیازمندی: Node.js 24 یا جدیدتر (به‌دلیل نسخه فعلی وابستگی Solana Web3)، پروژه Supabase و دسترسی به APIهای داده.

```powershell
npm install
Copy-Item .env.example .env
```

مقادیر `SUPABASE_URL` و `SUPABASE_SECRET_KEY` را فقط در فایل محلی `.env` قرار بده. فایل `.env` نباید در ZIP عمومی، Git یا پیام ارسال شود.

### دیتابیس

محتوای `supabase/migrations/202611300001_multi_asset_market.sql` را در Supabase SQL Editor اجرا کن. این Migration فقط جداول جدید `market_*` را می‌سازد و جداول قدیمی اسکنر را حذف یا تغییر نمی‌دهد.

> چون فایل اولیه شامل Migration یا dump ساختار قدیمی Supabase نبود، ساختار جداول قدیمی از راه دور قابل تأیید نیست. اسکریپت‌های قدیمی برای ادامه به همان جداول فعلی پروژه نیاز دارند.

### جمع‌آوری کریپتو

در نسخه پیش‌فرض BTCUSDT و ETHUSDT از Binance Spot فعال‌اند. برای کشف تمام جفت‌های Spot قابل معامله Toobit با quote asset پیش‌فرض USDT:

```powershell
npm run market:universe:sync
npm run market:health
```

پس از کشف، نمادهای Toobit در `market_instruments` ذخیره می‌شوند و جمع‌آوری/اسکن عادی آن‌ها را هم پوشش می‌دهد:

```powershell
npm run market:collect
npm run market:scan
```

تنظیمات اختیاری در `.env`:

```env
TOOBIT_QUOTE_ASSETS=USDT
TOOBIT_TIMEFRAME=5m
MARKET_CANDLE_LOOKBACK=500
MARKET_REQUEST_DELAY_MS=1200
```

برای مثال، `TOOBIT_QUOTE_ASSETS=USDT,USDC` جفت‌های هر دو بازار مظنه را وارد Universe می‌کند. فقط Spotهای دارای وضعیت `TRADING` فعال می‌شوند؛ قراردادهای Futures وارد این فهرست نمی‌شوند. نمادهایی که از فهرست قابل معامله خارج شوند، در همگام‌سازی بعدی غیرفعال می‌شوند. API عمومی Binance برای دو نماد نمونه همچنان فعال است. USDT در گزارش نمونه به‌عنوان تقریب USD در نظر گرفته شده، نه نرخ تبدیل تضمین‌شده.

### فارکس و سهام

برای دریافت داده Intraday از Twelve Data، کلید API لازم است. مقدار آن را در `.env` محلی در `TWELVEDATA_API_KEY` قرار بده، سپس فیلد `enabled` ابزار موردنظر را در `config/instruments.json` به `true` تغییر بده.

حجم معاملات FX در بازار OTC متمرکز و یکپارچه نیست؛ ممکن است ارائه‌دهنده حجم ندهد. موتور برای FX حجم را شرط سیگنال قرار نمی‌دهد و این موضوع را در دلایل ارزیابی ثبت می‌کند. کیفیت/منطقه زمانی/نوع بازار هر نماد باید با پلن داده ارائه‌دهنده بررسی شود.

## تحقیق تاریخی بین صرافی‌ها

برای بررسی یک نماد در بازار Spot چند صرافی، ابزار زیر خروجی JSON ذخیره می‌کند:

```powershell
node src/exchange-research.js --symbol BTCUSDT --interval 1m --limit 500
```

یا انتخاب صرافی‌ها:

```powershell
node src/exchange-research.js --symbol ETHUSDT --interval 5m --limit 300 --exchanges toobit,binance,bybit,okx,gate,kucoin
```

برای Toobit، وجود نماد دقیق ابتدا با `exchangeInfo` کنترل می‌شود. این ابزار OHLCV را کنار هم قرار می‌دهد، اما هنوز تطبیق جامع دارایی/قرارداد، تبدیل quote currency، عمق سفارش تاریخی و تشخیص علت پامپ را انجام نمی‌دهد. نمادهای هم‌نام لزوماً دارایی یا بازار یکسان نیستند.

## اجرای مانیتور قدیمی

رفتار continuous قبلی حفظ شده است. برای یک چرخه و خروج:

```powershell
npm run signal:monitor:once
```

برای اجرای مداوم:

```powershell
npm run signal:monitor
```

## تست

```powershell
npm test
```

## احتیاط‌های تحلیلی

- امتیازهای این نسخه **فرضیه‌های اولیه مهندسی** هستند، نه آستانه‌های اثبات‌شده یا توصیه خریدوفروش.
- نتایج backtest فعلی فاقد کارمزد، spread، slippage، محدودیت نقدشوندگی، survivorship bias و مدل اجرای سفارش است.
- کندل‌های آخر ممکن است هنوز بسته نشده باشند؛ منطق سیگنال فقط کندل‌های `is_closed` را بررسی می‌کند.
- خروجی فارکس، سهام و کریپتو به‌صورت یکسان تفسیر نمی‌شود؛ پروفایل‌ها جدا هستند.
- برای تبدیل به محصول باید داده حداقل چند ماه جمع شود و سپس walk-forward، تفکیک train/validation/test زمانی، معیارهای precision/recall، expectancy، drawdown و هزینه معامله محاسبه شود.
- هیچ نتیجه‌ای از چهار سیگنال آزمایشی قبلی به‌عنوان اثبات سودآوری استفاده نشده است.

## مستندات API

- Binance Spot market data: https://developers.binance.com/en/docs/products/spot/rest-api
- Binance market-data-only endpoints: https://github.com/binance/binance-spot-api-docs/blob/master/faqs/market_data_only.md
- Bybit V5 Get Kline: https://bybit-exchange.github.io/docs/v5/market/kline
- Twelve Data time series: https://twelvedata.com/docs
- Toobit Spot market data: https://api-docs.toobit.com/api/spot-market-data.html
- Bybit V5 Get Kline: https://bybit-exchange.github.io/docs/v5/market/kline
- OKX Candlesticks: https://www.okx.com/docs-v5/en/
- Gate Spot Candlesticks: https://www.gate.com/docs/developers/apiv4/en/spot/
- KuCoin Get Klines: https://www.kucoin.com/docs-new/rest/spot-trading/market-data/get-klines

## گام توسعه بعدی در چرخه مهندسی

1. تأیید ساختار فعلی Supabase و اجرای Migration افزوده.
2. افزودن آداپتورهای رسمی Toobit و سایر صرافی‌ها پس از بررسی مستندات و نگاشت نماد/قرارداد.
3. همسان‌سازی هویت دارایی بین صرافی‌ها با شناسه دارایی و قرارداد، نه صرفاً نماد.
4. جمع‌آوری داده چندصرافی و اندازه‌گیری پوشش، تأخیر و کیفیت.
5. ساخت pipeline رخدادمحور و backtest هزینه‌محور.
6. ساخت داشبورد و گزارش روزانه/هفتگی.
