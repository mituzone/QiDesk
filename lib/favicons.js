'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DATA_DIR, db } = require('../db');
const { requireAuth } = require('./auth');
const { navigationUrl } = require('../public/navigation');
const faviconRoutes = require('express').Router();

/* ==================== Favicon 自动获取（服务端抓取 + 本地缓存） ==================== */

const FAVICON_DIR = path.join(DATA_DIR, 'favicons');
fs.mkdirSync(FAVICON_DIR, { recursive: true });
const FAVICON_TTL_MS = 7 * 24 * 3600 * 1000;   // 缓存 7 天
const FAVICON_MAX_BYTES = 512 * 1024;           // 单个图标最大 512KB（sun-panel 取 1MB，这里更保守）
const FAVICON_PAGE_MAX_BYTES = 600 * 1024;      // 只读首页前 600KB：图标声明一定在 <head> 里
const FAVICON_TIMEOUT_MS = 6000;
const FAVICON_PAGE_TIMEOUT_MS = 8000;           // 首页 HTML 允许更久（跨境站点较慢）
const FAVICON_DEADLINE_MS = 20000;              // 单次「获取图标」的总时长上限
const FAVICON_MAX_TRIES = 12;                   // 候选图标最多尝试数，避免坏站点拖太慢

// 带超时的 fetch
async function fetchWithTimeout(url, opts = {}, timeoutMs = FAVICON_TIMEOUT_MS) {
  // fetch 在收到响应头时就会返回，超时必须覆盖后续响应体读取。
  if (!/^https?:\/\//i.test(url)) throw new Error('仅支持 HTTP/HTTPS');
  return fetch(url, {
    ...opts,
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; nav-panel/1.0)', ...opts.headers },
    signal: AbortSignal.timeout(timeoutMs)
  });
}

function safeFaviconName(host) {
  return String(host).replace(/[^a-zA-Z0-9.-]/g, '_').slice(0, 100);
}
function faviconMetaPath(host) {
  return path.join(FAVICON_DIR, safeFaviconName(host) + '.json');
}

/* ---------- 图标获取：解析网页里的图标声明（参考 sun-panel 的 siteFavicon） ----------
 * sun-panel 的做法：用浏览器 UA 抓目标页面 → 收集所有 rel 含 "icon" 的 <link> →
 * 取第一个 href（支持相对路径 / 协议相对路径）→ 下载到服务器（限制 1MB）。
 * 这里在此基础上做了几处增强：
 *   1) 不再只看第一个，而是按「图标类型 + 声明尺寸 + 是否矢量」打分，优先高清图标；
 *   2) 逐个尝试候选，单个 404 / 太大 / 不是图片就自动换下一个；
 *   3) 首页解析失败时按 favicon.ico 兜底（原协议 + 另一协议）；
 *   4) 通过文件头识别格式，兼容 text/plain 等错误 content-type；
 *   5) 同时支持手工填写页面子路径（如 /admin）与 <base href>。
 */

function decodeHtmlAttr(s) {
  return String(s || '')
    .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&#x2f;/gi, '/');
}

// 读取标签属性：兼容双引号 / 单引号 / 无引号；要求属性名前是空白，避免误匹配 data-base-href
function readHtmlAttr(tag, name) {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

// 通过文件头判断图片格式；返回 null 表示不是可识别的图片
function sniffImage(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return { ext: 'png', ct: 'image/png', format: 'PNG' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', ct: 'image/jpeg', format: 'JPEG' };
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return { ext: 'gif', ct: 'image/gif', format: 'GIF' };
  if (buf.length > 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return { ext: 'webp', ct: 'image/webp', format: 'WebP' };
  }
  if (buf.length > 6 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) {
    const count = buf.readUInt16LE(4);
    if (count > 0 && count < 64) return { ext: 'ico', ct: 'image/x-icon', format: 'ICO' };
  }
  const head = buf.slice(0, 2048).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml|<!--|<!doctype|<svg)/i.test(head) && /<svg[\s>]/i.test(head)) {
    return { ext: 'svg', ct: 'image/svg+xml', format: 'SVG' };
  }
  return null;
}

