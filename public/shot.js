'use strict';
// لقطة شاشة للموقع المفتوح في التاب الحالي وتحميلها كصورة PNG.
// بيشتغل كله في المتصفح: بياخد نسخة من الصفحة (DOM + CSS + الصور)، بيحطها جوه SVG، بيرسمها على canvas وبينزّلها.
// محتاج إن الصفحة تكون من نفس الأصل (وضع الـ path بتاع Railway). ملاحظات: الفريمات جوه الصفحة وفيديوهات DRM مش بتظهر.
(function () {
  const MAXRES = 80, MAXB = 1.5e6, BUDGET = 12000, MAXPX = 16e6;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const blobData = b => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(b); });
  const EMPTY = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

  window.nexShot = async function (frame, opt) {
    opt = opt || {};
    let d, w;
    try { d = frame.contentDocument; w = frame.contentWindow; d.documentElement.nodeType; } catch { throw new Error('الصفحة دي مش متاحة للتصوير'); }
    if (!d || !d.body) throw new Error('الصفحة لسه بتتحمّل');
    const t0 = Date.now(), left = () => BUDGET - (Date.now() - t0);
    let nres = 0;
    const cache = new Map();

    // تحميل مورد (صورة/خط) كـ data URL، من نفس الأصل
    const grab = url => {
      if (cache.has(url)) return cache.get(url);
      const p = (async () => {
        if (nres >= MAXRES || left() < 300) return '';
        nres++;
        try {
          const c = new AbortController(), tm = setTimeout(() => c.abort(), Math.max(500, Math.min(5000, left())));
          const r = await w.fetch(url, { credentials: 'include', signal: c.signal }); clearTimeout(tm);
          if (!r.ok) return '';
          const b = await r.blob(); if (b.size > MAXB) return '';
          return await blobData(b);
        } catch { return ''; }
      })();
      cache.set(url, p); return p;
    };
    // بيبدّل كل url(...) في نص CSS بنسخة data
    const URLRE = /url\(\s*(['"]?)(?!data:|#|about:)([^)'"]+?)\1\s*\)/gi;
    async function inlineUrls(css, base) {
      const found = [...css.matchAll(URLRE)], map = new Map();
      await Promise.all(found.map(async m => { let abs; try { abs = new URL(m[2].trim(), base).href; } catch { return; } map.set(m[0], await grab(abs)); }));
      return css.replace(URLRE, m => { const v = map.get(m); return v ? 'url("' + v + '")' : 'none'; });
    }

    // ---------- CSS ----------
    const sheetText = (sh, depth) => {
      let out = ''; if (depth > 4) return out;
      let rules; try { rules = sh.cssRules; } catch { return out; }
      const base = sh.href || d.baseURI; let part = '';
      for (const r of rules) {
        if (r.type === 3 && r.styleSheet) { out += sheetText(r.styleSheet, depth + 1); continue; }   // @import
        part += r.cssText + '\n';
      }
      return out + '\u0001' + base + '\u0002' + part;
    };
    let chunks = ''; for (const sh of d.styleSheets) chunks += sheetText(sh, 0);
    let css = '';
    for (const piece of chunks.split('\u0001').filter(Boolean)) { const i = piece.indexOf('\u0002'); css += await inlineUrls(piece.slice(i + 1), piece.slice(0, i)); }
    // html/body مش موجودين جوه الـ SVG كعناصر، فبنحوّل مُحدِّداتهم لكلاسات
    css = css.replace(/(^|[\s,>+~{}(])html(?![\w-])/g, '$1.__h').replace(/(^|[\s,>+~{}(])body(?![\w-])/g, '$1.__b').replace(/:root(?![\w-])/g, '.__h');

    // ---------- نسخة من الـ DOM ----------
    const body = d.body, SEL = 'img,canvas,video,input,textarea,select,iframe,object,embed,svg image,[style*="url("]';
    const live = [...body.querySelectorAll(SEL)];
    const clone = body.cloneNode(true);
    const cl = [...clone.querySelectorAll(SEL)];
    clone.querySelectorAll('script,noscript,link,template,source').forEach(x => x.remove());
    await Promise.all(live.map(async (a, i) => {
      const b = cl[i]; if (!b || !b.isConnected && !clone.contains(b)) return;
      const tag = a.tagName.toLowerCase();
      try {
        if (tag === 'img') {
          let src = '';
          if (a.complete && a.naturalWidth) {
            try {
              const s = Math.min(1, 1600 / Math.max(a.naturalWidth, a.naturalHeight)), c = d.createElement('canvas');
              c.width = Math.max(1, Math.round(a.naturalWidth * s)); c.height = Math.max(1, Math.round(a.naturalHeight * s));
              c.getContext('2d').drawImage(a, 0, 0, c.width, c.height);
              src = c.width * c.height > 4e5 ? c.toDataURL('image/jpeg', .85) : c.toDataURL('image/png');
            } catch { src = a.currentSrc ? await grab(a.currentSrc) : ''; }
          }
          b.setAttribute('src', src || EMPTY); b.removeAttribute('srcset'); b.removeAttribute('sizes'); b.removeAttribute('loading');
          if (b.parentNode && b.parentNode.tagName === 'PICTURE') [...b.parentNode.querySelectorAll('source')].forEach(x => x.remove());
        } else if (tag === 'canvas' || tag === 'video') {
          let src = ''; try { const c = d.createElement('canvas'); const W = tag === 'video' ? a.videoWidth : a.width, H = tag === 'video' ? a.videoHeight : a.height;
            if (W && H) { c.width = W; c.height = H; c.getContext('2d').drawImage(a, 0, 0, W, H); src = c.toDataURL('image/jpeg', .85); } } catch {}
          if (!src && tag === 'video' && a.poster) src = await grab(new URL(a.poster, d.baseURI).href);
          const im = d.createElement('img'); im.setAttribute('src', src || EMPTY); im.setAttribute('style', (a.getAttribute('style') || '') + ';width:' + a.clientWidth + 'px;height:' + a.clientHeight + 'px;object-fit:contain;background:' + (src ? 'none' : '#222'));
          im.className = a.className; b.replaceWith(im);
        } else if (tag === 'iframe' || tag === 'object' || tag === 'embed') {
          const dv = d.createElement('div'); dv.setAttribute('style', 'width:' + a.clientWidth + 'px;height:' + a.clientHeight + 'px;background:#8884;display:inline-block'); b.replaceWith(dv);
        } else if (tag === 'input') {
          if (a.type === 'checkbox' || a.type === 'radio') { a.checked ? b.setAttribute('checked', '') : b.removeAttribute('checked'); } else if (a.type !== 'password') b.setAttribute('value', a.value); else b.setAttribute('value', '');
        } else if (tag === 'textarea') { b.textContent = a.value; }
        else if (tag === 'select') { [...b.options].forEach((o, k) => a.options[k] && a.options[k].selected ? o.setAttribute('selected', '') : o.removeAttribute('selected')); }
        else if (tag === 'image') { const h = a.getAttribute('href') || a.getAttribute('xlink:href'); if (h) { const v = await grab(new URL(h, d.baseURI).href); if (v) { b.setAttribute('href', v); b.removeAttribute('xlink:href'); } } }
      } catch {}
      const st = b.getAttribute && b.getAttribute('style');
      if (st && /url\(/i.test(st)) b.setAttribute('style', await inlineUrls(st, d.baseURI));
    }));

    // ---------- الأبعاد ----------
    const de = d.documentElement, sx = w.pageXOffset || 0, sy = w.pageYOffset || 0;
    const VW = Math.max(1, de.clientWidth), VH = Math.max(1, de.clientHeight);
    const FW = Math.max(VW, de.scrollWidth), FH = Math.min(12000, Math.max(VH, de.scrollHeight));
    const W = opt.full ? FW : VW, H = opt.full ? FH : VH;
    const cs = w.getComputedStyle(body), hs = w.getComputedStyle(de);
    const opaque = c => c && c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c);
    const bg = opaque(cs.backgroundColor) ? cs.backgroundColor : opaque(hs.backgroundColor) ? hs.backgroundColor : '#fff';
    const bodyCls = (body.getAttribute('class') || ''), htmlCls = (de.getAttribute('class') || '');
    const bodySt = body.getAttribute('style') || '', htmlSt = de.getAttribute('style') || '';
    const dir = de.getAttribute('dir') || body.getAttribute('dir') || cs.direction;
    clone.removeAttribute('class'); clone.removeAttribute('style'); clone.removeAttribute('id');
    const inner = new XMLSerializer().serializeToString(clone);
    const shift = opt.full ? '' : 'transform:translate(' + (-sx) + 'px,' + (-sy) + 'px);';
    const html =
      '<div xmlns="http://www.w3.org/1999/xhtml" class="__h ' + htmlCls.replace(/[<>"]/g, '') + '" dir="' + (dir === 'rtl' ? 'rtl' : 'ltr') + '" style="' + htmlSt.replace(/"/g, '&quot;') + ';width:' + W + 'px;height:' + H + 'px;overflow:hidden;position:relative;background:' + bg + ';margin:0">' +
      '<style>' + css.replace(/\]\]>/g, '') + '</style>' +
      '<div style="width:' + FW + 'px;' + shift + 'transform-origin:0 0">' +
      inner.replace(/^<body\b/, '<div class="__b ' + bodyCls.replace(/[<>"]/g, '') + '" style="' + bodySt.replace(/"/g, '&quot;') + ';margin:0;min-height:' + FH + 'px"').replace(/<\/body>\s*$/, '</div>') +
      '</div></div>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '"><foreignObject x="0" y="0" width="100%" height="100%">' + html + '</foreignObject></svg>';

    // ---------- رسم وتحميل ----------
    const img = new Image(); img.decoding = 'async';
    await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('فشل تحويل الصفحة لصورة')); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
    await wait(60);
    let sc = Math.min(window.devicePixelRatio || 1, 2); if (W * H * sc * sc > MAXPX) sc = Math.sqrt(MAXPX / (W * H));
    const cv = document.createElement('canvas'); cv.width = Math.max(1, Math.floor(W * sc)); cv.height = Math.max(1, Math.floor(H * sc));
    const cx = cv.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(img, 0, 0, cv.width, cv.height);
    const blob = await new Promise((ok, no) => { try { cv.toBlob(b => b ? ok(b) : no(new Error('المتصفح منع حفظ الصورة')), 'image/png'); } catch { no(new Error('المتصفح منع حفظ الصورة')); } });
    let name = 'page'; try { name = (w.location.pathname.match(/^\/_px\/([^/?#]+)/) ? new URL(atob(RegExp.$1.replace(/-/g, '+').replace(/_/g, '/'))).hostname : d.title || 'page'); } catch { name = 'page'; }
    name = String(name).replace(/[^\w؀-ۿ.-]+/g, '_').slice(0, 40) || 'page';
    const a = document.createElement('a'), u = URL.createObjectURL(blob), n = new Date(), p = x => String(x).padStart(2, '0');
    a.href = u; a.download = 'nexview-' + name + '-' + n.getFullYear() + p(n.getMonth() + 1) + p(n.getDate()) + '-' + p(n.getHours()) + p(n.getMinutes()) + p(n.getSeconds()) + '.png';
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 20000);
    return { w: W, h: H };
  };
})();
