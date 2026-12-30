'use strict';
/*
 * epub 解析核心：ZIP 中央目录 + OPF/NCX 结构 + 章节提取与图片内联
 * 不依赖任何第三方库，只用 node 内置的 zlib。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------------- ZIP ---------------- */
class Zip {
  constructor(buf) {
    this.buf = buf;
    this.entries = new Map();
    this._readCD();
  }

  _readCD() {
    const buf = this.buf;
    if (buf.length < 22) throw new Error('文件太小，不是有效的 epub');

    // 从尾部往前找 EOCD（签名 0x06054b50）
    let eocd = -1;
    const stop = Math.max(0, buf.length - 66000);
    for (let i = buf.length - 22; i >= stop; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 epub（找不到 ZIP 目录结构）');

    let total = buf.readUInt16LE(eocd + 10);
    let cdOff = buf.readUInt32LE(eocd + 16);

    // ZIP64：条目数 0xFFFF 或偏移 0xFFFFFFFF 时改读 ZIP64 EOCD
    if (total === 0xffff || cdOff === 0xffffffff) {
      const loc = this._findSig(0x07064b50, eocd - 20, Math.max(0, eocd - 200));
      if (loc >= 0) {
        const z64 = Number(buf.readBigUInt64LE(loc + 8));
        if (buf.readUInt32LE(z64) === 0x06064b50) {
          total = Number(buf.readBigUInt64LE(z64 + 32));
          cdOff = Number(buf.readBigUInt64LE(z64 + 48));
        }
      }
    }

    let p = cdOff;
    for (let n = 0; n < total; n++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
      const method = buf.readUInt16LE(p + 10);
      let csize = buf.readUInt32LE(p + 20);
      let usize = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const cmtLen = buf.readUInt16LE(p + 32);
      let lho = buf.readUInt32LE(p + 42);
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);

      // ZIP64 扩展字段
      if (usize === 0xffffffff || csize === 0xffffffff || lho === 0xffffffff) {
        const ex = p + 46 + nameLen;
        let q = ex;
        const exEnd = ex + extraLen;
        while (q + 4 <= exEnd) {
          const hid = buf.readUInt16LE(q);
          const hsz = buf.readUInt16LE(q + 2);
          if (hid === 0x0001) {
            let r = q + 4;
            const take = () => { const v = Number(buf.readBigUInt64LE(r)); r += 8; return v; };
            if (usize === 0xffffffff) usize = take();
            if (csize === 0xffffffff) csize = take();
            if (lho === 0xffffffff) lho = take();
          }
          q += 4 + hsz;
        }
      }

      this.entries.set(name.replace(/\\/g, '/'), { method, csize, usize, lho });
      p += 46 + nameLen + extraLen + cmtLen;
    }
    if (!this.entries.size) throw new Error('epub 内没有任何文件');
  }

  _findSig(sig, from, to) {
    for (let i = from; i >= to; i--) {
      if (this.buf.readUInt32LE(i) === sig) return i;
    }
    return -1;
  }

  has(name) { return this.entries.has(name); }

  names() { return [...this.entries.keys()]; }

  /** 读取单个文件，返回 Buffer */
  read(name) {
    const e = this.entries.get(name);
    if (!e) return null;
    const buf = this.buf;
    if (buf.readUInt32LE(e.lho) !== 0x04034b50) return null;
    const nameLen = buf.readUInt16LE(e.lho + 26);
    const extraLen = buf.readUInt16LE(e.lho + 28);
    const start = e.lho + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + e.csize);
    if (e.method === 0) return raw;
    if (e.method === 8) {
      try { return zlib.inflateRawSync(raw); } catch (err) { return null; }
    }
    return null; // 其他压缩方式（bzip2/lzma）epub 规范不允许
  }

  text(name) {
    const b = this.read(name);
    if (!b) return null;
    let s = b.toString('utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return s;
  }
}

/* ---------------- XML 小工具 ---------------- */
function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s;
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return ''; } })
    .replace(/&#(\d+);/g, (_, d) => { try { return String.fromCodePoint(+d); } catch (e) { return ''; } })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttrs(s) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = decodeEntities(m[2] !== undefined ? m[2] : m[3]);
  return out;
}