// 从 HTML 中提取候选图标，按优先级从高到低返回
function parseIconCandidates(html, pageUrl) {
  const found = [];
  // <base href> 会改变相对图标的解析基准
  let base = pageUrl;
  const baseTag = /<base\b[^>]*>/i.exec(html);
  if (baseTag) {
    const h = decodeHtmlAttr(readHtmlAttr(baseTag[0], 'href')).trim();
    if (h) { try { base = new URL(h, pageUrl).href; } catch { /* 忽略非法 base */ } }
  }

  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = decodeHtmlAttr(readHtmlAttr(tag, 'rel')).toLowerCase().replace(/\s+/g, ' ').trim();
    if (!rel || !rel.includes('icon')) continue;   // sun-panel 同款判定：rel 里含 icon 就收
    const href = decodeHtmlAttr(readHtmlAttr(tag, 'href')).trim();
    if (!href || /^(data|javascript|blob|mailto):/i.test(href)) continue;
    let url;
    try { url = new URL(href, base).href; } catch { continue; }
    if (!/^https?:/i.test(url)) continue;

    const type = readHtmlAttr(tag, 'type').toLowerCase();
    const sizes = readHtmlAttr(tag, 'sizes');
    const tokens = rel.split(' ');
    let kind, weight;
    // 高分优先：高清触屏图标 > 普通 icon > shortcut icon > fluid/alternate > mask
    if (rel.includes('apple-touch-icon-precomposed')) { kind = 'apple-touch-icon'; weight = 370; }
    else if (rel.includes('apple-touch-icon')) { kind = 'apple-touch-icon'; weight = 380; }
    else if (rel.includes('mask-icon')) { kind = 'mask-icon'; weight = 40; }
    else if (rel.includes('fluid-icon')) { kind = 'fluid-icon'; weight = 260; }
    else if (tokens.includes('alternate')) { kind = 'alternate icon'; weight = 250; }
    else if (tokens.includes('icon')) { kind = tokens.includes('shortcut') ? 'shortcut icon' : 'icon'; weight = tokens.includes('shortcut') ? 290 : 300; }
    else { kind = 'icon'; weight = 200; }

    let maxDim = 0;
    for (const m of sizes.matchAll(/(\d+)\s*[x×]\s*(\d+)/gi)) maxDim = Math.max(maxDim, Number(m[1]), Number(m[2]));
    // 只有真正矢量的图标才按「无限分辨率」加权：sizes="any" 挂在 .ico 上很常见，不能当矢量
    const vector = /svg/i.test(type) || /\.svg(\?|#|$)/i.test(url);
    const score = weight + Math.min(200, maxDim) + (vector ? 120 : 0);
    found.push({ url, kind, sizes, score, vector });
  }

  // 同一地址只保留最高分，再整体降序
  const best = new Map();
  for (const c of found) {
    const prev = best.get(c.url);
    if (!prev || c.score > prev.score) best.set(c.url, c);
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
}

// favicon.ico 兜底：先按原协议，再试另一协议（内网机器常只开 http）
function faviconFallbackCandidates(origin, originKey) {
  const alt = origin.startsWith('https://') ? 'http' : 'https';
  return {
    primary: { url: `${origin}/favicon.ico`, kind: 'favicon.ico', score: 0 },
    alternate: { url: `${alt}://${originKey}/favicon.ico`, kind: 'favicon.ico', score: 0 }
  };
}

/* 直连抓取全部失败时的第三方兜底（明确设置 FAVICON_PROVIDER=1 时启用）
 * 只对公网域名使用：内网 IP / localhost / 单段主机名不发送，避免泄露内网信息。 */
const FAVICON_PROVIDER_ENABLED = process.env.FAVICON_PROVIDER === '1';
function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal') || h.endsWith('.home')) return true;
  if (h.includes(':')) return true;                              // IPv6 暂不兜底
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return !h.includes('.');                                      // 单段主机名按内网处理
}
function faviconProviderCandidates(hostname) {
  if (!FAVICON_PROVIDER_ENABLED || isPrivateHostname(hostname)) return [];
  return [{
    url: `https://favicon.im/${encodeURIComponent(hostname)}?larger=true&throw-error-on-404=true`,
    kind: 'favicon.im',
    score: 0,
    provider: true
  }];
}

