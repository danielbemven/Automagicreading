// Läser in bokfiler: EPUB, PDF, Word (.docx), HTML och ren text.
// Resultat: {title, author, paras: [stycke], chapters: [{t: titel, p: styckeindex}]}
(() => {
  const libs = {};
  const lib = src => libs[src] ||= new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok;
    s.onerror = () => { delete libs[src]; no(new Error('Kunde inte ladda en del av appen. Kontrollera uppkopplingen och försök igen.')); };
    document.head.append(s);
  });
  const clean = s => s.replace(/[\u00ad\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const baseName = n => clean(n.replace(/\.[^.]+$/, '').replace(/_/g, ' ')) || 'Namnlös bok';
  const xml = (s, type = 'application/xml') => new DOMParser().parseFromString(s, type);
  const tags = (n, name) => [...n.getElementsByTagNameNS('*', name)];

  // ---- HTML-träd till stycken ----
  const BLOCK = /^(p|div|h[1-6]|li|ul|ol|dl|dt|dd|blockquote|section|article|header|footer|aside|main|figure|figcaption|table|tr|td|th|pre|hr|body)$/;
  const SKIP = /^(script|style|head|nav|svg|math|rt|rp|template|audio|video)$/;
  function walk(root, paras, onId, onHead) {
    let buf = '';
    const flush = () => { const t = clean(buf); buf = ''; if (t) paras.push(t); };
    const go = n => {
      if (n.nodeType === 3 || n.nodeType === 4) { buf += n.data; return; }
      if (n.nodeType !== 1) return;
      const tag = n.localName.toLowerCase();
      if (SKIP.test(tag)) return;
      if (/noteref/.test((n.getAttribute('epub:type') || '') + (n.getAttribute('role') || ''))) return;
      const block = BLOCK.test(tag);
      if (block) flush();
      if (tag === 'br') buf += ' ';
      if (n.id && onId) onId(n.id, paras.length);
      const at = paras.length;
      n.childNodes.forEach(go);
      if (block) flush();
      if (/^h[1-3]$/.test(tag) && paras.length > at && onHead) onHead(paras.slice(at).join(' '), at);
    };
    go(root); flush();
  }

  async function epub(buf) {
    await lib('lib/jszip.min.js');
    const zip = await JSZip.loadAsync(buf);
    const read = async p => { const f = zip.file(p); return f ? f.async('string') : null; };
    const cont = await read('META-INF/container.xml');
    if (!cont) {
      const w = await read('word/document.xml');
      if (w) return docx(w, await read('docProps/core.xml'));
      throw new Error('Filen är varken en EPUB-bok eller ett Word-dokument.');
    }
    const opfPath = tags(xml(cont), 'rootfile')[0]?.getAttribute('full-path');
    const opfText = opfPath && await read(opfPath);
    if (!opfText) throw new Error('EPUB-filen är skadad: innehållslistan saknas.');
    const opf = xml(opfText);
    const resolve = (from, href) => {
      const [path, frag = ''] = href.split('#');
      const parts = from.split('/').slice(0, -1);
      let p = path; try { p = decodeURIComponent(path); } catch {}
      if (!p) return [from, frag];
      for (const s of p.split('/')) s === '..' ? parts.pop() : s !== '.' && parts.push(s);
      return [parts.join('/'), frag];
    };
    const items = {};
    for (const i of tags(opf, 'item')) items[i.getAttribute('id')] =
      { path: resolve(opfPath, i.getAttribute('href') || '')[0], type: i.getAttribute('media-type') || '', props: i.getAttribute('properties') || '' };
    const spine = tags(opf, 'itemref').filter(r => r.getAttribute('linear') !== 'no')
      .map(r => items[r.getAttribute('idref')]).filter(i => i && /html|xml/.test(i.type) && !/\bnav\b/.test(i.props));

    // Kopieringsskyddade böcker har krypterade textfiler
    const enc = await read('META-INF/encryption.xml');
    if (enc) {
      const locked = new Set(tags(xml(enc), 'CipherReference').map(r => { try { return decodeURIComponent(r.getAttribute('URI')); } catch { return ''; } }));
      if (spine.some(s => locked.has(s.path))) throw new Error('Boken är kopieringsskyddad (DRM) och kan inte öppnas här. Prova en EPUB utan skydd.');
    }

    // Innehållsförteckning: EPUB 3 (nav) eller EPUB 2 (ncx)
    let toc = [];
    const ent = document.createElement('textarea');
    const parseX = s => {
      // XML känner inte till &nbsp; med flera, så byt dem mot riktiga tecken först
      const x = s.replace(/&([a-z][a-z0-9]*);/gi, (m, n) => { if (/^(amp|lt|gt|quot|apos)$/.test(n)) return m; ent.innerHTML = m; return ent.value === m ? ' ' : ent.value; });
      const d = xml(x, 'application/xhtml+xml');
      return d.getElementsByTagName('parsererror').length ? xml(x.replace(/<(title|script|style|a|p|div|span|i|b|em)\b([^>]*)\/>/gi, '<$1$2></$1>'), 'text/html') : d;
    };
    const nav = Object.values(items).find(i => /\bnav\b/.test(i.props));
    if (nav) {
      const s = await read(nav.path);
      if (s) {
        const navs = tags(parseX(s), 'nav');
        const n = navs.find(n => /\btoc\b/.test(n.getAttribute('epub:type') || '')) || navs[0];
        if (n) toc = tags(n, 'a').filter(a => a.getAttribute('href')).map(a => [clean(a.textContent), ...resolve(nav.path, a.getAttribute('href'))]);
      }
    }
    if (!toc.length) {
      const ncx = Object.values(items).find(i => /ncx/.test(i.type));
      const s = ncx && await read(ncx.path);
      if (s) toc = tags(xml(s), 'navPoint').map(p => [clean(tags(p, 'text')[0]?.textContent || ''), ...resolve(ncx.path, tags(p, 'content')[0]?.getAttribute('src') || '')]);
    }

    const paras = [], heads = [], at = {};
    for (const s of spine) {
      const src = await read(s.path);
      if (!src) continue;
      at[s.path + '#'] ??= paras.length;
      const d = parseX(src);
      walk(tags(d, 'body')[0] || d.documentElement, paras, (id, p) => { at[s.path + '#' + id] ??= p; }, (t, p) => heads.push({ t, p }));
    }
    let chapters = toc.map(([t, f, id]) => ({ t, p: at[f + '#' + id] ?? at[f + '#'] })).filter(c => c.t && c.p !== undefined);
    if (chapters.length < 2) chapters = heads;
    return { title: clean(tags(opf, 'title')[0]?.textContent || ''), author: clean(tags(opf, 'creator')[0]?.textContent || ''), paras, chapters };
  }

  function docx(s, core) {
    const paras = [], chapters = [];
    for (const p of tags(xml(s), 'p')) {
      let t = '';
      const go = n => { for (const c of n.children) { if (c.localName === 't') t += c.textContent; else if (/^(tab|br|cr)$/.test(c.localName)) t += ' '; else if (!/^(del|p|pPr)$/.test(c.localName)) go(c); } };
      go(p); t = clean(t);
      if (!t) continue;
      const st = tags(p, 'pStyle')[0]?.getAttribute('w:val') || '';
      if (/^(heading|rubrik)\s*[12]$/i.test(st)) chapters.push({ t, p: paras.length });
      paras.push(t);
    }
    const c = core && xml(core);
    return { title: c ? clean(tags(c, 'title')[0]?.textContent || '') : '', author: c ? clean(tags(c, 'creator')[0]?.textContent || '') : '', paras, chapters };
  }

  // ---- PDF ----
  const ENDS = /[.!?…:]["'”’»)\]]*$/;
  function pageLines(items) {
    const lines = [];
    let cur = null;
    for (const it of items) {
      if (it.str === undefined) continue;
      const x = it.transform[4], y = it.transform[5], h = it.height || Math.abs(it.transform[3]) || 0;
      if (it.str.trim()) {
        if (cur && Math.abs(cur.y - y) < Math.max(cur.h, h) * .6 && x >= cur.x2 - cur.h * 2) {
          if (x - cur.x2 > cur.h * .18 && !/\s$/.test(cur.t)) cur.t += ' ';
          cur.t += it.str; cur.x2 = x + it.width; cur.h = Math.max(cur.h, h);
        } else lines.push(cur = { t: it.str, x, y, h, x2: x + it.width });
      } else if (cur && it.str) cur.t += ' ';
    }
    return lines.map(l => ({ ...l, t: l.t.replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim() })).filter(l => l.t);
  }
  const median = a => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0;
  function pdfParas(pages) {
    // Sidhuvuden och sidfötter återkommer på många sidor: räkna dem och ta bort dem
    const key = t => t.replace(/\d+/g, '#').toLowerCase(), seen = {};
    for (const p of pages) for (const k of new Set([p[0], p[1], p.at(-1), p.at(-2)].filter(Boolean).map(l => key(l.t)))) seen[k] = (seen[k] || 0) + 1;
    const often = Math.max(3, pages.length * .15);
    const junk = l => /^[-–—\s]*(\d{1,4}|[ivxl]{1,6})[-–—\s]*$/i.test(l.t) || (seen[key(l.t)] >= often && l.t.length < 90);
    const paras = [], start = [];
    let open = '';
    const add = t => { open = !open ? t : /[a-zà-öø-ÿ][-\u00ad\u2010]$/.test(open) && /^[a-zà-öø-ÿ]/.test(t) ? open.slice(0, -1) + t : open + ' ' + t; };
    const flush = () => { const t = clean(open); open = ''; if (t) paras.push(t); };
    for (const raw of pages) {
      let ls = raw.slice();
      for (let k = 0; k < 2 && ls.length && junk(ls[0]); k++) ls.shift();
      for (let k = 0; k < 2 && ls.length && junk(ls.at(-1)); k++) ls.pop();
      const gap = median(ls.slice(1).map((l, i) => ls[i].y - l.y).filter(g => g > 0));
      const left = median(ls.map(l => l.x)), right = Math.max(0, ...ls.map(l => l.x2)), size = median(ls.map(l => l.h));
      ls.forEach((l, i) => {
        const prev = ls[i - 1];
        let brk;
        if (!prev) brk = !open || ENDS.test(open) || l.h > size * 1.15;
        else {
          const g = prev.y - l.y;
          brk = g > gap * 1.45 || g < -gap || Math.abs(l.h - prev.h) > size * .15 ||
            (l.x > left + size * .7 && l.x < left + size * 4 && prev.x < left + size * .7) ||
            (ENDS.test(prev.t) && prev.x2 < right - (right - left) * .12);
        }
        if (brk) flush();
        if (i === 0) start.push(paras.length + (open ? 1 : 0));
        add(l.t);
      });
      if (!ls.length) start.push(paras.length + (open ? 1 : 0));
    }
    flush();
    return { paras, start };
  }
  async function pdf(buf, progress) {
    await lib('lib/pdf.min.js');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
    let doc;
    try { doc = await pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise; }
    catch (e) { throw new Error(e.name === 'PasswordException' ? 'PDF-filen är låst med lösenord och kan inte öppnas här.' : 'PDF-filen gick inte att läsa. Den kan vara skadad.'); }
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      pages.push(pageLines((await page.getTextContent()).items));
      page.cleanup();
      progress?.(`Läser sida ${i} av ${doc.numPages}`);
    }
    const { paras, start } = pdfParas(pages);
    if (paras.join('').length < 40) throw new Error('PDF-filen innehåller bara bilder av sidor, ingen text att läsa. Den behöver textigenkännas (OCR) först.');
    const chapters = [];
    const outline = await doc.getOutline().catch(() => null);
    const norm = t => clean(t).toLowerCase();
    for (const o of outline || []) try {
      const d = typeof o.dest === 'string' ? await doc.getDestination(o.dest) : o.dest;
      if (!d) continue;
      const pg = typeof d[0] === 'number' ? d[0] : await doc.getPageIndex(d[0]);
      let p = start[pg];
      for (let k = p; k < (start[pg + 1] ?? paras.length); k++) if (norm(paras[k]).startsWith(norm(o.title))) { p = k; break; }
      if (p < paras.length) chapters.push({ t: clean(o.title), p });
    } catch {}
    const info = (await doc.getMetadata().catch(() => null))?.info || {};
    doc.destroy();
    const title = clean(info.Title || '');
    return { title: /^(untitled|microsoft word|.*\.(docx?|pdf|indd|qxd))/i.test(title) ? '' : title, author: clean(info.Author || ''), paras, chapters };
  }

  // ---- Text ----
  function decode(buf) {
    const b = new Uint8Array(buf);
    if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
  }
  function text(s) {
    s = s.replace(/\r\n?/g, '\n');
    const lines = s.split('\n').filter(l => l.trim());
    const wrapped = /\n\s*\n/.test(s.trim()) || (lines.length > 3 && median(lines.map(l => l.length)) < 85 && lines.filter(l => ENDS.test(l.trim())).length < lines.length * .6);
    const blocks = wrapped ? s.split(/\n\s*\n/).map(b => b.replace(/([a-zà-öø-ÿ])-\n\s*(?=[a-zà-öø-ÿ])/g, '$1')) : lines;
    const paras = [], chapters = [];
    for (const b of blocks) {
      const md = b.match(/^\s*#{1,3}\s+(.+)/);
      const t = clean(b.replace(/^\s*#{1,6}\s+/, ''));
      if (!t) continue;
      if (md) chapters.push({ t: clean(md[1]), p: paras.length });
      paras.push(t);
    }
    return { title: '', author: '', paras, chapters };
  }
  function html(s) {
    const d = xml(s, 'text/html'), paras = [], chapters = [];
    walk(d.body, paras, null, (t, p) => chapters.push({ t, p }));
    return { title: clean(d.title), author: '', paras, chapters };
  }

  // ---- Gemensam efterbehandling ----
  const HEAD = /^((kapitel|kap\.|chapter|del|part|bok)\s+(\d+|[ivxlc]+|[a-zåäö]+)\b.{0,60}|(prolog|epilog|förord|efterord|inledning)\b.{0,30}|[IVXLC]{1,7}\.?|\d{1,3}\.?)$/i;
  function finish(b, name) {
    b.title ||= baseName(name);
    if (!b.paras.length) throw new Error('Det finns ingen text att läsa i filen.');
    if (b.chapters.length < 2) {
      const found = [];
      b.paras.forEach((t, p) => { if (t.length < 80 && HEAD.test(t) && !/[,;]$/.test(t)) found.push({ t, p }); });
      if (found.length > 1) b.chapters = found;
    }
    b.chapters.sort((x, y) => x.p - y.p);
    b.chapters = b.chapters.filter((c, i, a) => !i || c.p !== a[i - 1].p);
    if (b.chapters.length < 2) {           // inga kapitel i filen: dela i lagom långa delar
      b.chapters = []; let n = 1e9;
      b.paras.forEach((t, p) => { if (n >= 2500) { b.chapters.push({ t: `Del ${b.chapters.length + 1}`, p }); n = 0; } n += t.split(' ').length; });
      if (b.chapters.length === 1) b.chapters[0].t = 'Hela texten';
    } else if (b.chapters[0].p > 0) b.chapters.unshift({ t: 'Början', p: 0 });
    return b;
  }

  window.readBook = async (file, progress) => {
    const buf = await file.arrayBuffer(), b = new Uint8Array(buf);
    const sig = String.fromCharCode(...b.slice(0, 1024));
    let r;
    if (sig.startsWith('PK')) r = await epub(buf);
    else if (sig.includes('%PDF-')) r = await pdf(buf, progress);
    else if (sig.slice(60, 68) === 'BOOKMOBI') throw new Error('Kindle-format (MOBI, AZW) går inte att öppna. Prova boken som EPUB eller PDF.');
    else if (sig.startsWith('{\\rtf') || sig.startsWith('\xd0\xcf\x11\xe0')) throw new Error('Det här äldre dokumentformatet stöds inte. Spara filen som .docx, PDF eller text.');
    else if (b.slice(0, 4000).some((c, i) => c === 0 && !/^(\xff\xfe|\xfe\xff)/.test(sig))) throw new Error('Filtypen stöds inte. Välj EPUB, PDF, Word eller text.');
    else { const s = decode(buf); r = /^\s*(<!doctype html|<html|<\?xml)/i.test(s) ? html(s) : text(s); }
    return finish(r, file.name);
  };
  window.readText = (s, title) => finish(text(s), title);
})();
