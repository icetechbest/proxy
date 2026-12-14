'use strict';
// منصة فيديو (بحث + مشغّل) فوق بدائل يوتيوب المفتوحة (Invidious / Piped API).
// السيرفر بيجرّب أكتر من مصدر لوحده (failover)، وبيمرّر الفيديو نفسه عن طريقه، فالجهاز مش محتاج يوصل لـ youtube.com.
const https = require('https'), http = require('http'), crypto = require('crypto');

const list = (env, def) => (process.env[env] ? process.env[env].split(',') : def).map(s => s.trim().replace(/\/+$/, '')).filter(s => /^https?:\/\//i.test(s));
const INV = list('YT_INVIDIOUS', ['https://yewtu.be', 'https://inv.nadeko.net', 'https://invidious.nerdvpn.net']);
const PIP = list('YT_PIPED', ['https://pipedapi.kavin.rocks', 'https://pipedapi.adminforge.de', 'https://api.piped.private.coffee']);
const PIP_FRONT = list('YT_PIPED_FRONT', ['https://piped.video']);
// مفتاح اختياري بيتبعت (كهيدر) لمصدر Invidious الخاص بيك بس، عشان محدش غيرك يستخدمه. اظبطه بـ YT_INV_KEY
const INV_KEY = (process.env.YT_INV_KEY || '').trim();
const PRIV = new Set(INV.map(b => { try { return new URL(b).origin; } catch { return ''; } }));
const authH = u => (INV_KEY && PRIV.has(u.origin) ? { 'x-nex-key': INV_KEY } : {});
const REGION = (process.env.YT_REGION || 'EG').toUpperCase().slice(0, 2);
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const ID = /^[\w-]{11}$/;
const SECRET = crypto.randomBytes(24);
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url').slice(0, 24);
const host = b => { try { return new URL(b).host; } catch { return b; } };
const str = (v, n = 200) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n);
const num = v => (Number.isFinite(+v) && +v >= 0 ? Math.floor(+v) : 0);