// 流式读取并限制大小，避免超大响应把内存打爆
async function readLimited(resp, maxBytes) {
  if (!resp.body) return Buffer.from(await resp.arrayBuffer());
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* 已中断 */ }
      throw new Error(`内容超过 ${Math.round(maxBytes / 1024)}KB`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

// 只取开头 N 字节（首页 HTML 往往几百 KB，图标声明在 <head>，无需整页读完）
async function readHead(resp, maxBytes) {
  if (!resp.body) return (await resp.arrayBuffer()).slice(0, maxBytes);
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      chunks.push(buf);
      total += buf.length;
    }
  } finally {
    try { await reader.cancel(); } catch { /* 已读完时取消会忽略 */ }
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

// 下载单个候选图标并校验格式
async function downloadIcon(url, timeoutMs) {
  const r = await fetchWithTimeout(url, { headers: { accept: 'image/*,*/*;q=0.8' } }, timeoutMs || FAVICON_TIMEOUT_MS);
  if (!r.ok) { await r.body?.cancel(); throw new Error(`HTTP ${r.status}`); }
  const declared = Number(r.headers.get('content-length') || 0);
  if (declared && declared > FAVICON_MAX_BYTES) {
    await r.body?.cancel();
    throw new Error(`文件过大（${Math.round(declared / 1024)}KB）`);
  }
  const buf = await readLimited(r, FAVICON_MAX_BYTES);
  if (!buf.length) throw new Error('内容为空');
  const sig = sniffImage(buf);
  if (!sig) throw new Error(`响应不是图片（${r.headers.get('content-type') || '未知类型'}）`);
  return { buf, ...sig };
}

// 读取图片声明的像素尺寸（PNG 的 IHDR / ICO 的最大图层），不解码像素
function imageSize(buf, format) {
  try {
    if (format === 'PNG' && buf.length >= 24) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (format === 'ICO' && buf.length > 6) {
      const count = buf.readUInt16LE(4);
      let best = null;
      for (let i = 0; i < count; i++) {
        const off = 6 + i * 16;
        if (off + 16 > buf.length) break;
        const w = buf[off] === 0 ? 256 : buf[off];
        const h = buf[off + 1] === 0 ? 256 : buf[off + 1];
        if (!best || w > best.w) best = { w, h };
      }
      return best;
    }
  } catch { /* 尺寸只用于展示 */ }
  return null;
}

// 汇总图标信息（格式 / 像素尺寸 / 是否满幅）
function inspectImage(buf, ct) {
  const sig = sniffImage(buf);
  const format = sig ? sig.format : (/svg/i.test(ct || '') ? 'SVG' : 'IMG');
  const size = imageSize(buf, format);
  return {
    format,
    w: size ? size.w : null,
    h: size ? size.h : null,
    bleed: detectFullBleed(buf, sig ? sig.ct : ct)
  };
}

/* ---------- 图标「是否满幅」检测 ----------
 * 满幅图标（如蓝底白字的 App 图标、无透明边距）套白底框会显得很丑：
 * 白色圆角框里再嵌一个尖角方块。检测边缘像素是否不透明即可判定。
 * 纯标准库实现：PNG 需要 inflate + 反滤波，ICO 直接读 DIB。
 */

// 解码 8bit PNG（支持 RGB / RGBA），返回 { w, h, rgba } 或 null
function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let off = 8, w = 0, h = 0, depth = 0, ctype = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.slice(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (depth !== 8 || (ctype !== 2 && ctype !== 6) || !w || !h || !idat.length) return null;
  if (w * h > 1024 * 1024) return null;
  const ch = ctype === 6 ? 4 : 3;
  const stride = w * ch;
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * h }); } catch { return null; }
  if (raw.length < (stride + 1) * h) return null;
  const rgba = Buffer.alloc(w * h * 4, 255);
  let prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[p++];
    const line = Buffer.from(raw.slice(p, p + stride));
    p += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? line[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      line[i] = v & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const s = x * ch, d = (y * w + x) * 4;
      rgba[d] = line[s]; rgba[d + 1] = line[s + 1]; rgba[d + 2] = line[s + 2];
      rgba[d + 3] = ch === 4 ? line[s + 3] : 255;
    }
    prev = line;
  }
  return { w, h, rgba };
}