/** 取出所有 <tag ...> 的属性数组 */
function tags(xml, tag) {
  const out = [];
  const re = new RegExp('<' + tag + '\\b([^>]*)>', 'gi');
  let m;
  while ((m = re.exec(xml))) out.push({ attrs: parseAttrs(m[1]), raw: m[0] });
  return out;
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/* ---------------- 路径 ---------------- */
function dirOf(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function resolveRel(baseFile, rel) {
  let r = String(rel || '').trim();
  if (!r) return '';
  if (/^(https?:|data:|mailto:|javascript:)/i.test(r)) return '';
  r = r.split('#')[0];
  try { r = decodeURIComponent(r); } catch (e) { /* 保留原样 */ }
  if (r.startsWith('/')) return path.posix.normalize(r.slice(1));
  return path.posix.normalize(path.posix.join(dirOf(baseFile), r));
}

/* ---------------- 书名 / 章节标题 ---------------- */
const CHAP_RE = /^\s*(?:第\s*[0-9零一二三四五六七八九十百千万两]+\s*[章节回卷集部篇幕话]|chapter\s+\d+|序章|序言|前言|楔子|引子|尾声|后记|番外|终章|大结局)/i;

function looksLikeTitle(s) {
  if (!s) return false;
  const t = s.trim();
  if (t.length < 1 || t.length > 60) return false;
  if (/[。！？!?；;，,]$/.test(t) && !CHAP_RE.test(t)) return false;
  return CHAP_RE.test(t) || t.length <= 24;
}

function titleFromHtml(html) {
  const m = /<h([1-4])\b[^>]*>([\s\S]{1,400}?)<\/h\1>/i.exec(html);
  if (m) {
    const t = stripTags(m[2]);
    if (t && t.length <= 80) return t;
  }
  const tm = /<title\b[^>]*>([\s\S]{1,300}?)<\/title>/i.exec(html);
  if (tm) {
    const t = stripTags(tm[1]);
    if (t && t.length <= 80) return t;
  }
  return '';
}

/* ---------------- EPUB ---------------- */
const IMG_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp'
};

class Epub {
  constructor(file, opts) {
    this.file = file;
    this.metaOnly = !!(opts && opts.metaOnly);
    this.zip = new Zip(fs.readFileSync(file));
    this.manifest = new Map();  // id -> {href, type, path}
    this.spine = [];            // [{idref, path}]
    this.chapters = [];
    this.title = path.basename(file, path.extname(file));
    this.author = '';
    this.language = '';
    this._imgCache = new Map();
    this._parse();
  }

  /* --- 结构 --- */
  _parse() {
    const z = this.zip;
    if (!z.has('mimetype') && !z.names().some(n => n.endsWith('.opf'))) {
      throw new Error('不是有效的 epub（缺少 OPF 描述文件）');
    }

    // 1. container.xml -> OPF 路径
    let opf = null;
    const container = z.text('META-INF/container.xml');
    if (container) {
      const rf = /<rootfile\b([^>]*)>/i.exec(container);
      if (rf) opf = parseAttrs(rf[1])['full-path'] || null;
    }
    if (!opf || !z.has(opf)) {
      const guess = z.names().filter(n => /\.opf$/i.test(n))[0];
      if (!guess) throw new Error('epub 结构异常：找不到 OPF 文件');
      opf = guess;
    }
    this.opfPath = opf;
    const base = dirOf(opf);
    const xml = z.text(opf) || '';

    // 2. 元数据
    const mt = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(xml);
    if (mt) {
      const t = stripTags(mt[1]);
      if (t) this.title = t;
    }
    const ma = /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(xml);
    if (ma) this.author = stripTags(ma[1]);
    const ml = /<dc:language\b[^>]*>([\s\S]*?)<\/dc:language>/i.exec(xml);
    if (ml) this.language = stripTags(ml[1]);

    // 3. manifest
    for (const it of tags(xml, 'item')) {
      const a = it.attrs;
      if (!a.id || !a.href) continue;
      const p = resolveRel(opf, a.href);
      this.manifest.set(a.id, {
        href: a.href,
        path: p,
        type: (a['media-type'] || '').toLowerCase(),
        props: a.properties || ''
      });
    }

    // 4. spine
    const spineTag = /<spine\b([^>]*)>/i.exec(xml);
    const spineAttrs = spineTag ? parseAttrs(spineTag[1]) : {};
    for (const ir of tags(xml, 'itemref')) {
      const id = ir.attrs.idref;
      const m = this.manifest.get(id);
      if (m) this.spine.push({ idref: id, path: m.path, type: m.type });
    }
    // 没有 spine 时退化为 manifest 里的全部 xhtml
    if (!this.spine.length) {
      for (const [, m] of this.manifest) {
        if (/xhtml|html/.test(m.type)) this.spine.push({ idref: '', path: m.path, type: m.type });
      }
    }
    if (!this.spine.length) throw new Error('epub 结构异常：没有可读章节');

    // 只取元数据 + 章数（书库列表用，不读每章正文，快）
    if (this.metaOnly) {
      this.chapterCount = this.spine.length;
      return;
    }

    // 5. 目录标题：NCX 优先，其次 nav.xhtml
    const titles = this._readToc(spineAttrs.toc, base);

    // 6. 组装章节
    this.chapters = [];
    for (const s of this.spine) {
      const html = this.zip.text(s.path);
      if (!html) continue;
      let t = titles.get(s.path) || '';
      if (!t) t = titleFromHtml(html);
      const plain = stripTags(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' '));
      this.chapters.push({
        path: s.path,
        title: t || '',
        chars: plain.length,
        html
      });
    }
    if (!this.chapters.length) throw new Error('epub 内没有可显示的正文');

    // 7. 章节标题兜底：空标题用「第 N 节」
    let auto = 0;
    for (const c of this.chapters) {
      if (!c.title) {
        auto++;
        c.title = auto === 1 ? '卷首' : '第 ' + auto + ' 节';
      }
    }
    // 8. 去掉明显过短的空白章（封面页等），但保留第一章（常含书名页）
    const keep = this.chapters.filter((c, i) => i === 0 || c.chars > 20);
    if (keep.length) this.chapters = keep;

    // 记录图片资源清单
    this.images = new Map();
    for (const [, m] of this.manifest) {
      const ext = path.posix.extname(m.path).toLowerCase();
      if (IMG_MIME[ext]) this.images.set(m.path, IMG_MIME[ext]);
    }
    this._caseInsensitive = new Map();
    for (const n of this.zip.names()) this._caseInsensitive.set(n.toLowerCase(), n);
  }

  _readToc(tocId, base) {
    const map = new Map(); // 章节路径 -> 标题
    const put = (href, title) => {
      if (!href) return;
      const p = resolveRel(base ? base + '/x' : 'x', href);
      const t = stripTags(title);
      if (t && !map.has(p)) map.set(p, t);
    };

    // EPUB2：NCX
    let ncxPath = '';
    const tocItem = tocId ? this.manifest.get(tocId) : null;
    if (tocItem) ncxPath = tocItem.path;
    if (!ncxPath) {
      for (const [, m] of this.manifest) {
        if (/ncx/i.test(m.type) || /\.ncx$/i.test(m.path)) { ncxPath = m.path; break; }
      }
    }
    if (ncxPath && this.zip.has(ncxPath)) {
      const ncx = this.zip.text(ncxPath) || '';
      const re = /<navPoint\b[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*)\/?>/gi;
      let m;
      while ((m = re.exec(ncx))) {
        const a = parseAttrs(m[2]);
        put(a.src, m[1]);
      }
      if (map.size) return map;
    }

    // EPUB3：nav.xhtml
    for (const [, m] of this.manifest) {
      if (m.props && /nav/.test(m.props)) {
        const nav = this.zip.text(m.path) || '';
        const re = /<a\b([^>]*)>([\s\S]{0,300}?)<\/a>/gi;
        let mm;
        while ((mm = re.exec(nav))) {
          const a = parseAttrs(mm[1]);
          if (!a.href) continue;
          // nav 里的相对路径要基于 nav 文件自身位置
          const p = resolveRel(m.path, a.href);
          const t = stripTags(mm[2]);
          if (t) map.set(p, t);
        }
        if (map.size) return map;
      }
    }
    return map;
  }

  /* --- 对外 --- */
  info() {
    return {
      file: this.file,
      name: path.basename(this.file),
      title: this.title,
      author: this.author,
      language: this.language,
      count: this.chapters.length,
      chapters: this.chapters.map((c, i) => ({ i, title: c.title, chars: c.chars })),
      chars: this.chapters.reduce((a, c) => a + c.chars, 0)
    };
  }

  /** 取第 i 章，图片内联为 data URI */
  chapter(i) {
    const c = this.chapters[i];
    if (!c) return null;
    let html = c.html;
    const self = this;

    html = html.replace(/(\s(?:src|xlink:href)\s*=\s*)(["'])([^"']+)\2/gi,
      (all, pre, q, ref) => {
        if (/^(data:|https?:|mailto:|#)/i.test(ref)) return all;
        const p = resolveRel(c.path, ref);
        const uri = self._dataUri(p);
        return uri ? pre + q + uri + q : all;
      });

    return {
      i,
      title: c.title,
      html,
      next: i + 1 < this.chapters.length ? this.chapters[i + 1].title : '',
      prev: i > 0 ? this.chapters[i - 1].title : ''
    };
  }

  _dataUri(p) {
    if (this._imgCache.has(p)) return this._imgCache.get(p);
    let real = p;
    if (!this.zip.has(real)) real = this._caseInsensitive.get(p.toLowerCase()) || '';
    if (!real) { this._imgCache.set(p, ''); return ''; }
    const ext = path.posix.extname(real).toLowerCase();
    const mime = IMG_MIME[ext];
    if (!mime) { this._imgCache.set(p, ''); return ''; }
    const b = this.zip.read(real);
    if (!b || b.length > 4 * 1024 * 1024) { this._imgCache.set(p, ''); return ''; }
    const uri = 'data:' + mime + ';base64,' + b.toString('base64');
    this._imgCache.set(p, uri);
    return uri;
  }
}

module.exports = { Epub, Zip, stripTags, decodeEntities, resolveRel };

/** 只读元数据（书库列表用），失败返回 null */
Epub.readMeta = function (file) {
  try {
    const b = new Epub(file, { metaOnly: true });
    return { title: b.title, author: b.author, count: b.chapterCount || b.spine.length };
  } catch (e) {
    return null;
  }
};
