FROM node:20-slim
WORKDIR /app
# yt-dlp (بايثون) بيستخرج روابط الفيديو؛ ومعاه yt-dlp-ejs وNode (موجود أصلاً) لحل تحدّيات يوتيوب
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]" \
 && rm -rf /var/lib/apt/lists/*
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
ENV NODE_ENV=production
# شغّال كـ root عن قصد: Volume بتاع Railway بيتركّب بصلاحيات root
EXPOSE 3000
# يوتيوب بيغيّر نظامه كتير، فبنحدّث yt-dlp مع كل تشغيل (لو فشل التحديث بيكمّل بالنسخة الموجودة)
CMD ["sh","-c","timeout 90 pip3 install --no-cache-dir --break-system-packages -U 'yt-dlp[default]' >/dev/null 2>&1; exec node server.js"]