// 解码 ICO 中最大的图层（BMP 或 PNG 压缩），返回 { w, h, rgba } 或 null
function decodeIco(buf) {
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) return null;
  const count = buf.readUInt16LE(4);
  let best = null;
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    if (off + 16 > buf.length) break;
    const w = buf[off] === 0 ? 256 : buf[off];
    const size = buf.readUInt32LE(off + 8);
    const dataOff = buf.readUInt32LE(off + 12);
    if (dataOff + size > buf.length) continue;
    if (!best || w > best.w) best = { w, size, dataOff };
  }
  if (!best) return null;
  const data = buf.slice(best.dataOff, best.dataOff + best.size);
  if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47) return decodePng(data);

  // BMP 形式：BITMAPINFOHEADER + 像素（bottom-up，行 4 字节对齐）
  if (data.length < 40) return null;
  const headerSize = data.readUInt32LE(0);
  const w = data.readInt32LE(4);
  const hAbs = Math.abs(data.readInt32LE(8));
  const bpp = data.readUInt16LE(14);
  const height = Math.round(hAbs / 2) || hAbs;  // ICO 的 DIB 高度含 AND 掩码，像素部分为一半
  if (w <= 0 || !height || w * height > 1024 * 1024 || (bpp !== 32 && bpp !== 24)) return null;
  const stride = Math.ceil(w * bpp / 8 / 4) * 4;
  if (headerSize + stride * height > data.length) return null;
  const pxOff = headerSize;
  const rgba = Buffer.alloc(w * height * 4, 255);
  const topDown = data.readInt32LE(8) < 0;
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    for (let x = 0; x < w; x++) {
      const s = pxOff + srcY * stride + x * (bpp / 8);
      if (s + 2 >= data.length) continue;
      const d = (y * w + x) * 4;
      rgba[d] = data[s + 2]; rgba[d + 1] = data[s + 1]; rgba[d + 2] = data[s];
      rgba[d + 3] = bpp === 32 ? data[s + 3] : 255;
    }
  }
  return { w, h: height, rgba };
}

// 依据 content-type / 文件头选择解码器并判断是否满幅
function detectFullBleed(buf, ct) {
  try {
    let img = null;
    const isIco = /x-icon|vnd\.microsoft\.icon|\.ico/i.test(ct) ||
      (buf.length > 4 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1 && buf.readUInt16LE(4) > 0 && buf.readUInt16LE(4) < 64);
    if (/svg/i.test(ct)) return false;                  // SVG 一般自带透明边距，按普通图标处理
    if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) img = decodePng(buf);
    if (!img && isIco) img = decodeIco(buf);
    if (!img) return false;                             // jpeg/gif/webp 等不检测，保守按普通图标

    const { w, h, rgba } = img;
    if (!w || !h) return false;
    // 采样四条边：不透明像素占比 > 92% 视为满幅
    let total = 0, opaque = 0;
    const stepX = Math.max(1, Math.floor(w / 40));
    const stepY = Math.max(1, Math.floor(h / 40));
    for (let x = 0; x < w; x += stepX) {
      for (const y of [0, h - 1]) { total++; if (rgba[(y * w + x) * 4 + 3] >= 245) opaque++; }
    }
    for (let y = 0; y < h; y += stepY) {
      for (const x of [0, w - 1]) { total++; if (rgba[(y * w + x) * 4 + 3] >= 245) opaque++; }
    }
    return total > 0 && opaque / total > 0.92;
  } catch { return false; }
}

