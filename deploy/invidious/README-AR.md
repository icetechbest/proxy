# سيرفر Invidious خاص بيك لـ NEXVIEW

الفكرة: NEXVIEW (على Railway) بيكلّم Invidious بتاعك من السيرفر، وإنت جهازك بيكلّم NEXVIEW بس — فجهازك مش محتاج يوصل ليوتيوب أصلاً.

## 1) جهّز VPS
أي VPS صغير (1GB رام كفاية) بـ Ubuntu وDocker. **مهم:** IP السيرفر لازم يكون نضيف؛ بعض شركات الاستضافة يوتيوب بيحجب IP بتاعها ومش بتنفع (جرّب أكتر من شركة/بلد لو ظهر "Sign in to confirm you're not a bot").

## 2) شغّل Invidious + Companion (الطريقة الرسمية)
    git clone https://github.com/iv-org/invidious.git && cd invidious
    pwgen 16 1    # كرّرها مرتين: مفتاح لـ hmac_key ومفتاح لـ companion (متستخدمش نفس القيمة)
عدّل `docker-compose.yml` بحسب https://docs.invidious.io/installation/ :
- جوه `INVIDIOUS_CONFIG` حط `hmac_key` و `invidious_companion_key`، و `invidious_companion` بـ `private_url: "http://companion:8282/companion"`.
- في service الـ `companion` خلي `SERVER_SECRET_KEY` = نفس قيمة `invidious_companion_key`.
- شغّل: `docker compose up -d`

Companion هو اللي بيخلّي يوتيوب يقبل الطلبات (بدونه Invidious بيطلب تحقق روبوت).

## 3) قفّله بمفتاح + HTTPS
    docker run -d --name caddy --network host -e NEX_KEY=مفتاح-سري-طويل \
      -v $PWD/Caddyfile:/etc/caddy/Caddyfile -v caddy_data:/data caddy:2
(استخدم `deploy/invidious/Caddyfile` وغيّر الدومين.)

## 4) اربطه بـ NEXVIEW (متغيرات Railway)
    YT_INVIDIOUS=https://inv.example.com
    YT_INV_KEY=نفس-المفتاح-السري
    YT_DISCOVER=0        # بلاش المصادر العامة
    YT_PIPED=none        # بلاش Piped العامة
بعد الـ redeploy افتح `/_yt/status` — لازم المصدر بتاعك يظهر `ok: true`.

## لو فضل بيطلب تحقق
المشكلة وقتها في سمعة IP السيرفر عند يوتيوب (مش في الكود). غيّر مزوّد الـ VPS أو الـ IP.