module.exports = function createYt({ sendJson, safeLookup, onBytes, over, limited }) {
  // ---------- صحة المصادر ----------
  // المصدر اللي بيطلب "تحقق إنك مش روبوت" (أو بيرجّع صفحة تحدّي بدل JSON) بيتعمله حجر 10 دقايق، والفشل العادي 90 ثانية.
  const bad = new Map();                                   // base -> { until, why, block }
  const mark = (b, ok, e) => {
    if (ok) return void bad.delete(b);
    const block = !!(e && e.block);
    bad.set(b, { until: Date.now() + (block ? 600000 : 90000), why: str(e && e.message, 120), block });
  };
  const healthy = b => { const h = bad.get(b); return !(h && h.until > Date.now()); };
  const BOT = /bot|captcha|challenge|verif|confirm|sign in|anubis|just a moment|cloudflare|attention required|proof.of.work/i;

  // ---------- اكتشاف المصادر الشغّالة تلقائي ----------
  // القايمة الثابتة بتموت مع الوقت، فبنجيب قايمة Invidious الرسمية (API شغّال + HTTPS) ونحدّثها كل 30 دقيقة.
  // YT_DISCOVER=0 يوقف ده. المصادر اللي في YT_INVIDIOUS ليها الأولوية.
  let found = [];
  function discover() {
    if (process.env.YT_DISCOVER === '0') return;
    getJson('https://api.invidious.io', '/instances.json?sort_by=type,health', 10000).then(arr => {
      const out = [];
      for (const it of Array.isArray(arr) ? arr : []) {
        const i = it && it[1]; if (!i || i.type !== 'https' || i.api !== true || typeof i.uri !== 'string') continue;
        let u; try { u = new URL(i.uri); } catch { continue; }
        if (u.protocol !== 'https:' || /^[\d.]+$/.test(u.hostname) || u.hostname.includes(':') || !u.hostname.includes('.')) continue;
        out.push({ b: u.origin, cors: i.cors === true });
      }
      if (out.length) found = out.slice(0, 30);
    }).catch(e => console.error('[yt] discover:', e.message));
  }
  discover(); setInterval(discover, 30 * 60 * 1000).unref();
  const invAll = () => { const seen = new Set(); return [...INV, ...found.map(f => f.b)].filter(b => !seen.has(b) && seen.add(b)); };
  // المصادر اللي المتصفح نفسه يقدر يكلمها مباشرة (CORS مفتوح) — بيتبعتوا للعميل لما السيرفر يفشل
  const directList = () => {
    const cors = new Set(found.filter(f => f.cors).map(f => f.b)), all = invAll().filter(b => INV.includes(b) || cors.has(b));
    return [...all.filter(healthy), ...all.filter(b => !healthy(b))].slice(0, 12);
  };

  function getJson(base, path, ms = 7000) {
    return new Promise((ok, no) => {
      let u; try { u = new URL(base + path); } catch (e) { return no(e); }
      const lib = u.protocol === 'https:' ? https : http; let done = false;
      const fin = (f, v) => { if (!done) { done = true; clearTimeout(tm); f(v); } };
      const rq = lib.get(u, { lookup: safeLookup, timeout: ms, headers: { 'user-agent': UA, accept: 'application/json', ...authH(u) } }, r => {
        if (r.statusCode !== 200) {
          // بنقرا جزء من الرد عشان نعرف السبب الحقيقي (مثلاً "Sign in to confirm you're not a bot")
          const ch = []; let n = 0;
          r.on('data', c => { n += c.length; if (n < 20000) ch.push(c); });
          r.on('end', () => {
            const body = Buffer.concat(ch).toString('utf8'); let msg = '';
            try { const j = JSON.parse(body); msg = str(j.error || j.message, 80); } catch { if (BOT.test(body)) msg = 'صفحة تحقق'; }
            const e = new Error('HTTP ' + r.statusCode + (msg ? ' ' + msg : ''));
            e.block = [403, 429, 503].includes(r.statusCode) || BOT.test(msg); fin(no, e);
          });
          return r.on('error', e => fin(no, e));
        }
        const ch = []; let n = 0;
        r.on('data', c => { n += c.length; if (n > 4e6) rq.destroy(new Error('big')); else ch.push(c); });
        r.on('end', () => { try { fin(ok, JSON.parse(Buffer.concat(ch).toString('utf8'))); } catch (e) { const x = new Error('الرد مش JSON (غالبًا صفحة تحقق)'); x.block = true; fin(no, x); } });
        r.on('error', e => fin(no, e));
      });
      const tm = setTimeout(() => rq.destroy(new Error('timeout')), ms + 1000);
      rq.on('timeout', () => rq.destroy(new Error('timeout')));
      rq.on('error', e => fin(no, e));
    });
  }
  // أول مصدر ينجح يكسب (2 في نفس الوقت)
  function firstOk(tasks) {
    return new Promise((ok, no) => {
      let i = 0, run = 0, fin = false; const errs = [];
      const next = () => {
        if (fin) return;
        if (i >= tasks.length && run === 0) { fin = true; return no(new Error(errs.join('; ') || 'no sources')); }
        while (run < 2 && i < tasks.length) {
          const t = tasks[i++]; run++;
          t().then(v => { run--; if (!fin) { fin = true; ok(v); } }, e => { run--; errs.push(e.message); next(); });
        }
      };
      next();
    });
  }
  // مصادر متبادلة Invidious/Piped، السليم الأول، واللي في skip بيتستبعد
  function sources(skip) {
    const sk = new Set(skip || []);
    const a = invAll().map(b => ({ t: 'inv', b })), c = PIP.map(b => ({ t: 'pip', b })), out = [];
    for (let i = 0; i < Math.max(a.length, c.length); i++) { if (a[i]) out.push(a[i]); if (c[i]) out.push(c[i]); }
    const ok = out.filter(s => !sk.has(host(s.b)));
    return [...ok.filter(s => healthy(s.b)), ...ok.filter(s => !healthy(s.b))];
  }
  const run = (skip, fn) => firstOk(sources(skip).slice(0, 10).map(s => async () => {
    try { const v = await fn(s); mark(s.b, true); return v; } catch (e) { mark(s.b, false, e); throw new Error(host(s.b) + ': ' + e.message); }
  }));

  // ---------- تطبيع الردود ----------
  const vidOfPiped = u => { const m = /[?&]v=([\w-]{11})/.exec(String(u || '')); return m ? m[1] : ''; };
  const card = (id, title, author, dur, views, when) => ({ id, title: str(title, 160), author: str(author, 80), dur: num(dur), views: num(views), when: str(when, 40) });
  const invCards = a => (Array.isArray(a) ? a : []).filter(x => x && (x.type === 'video' || (!x.type && x.videoId)) && ID.test(x.videoId || '')).map(x => card(x.videoId, x.title, x.author, x.lengthSeconds, x.viewCount, x.publishedText));
  const pipCards = a => (Array.isArray(a) ? a : []).filter(x => x && (!x.type || x.type === 'stream') && ID.test(vidOfPiped(x.url))).map(x => card(vidOfPiped(x.url), x.title, x.uploaderName, x.duration, x.views, x.uploadedDate));

  const cache = new Map();
  const cached = async (key, ms, fn) => {
    const h = cache.get(key); if (h && Date.now() - h.t < ms) return h.v;
    const v = await fn(); cache.set(key, { t: Date.now(), v }); if (cache.size > 300) cache.delete(cache.keys().next().value); return v;
  };

  const search = (q, page) => cached('s|' + q + '|' + page, 300000, () => run(null, async s =>
    s.t === 'inv' ? invCards(await getJson(s.b, '/api/v1/search?type=video&page=' + page + '&q=' + encodeURIComponent(q)))
      : pipCards((await getJson(s.b, '/search?filter=videos&q=' + encodeURIComponent(q))).items)).then(r => { if (!r.length && page === 1) throw new Error('empty'); return r; }));
  const trending = () => cached('tr', 600000, () => run(null, async s =>
    s.t === 'inv' ? invCards(await getJson(s.b, '/api/v1/trending?region=' + REGION)) : pipCards(await getJson(s.b, '/trending?region=' + REGION))).then(r => { if (!r.length) throw new Error('empty'); return r; }));

  const wrap = u => { const b = Buffer.from(u).toString('base64url'); return '/_yt/s?u=' + b + '&k=' + sign(u); };
  const abs = (b, u) => { try { return new URL(u, b + '/').href; } catch { return ''; } };
  function video(id, skip) {
    const go = () => run(skip, async s => {
      let v;
      if (s.t === 'inv') {
        const j = await getJson(s.b, '/api/v1/videos/' + id + '?local=true', 9000);
        if (j.error) { const e = new Error(str(j.error, 60)); e.block = BOT.test(String(j.error)); throw e; }
        const st = (j.formatStreams || []).filter(f => f && f.url && /mp4|webm/.test(f.type || f.container || '')).map(f => ({ q: str(f.qualityLabel || f.quality || '?', 12), t: /webm/.test(f.type || '') ? 'webm' : 'mp4', u: abs(s.b, f.url) })).filter(f => f.u);
        if (!st.length) throw new Error('no streams');
        v = { title: j.title, author: j.author, desc: j.description, dur: j.lengthSeconds, views: j.viewCount, when: j.publishedText, streams: st, related: invCards(j.recommendedVideos) };
      } else {
        const j = await getJson(s.b, '/streams/' + id, 9000);
        if (j.error) { const e = new Error(str(j.error, 60)); e.block = BOT.test(String(j.error)); throw e; }
        const st = (j.videoStreams || []).filter(f => f && f.url && !f.videoOnly).map(f => ({ q: str(f.quality || '?', 12), t: /webm/i.test(f.format || f.mimeType || '') ? 'webm' : 'mp4', u: f.url }));
        if (!st.length) throw new Error('no muxed streams');
        v = { title: j.title, author: j.uploader, desc: j.description, dur: j.duration, views: j.views, when: j.uploadDate, streams: st, related: pipCards(j.relatedStreams) };
      }
      const seen = new Set(), streams = v.streams.filter(f => { const k = f.q + f.t; if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((a, b) => parseInt(b.q) - parseInt(a.q)).slice(0, 6).map(f => ({ q: f.q, t: f.t, u: wrap(f.u) }));
      return { id, title: str(v.title, 200), author: str(v.author, 80), desc: str(String(v.desc || '').replace(/<[^>]*>/g, ' '), 1500), dur: num(v.dur), views: num(v.views), when: str(v.when, 40), inst: host(s.b), streams, related: v.related.slice(0, 20) };
    });
    return skip && skip.length ? go() : cached('v|' + id, 180000, go);
  }

  // ---------- مرور الفيديو ----------
  function stream(req, res, q, auth, ip) {
    let target = ''; try { target = Buffer.from(q.get('u') || '', 'base64url').toString(); } catch {}
    const k = q.get('k') || '';
    if (!target || k.length !== 24 || !crypto.timingSafeEqual(Buffer.from(sign(target)), Buffer.from(k))) { res.writeHead(403); return res.end(); }
    if (over(auth, ip)) { res.writeHead(429); return res.end(); }
    let up, hops = 0, sent = 0; const flush = () => { if (sent) { onBytes(auth, ip, sent); sent = 0; } };
    res.on('close', () => { flush(); if (up) up.destroy(); });
    const fail = code => { if (!res.headersSent) res.writeHead(code); res.end(); };
    const go = urlStr => {
      let u; try { u = new URL(urlStr); } catch { return fail(502); }
      if (!/^https?:$/.test(u.protocol)) return fail(502);
      const h = { 'user-agent': UA, accept: '*/*', ...authH(u) }; if (req.headers.range) h.range = req.headers.range;
      up = (u.protocol === 'https:' ? https : http).get(u, { lookup: safeLookup, timeout: 20000, headers: h }, r => {
        if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location && hops++ < 4) { r.resume(); return go(new URL(r.headers.location, u).href); }
        if (r.statusCode >= 400 || !/^(video|audio)\//i.test(r.headers['content-type'] || '')) { r.resume(); return fail(r.statusCode >= 400 ? r.statusCode : 502); }
        const oh = { 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' };
        for (const x of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers[x]) oh[x] = r.headers[x];
        res.writeHead(r.statusCode, oh);
        r.on('data', c => { sent += c.length; if (sent >= 1048576) flush(); });
        r.on('error', () => res.destroy());
        r.pipe(res);
      });
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('error', () => fail(502));
    };
    go(target);
  }

  // صور مصغّرة عن طريق Invidious (i.ytimg.com ممكن يكون محجوب عند المستخدم)
  const thumbs = new Map();
  function thumb(res, id) {
    if (!ID.test(id)) { res.writeHead(404); return res.end(); }
    const h = thumbs.get(id);
    const send = buf => { res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' }); res.end(buf); };
    if (h) return send(h);
    const tasks = [...invAll().filter(healthy), ...invAll().filter(b => !healthy(b))].slice(0, 8).map(b => () => new Promise((ok, no) => {
      let u; try { u = new URL(b + '/vi/' + id + '/mqdefault.jpg'); } catch (e) { return no(e); }
      const rq = (u.protocol === 'https:' ? https : http).get(u, { lookup: safeLookup, timeout: 5000, headers: { 'user-agent': UA, ...authH(u) } }, r => {
        if (r.statusCode !== 200 || !/^image\//.test(r.headers['content-type'] || '')) { r.resume(); return no(new Error('x')); }
        const ch = []; let n = 0; r.on('data', c => { n += c.length; if (n > 3e5) rq.destroy(new Error('big')); else ch.push(c); });
        r.on('end', () => ok(Buffer.concat(ch))); r.on('error', no);
      });
      rq.on('timeout', () => rq.destroy(new Error('timeout'))); rq.on('error', no);
    }));
    firstOk(tasks).then(buf => { thumbs.set(id, buf); if (thumbs.size > 400) thumbs.delete(thumbs.keys().next().value); send(buf); }, () => { res.writeHead(404); res.end(); });
  }

  function handle(req, res, url, auth, ip, q) {
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    if (url === '/_yt/s') return stream(req, res, q, auth, ip);
    if (url.startsWith('/_yt/t/')) return thumb(res, url.slice(7).replace(/\.jpg$/, ''));
    if (limited(ip)) return sendJson(res, 429, { error: 'طلبات كتير، استنى شوية' });
    // لو السيرفر فشل، العميل بيجرّب المصادر دي من المتصفح نفسه (IP عادي مش داتا سنتر فمفيش تحقق روبوت)
    const fail = (e, extra) => sendJson(res, 502, { error: 'مفيش مصدر ردّ دلوقتي. جرّب تاني بعد شوية.', detail: str(e && e.message, 400), direct: directList(), front: PIP_FRONT, ...extra });
    if (url === '/_yt/status') {   // تشخيص: حالة كل مصدر
      const now = Date.now();
      return sendJson(res, 200, { discovered: found.length, sources: [...invAll().map(b => ({ t: 'inv', b })), ...PIP.map(b => ({ t: 'pip', b }))].map(s => { const h = bad.get(s.b); return { type: s.t, host: host(s.b), ok: healthy(s.b), blocked: !!(h && h.block && h.until > now), why: h && h.until > now ? h.why : '' }; }) });
    }
    if (url === '/_yt/search') {
      const t = str(q.get('q'), 100).trim(); if (!t) return sendJson(res, 200, []);
      const page = Math.min(5, Math.max(1, +q.get('page') || 1));
      return search(t, page).then(r => sendJson(res, 200, r), fail);
    }
    if (url === '/_yt/trending') return trending().then(r => sendJson(res, 200, r), fail);
    if (url === '/_yt/video') {
      const id = q.get('id') || ''; if (!ID.test(id)) return sendJson(res, 400, { error: 'bad id' });
      const skip = (q.get('skip') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 10);
      return video(id, skip).then(r => sendJson(res, 200, r), e => fail(e));
    }
    res.writeHead(404); res.end();
  }
  return { handle, _sources: () => ({ INV: invAll(), PIP }) };
};