function readFaviconMeta(host) {
  try {
    const meta = JSON.parse(fs.readFileSync(faviconMetaPath(host), 'utf8'));
    if (meta.host !== host || !/^[\w.-]+\.(png|jpg|gif|webp|ico|svg)$/.test(meta.file)) return null;
    return meta;
  } catch { return null; }
}

// 抓取并缓存某站点的 favicon；命中且未过期则直接返回缓存
// originKey 形如 "nas.example.com:8080"（含端口，无协议）；origin 为完整 "http://host:port"
// pageUrl 为用户填写的完整地址（可能带子路径），会作为首个解析页面
async function fetchIconForHost(originKey, origin, force, pageUrl) {
  const cached = readFaviconMeta(originKey);
  const fresh = cached && cached.ts && Date.now() - cached.ts < FAVICON_TTL_MS;
  if (!force && fresh && cached.file && fs.existsSync(path.join(FAVICON_DIR, cached.file))) {
    // 老版本缓存字段不全，就地补算并回写（格式 / 尺寸 / 满幅）
    if (typeof cached.bleed === 'undefined' || !cached.format) {
      try {
        const b = fs.readFileSync(path.join(FAVICON_DIR, cached.file));
        const info = inspectImage(b, cached.ct);
        Object.assign(cached, { bleed: info.bleed, format: info.format, width: info.w, height: info.h, bytes: b.length });
        fs.writeFileSync(faviconMetaPath(originKey), JSON.stringify(cached));
      } catch { cached.bleed = !!cached.bleed; }
    }
    return cached;
  }

  // 1) 解析页面里的图标声明：用户填写的地址 → 站点根 → 另一协议
  //    （参考 sun-panel：先按填写地址抓页面，子路径页面的相对图标才能解析正确）
  const deadline = Date.now() + FAVICON_DEADLINE_MS;              // 整个抓取流程的硬上限，避免坏站点拖太久
  const timeLeft = () => deadline - Date.now();
  const pages = [];
  const pushPage = (u) => {
    if (!u) return;
    let href = String(u);
    try { href = new URL(href).href; } catch { return; }        // 归一化：https://a.com 与 https://a.com/ 视为同一页
    href = href.split('#')[0];
    if (!pages.includes(href)) pages.push(href);
  };
  if (pageUrl) pushPage(pageUrl);
  pushPage(origin + '/');
  pushPage((origin.startsWith('https://') ? 'http' : 'https') + '://' + originKey + '/');

  const pageErrors = [];
  let candidates = [];
  let pageTimedOut = false;
  for (const p of pages) {
    if (timeLeft() < 1500) break;
    try {
      const timeout = Math.min(FAVICON_PAGE_TIMEOUT_MS, timeLeft());
      const r = await fetchWithTimeout(p, { headers: { accept: 'text/html,application/xhtml+xml' } }, timeout);
      if (!r.ok) { await r.body?.cancel(); pageErrors.push(`${p} → HTTP ${r.status}`); continue; }
      const html = (await readHead(r, FAVICON_PAGE_MAX_BYTES)).toString('utf8');
      const found = parseIconCandidates(html, r.url || p);
      if (found.length) { candidates = found; break; }
      pageErrors.push(`${p} 未声明图标`);
    } catch (e) {
      pageErrors.push(`${p} → ${e.message || e}`);
      // 超时 / 连接中断说明主机整体不可达，换协议再试大概率还是超时，直接进入兜底链路
      if (/abort|timeout|timed out/i.test(`${e.name || ''} ${e.message || ''}`)) { pageTimedOut = true; break; }
    }
  }

  // 2) 候选逐个尝试：页面图标 → 根目录 favicon.ico → 第三方兜底 → 另一协议 favicon.ico
  //    404 / 过大 / 不是图片就自动换下一个
  let hostname = '';
  try { hostname = new URL(origin).hostname; } catch { /* origin 由路由参数拼出，正常不会失败 */ }
  const { primary, alternate } = faviconFallbackCandidates(origin, originKey);
  const providers = faviconProviderCandidates(hostname);
  // 站点整体超时（常见于被墙 / 防火墙拦住）时直连 favicon.ico 也大概率失败，先走第三方兜底更省时间
  const order = pageTimedOut
    ? [...providers, primary, alternate]
    : [...candidates, primary, ...providers, alternate];
  const tries = [];
  const seen = new Set();
  for (const c of order) {
    if (seen.has(c.url) || tries.length >= FAVICON_MAX_TRIES) continue;
    seen.add(c.url);
    tries.push(c);
  }

  const iconErrors = [];
  for (const c of tries) {
    if (timeLeft() < 1200) { iconErrors.push(`${c.url} → 跳过（总时长超限）`); break; }
    try {
      const { buf, ext, ct } = await downloadIcon(c.url, Math.min(FAVICON_TIMEOUT_MS, timeLeft()));
      const info = inspectImage(buf, ct);
      const file = safeFaviconName(originKey) + '.' + ext;
      fs.writeFileSync(path.join(FAVICON_DIR, file), buf);
      // 格式变化时清掉同 host 的旧文件，避免缓存目录堆积
      const prev = readFaviconMeta(originKey);
      if (prev && prev.file && prev.file !== file) {
        try { fs.unlinkSync(path.join(FAVICON_DIR, prev.file)); } catch { /* 文件被占用时忽略 */ }
      }
      const meta = {
        host: originKey, file, ct: info.ct || ct, bleed: info.bleed,
        format: info.format, width: info.w, height: info.h, bytes: buf.length,
        source: new URL(c.url).origin, kind: c.kind, sizes: c.sizes || '', provider: !!c.provider, ts: Date.now()
      };
      fs.writeFileSync(faviconMetaPath(originKey), JSON.stringify(meta));
      return meta;
    } catch (e) {
      iconErrors.push(`${c.kind} ${c.url} → ${e.message || e}`);
    }
  }

  const detail = iconErrors[0] || pageErrors[0] || '';
  throw new Error(`未找到可用的站点图标（已尝试 ${tries.length} 个地址${detail ? '；首个错误：' + detail : ''}）`);
}

// 触发抓取：POST /api/favicon/fetch { url, force? }
faviconRoutes.post('/api/favicon/fetch', requireAuth, async (req, res) => {
  const raw = navigationUrl(req.body?.url);
  let u = null;
  try { u = new URL(raw); } catch {}
  // originKey 保留端口：nas.example.com:8080；使用协议默认端口时与 hostname 一致
  const originKey = u ? (u.port ? `${u.hostname}:${u.port}` : u.hostname) : null;
  if (!originKey || !/^https?:$/.test(u.protocol) || !/^[a-zA-Z0-9._:\-\[\]]+$/.test(u.hostname)) {
    return res.status(400).json({ error: '请先填写有效的内网或外网地址' });
  }
  try {
    const meta = await fetchIconForHost(originKey, `${u.protocol}//${u.host}`, !!req.body?.force, u.href);
    const buf = fs.readFileSync(path.join(FAVICON_DIR, meta.file));
    res.json({
      dataUrl: `data:${meta.ct};base64,${buf.toString('base64')}`,
      source: meta.source ? new URL(meta.source).origin : '',
      kind: meta.kind,
      format: meta.format,
      bytes: buf.length,
      width: meta.width || null,
      height: meta.height || null,
      provider: !!meta.provider,
      bleed: !!meta.bleed
    });
  } catch (e) {
    res.status(502).json({ error: `未能获取图标：${e.message || e}` });
  }
});

// 读取缓存的图标文件（图片加载时自动带上会话 Cookie）
faviconRoutes.get('/api/favicon/icon/:host', requireAuth, (req, res) => {
  const meta = readFaviconMeta(req.params.host);
  if (!meta || !fs.existsSync(path.join(FAVICON_DIR, meta.file))) {
    return res.status(404).end();
  }
  res.setHeader('Content-Type', meta.ct || 'image/png');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Cache-Control', 'private, max-age=604800');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(FAVICON_DIR, meta.file));
});

/* ==================== 一次性数据迁移 ==================== */

// 判断已存的图标数据是否残缺（早期版本把 icon_value 截断到 2000 字符，导致图片只画出一小块）
function isBrokenImage(buf) {
  if (!buf || buf.length < 64) return true;
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) {
    return !buf.includes(Buffer.from('IEND', 'ascii'));      // PNG 必须有 IEND 结尾
  }
  if (buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) {
    const count = buf.readUInt16LE(4);                        // ICO：每个图层的数据必须完整落在缓冲区内
    if (!count || count > 64) return true;
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16;
      if (off + 16 > buf.length) return true;
      const size = buf.readUInt32LE(off + 8);
      const dOff = buf.readUInt32LE(off + 12);
      if (dOff + size > buf.length) return true;
    }
    return false;
  }
  return false;                                               // SVG 等文本格式不做长度判断
}

// 早期抓取的 favicon 一律按「透明图标」渲染（套白框），满幅图标会显得很丑；
// 且旧版保存时会把 icon_value 截断到 2000 字符造成坏图。启动时统一修复。
async function migrateFaviconBleed() {
  let rows = [];
  try {
    rows = db.prepare("SELECT id, icon_type, icon_value, inner_url, outer_url FROM items WHERE icon_type IN ('favicon','favicon-bleed')").all();
  } catch { return; }
  if (!rows.length) return;

  let converted = 0, repaired = 0, failed = 0;
  for (const row of rows) {
    const m = /^data:([^;]+);base64,(.+)$/i.exec(row.icon_value || '');
    const buf = m ? Buffer.from(m[2], 'base64') : null;

    // 1) 残缺图标：按卡片地址重新抓取修复
    if (!buf || isBrokenImage(buf)) {
      const raw = String(row.inner_url || row.outer_url || '').trim();
      if (!raw) { failed++; continue; }
      try {
        const u = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : 'http://' + raw);
        const key = u.port ? `${u.hostname}:${u.port}` : u.hostname;
        const meta = await fetchIconForHost(key, `${u.protocol}//${u.host}`, true, u.href);
        const b = fs.readFileSync(path.join(FAVICON_DIR, meta.file));
        const dataUrl = `data:${meta.ct};base64,${b.toString('base64')}`;
        const result = db.prepare('UPDATE items SET icon_type=?, icon_value=? WHERE id=? AND icon_value=? AND icon_type=?')
          .run(meta.bleed ? 'favicon-bleed' : 'favicon', dataUrl, row.id, row.icon_value, row.icon_type);
        if (!result.changes) continue;
        repaired++;
        console.log(`[migrate] 已修复残缺图标：卡片 ${row.id}「${b.length} 字节」`);
      } catch (e) {
        failed++;
        console.warn(`[migrate] 卡片 ${row.id} 图标重新抓取失败：${e.message || e}`);
      }
      continue;
    }

    // 2) 正常图标：满幅的改为 favicon-bleed（渲染时不加白框）
    if (row.icon_type === 'favicon' && detectFullBleed(buf, m[1])) {
      db.prepare("UPDATE items SET icon_type='favicon-bleed' WHERE id=?").run(row.id);
      converted++;
    }
  }
  console.log(`[migrate] 图标检查：共 ${rows.length} 张，修复残缺 ${repaired}，改判满幅 ${converted}，失败 ${failed}`);
}

module.exports = { faviconRoutes, migrateFaviconBleed };
