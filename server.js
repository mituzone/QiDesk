/**
 * server.js — nav-panel 后端服务
 *
 * 功能：认证（多账号隔离）、分组/卡片 CRUD、外观设置、Lucide 图标库、
 *       站点图标自动抓取（多候选解析 + 本地缓存）、系统状态、
 *       Docker 容器管理（通过 docker.sock / named pipe）
 * 运行前提：Node.js >= 22.5（依赖内置 node:sqlite）
 */
'use strict';

const express = require('express');
const { registerAuth, requireAuth, requireAdmin, getSettings } = require('./lib/auth');
const fs = require('fs');
const path = require('path');
const { db, DATA_DIR, runInTx } = require('./db');

const PORT = process.env.PORT || 3000;
const { navigationUrl } = require('./public/navigation');
const DEFAULT_SETTINGS = {
  logoType: 'text',   // text | image
  logo: '',           // dataURL，仅 logoType=image 时使用
  wallpaper: '',      // dataURL
  blur: 0,            // 壁纸模糊 0-30 px
  glow: 1,            // 默认背景光晕（参考站风格渐变色晕）1 开 / 0 关
  glass: 2,           // 毛玻璃强度 0 关闭 / 1 柔和 / 2 适中（默认）/ 3 浓郁
  theme: 'dark',      // dark 深色（默认） | light 浅色 | auto 跟随本地时间自动切换
  cardLayout: 'horizontal', // 卡片布局 horizontal 图标在左（默认） | vertical 图标在上
  siteName: '',       // 站点名称（左上角显示，留空回退用户名）
  searchEngine: 'bing', // 默认搜索引擎 bing | baidu | google | duck
  customCss: '',
  customJs: ''
};

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  next();
});
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method) && req.get('Sec-Fetch-Site') === 'cross-site') {
    return res.status(403).json({ error: '请在面板页面内操作' });
  }
  next();
});
app.use(express.json({ limit: '12mb' }));

registerAuth(app, DEFAULT_SETTINGS);

// 空串允许清除图片；只接受图片 dataURL，按实际字节数检查边界。
function validImage(v) {
  return v === '' || (typeof v === 'string' && /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(v));
}
function imageTooLarge(v, maxMB) {
  return Buffer.byteLength(v.slice(v.indexOf(',') + 1), 'base64') > maxMB * 1024 * 1024;
}

/* ==================== 分组 ==================== */

app.get('/api/groups', requireAuth, (req, res) => {
  res.json({ groups: db.prepare('SELECT * FROM groups WHERE user_id=? ORDER BY sort_order, id').all(req.user.id) });
});

app.post('/api/groups', requireAuth, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '分组名称不能为空' });
  if (name.length > 30) return res.status(400).json({ error: '分组名称最长 30 个字符' });
  const order = (db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 AS o FROM groups WHERE user_id=?').get(req.user.id)).o;
  const info = db.prepare('INSERT INTO groups (user_id, name, sort_order) VALUES (?,?,?)').run(req.user.id, name, order);
  res.json({ group: db.prepare('SELECT * FROM groups WHERE id=?').get(info.lastInsertRowid) });
});

app.put('/api/groups/:id', requireAuth, (req, res) => {
  const g = db.prepare('SELECT * FROM groups WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!g) return res.status(404).json({ error: '分组不存在' });
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '分组名称不能为空' });
  if (name.length > 30) return res.status(400).json({ error: '分组名称最长 30 个字符' });
  db.prepare('UPDATE groups SET name=? WHERE id=?').run(name, g.id);
  res.json({ ok: true });
});

app.delete('/api/groups/:id', requireAuth, (req, res) => {
  const g = db.prepare('SELECT * FROM groups WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!g) return res.status(404).json({ error: '分组不存在' });
  const target = req.body?.moveTo;
  if (target != null && (target === g.id || !Number.isSafeInteger(target) ||
      !db.prepare('SELECT 1 FROM groups WHERE id=? AND user_id=?').get(target, req.user.id))) {
    return res.status(400).json({ error: '请选择其他有效分组' });
  }
  const cards = db.prepare('SELECT id FROM items WHERE group_id=? AND user_id=? ORDER BY sort_order,id').all(g.id, req.user.id);
  if (cards.length && target == null && req.body?.deleteCount !== cards.length) {
    return res.status(409).json({ error: `分组中有 ${cards.length} 张卡片，请刷新后确认如何处理` });
  }
  runInTx(() => {
    if (target != null) {
      const { last } = db.prepare('SELECT COALESCE(MAX(sort_order),-1) AS last FROM items WHERE user_id=? AND group_id=?').get(req.user.id, target);
      const move = db.prepare('UPDATE items SET group_id=?,sort_order=? WHERE id=? AND user_id=?');
      cards.forEach(({ id }, i) => move.run(target, last + i + 1, id, req.user.id));
    } else {
      db.prepare('DELETE FROM items WHERE group_id=? AND user_id=?').run(g.id, req.user.id);
    }
    db.prepare('DELETE FROM groups WHERE id=?').run(g.id);
  });
  res.json({ ok: true });
});

/* ==================== 卡片 ==================== */

const ICON_TYPES = ['lucide', 'url', 'image', 'favicon', 'favicon-bleed'];  // favicon-bleed = 满幅图标（无透明边距），渲染时不加白底框；iconify 为旧数据兼容

// 校验卡片字段，返回错误文本或 null
function validateItemPayload(body) {
  const title = String(body?.title || '').trim();
  const inner_url = navigationUrl(body?.inner_url);
  const outer_url = navigationUrl(body?.outer_url);
  const icon_type = ICON_TYPES.includes(body?.icon_type) ? body.icon_type : 'iconify';
  let icon_value = String(body?.icon_value || '');
  if (!title) return { err: '标题不能为空' };
  if (inner_url === null || outer_url === null) return { err: '请填写有效的 HTTP 或 HTTPS 地址，不要在地址中包含账号密码' };
  if (title.length > 50) return { err: '标题最长 50 个字符' };
  if (!inner_url && !outer_url) return { err: '内网 / 外网地址至少填写一个' };
  if (['image','favicon','favicon-bleed'].includes(icon_type) && !validImage(icon_value)) return { err: '图标图片格式不正确' };
  if (icon_type === 'image' && imageTooLarge(icon_value, 2)) return { err: '图标图片不能超过 2MB' };
  if (icon_type === 'lucide' && icon_value && !/^[a-z0-9-]+$/.test(icon_value)) return { err: '图标名称无效' };
  if (icon_type === 'url' && icon_value) {
    icon_value = navigationUrl(icon_value);
    if (!icon_value) return { err: '请填写有效的图片链接' };
  }
  // favicon 存的是图标 dataURL（可能是几十~几百 KB），不能套用文本图标的 2000 字符上限，否则会被截断成坏图
  const isDataIcon = icon_type === 'favicon' || icon_type === 'favicon-bleed';
  if (isDataIcon && imageTooLarge(icon_value, 1)) return { err: '站点图标不能超过 1MB' };
  if (!isDataIcon && icon_type !== 'image' && icon_value.length > 2000) return { err: '图标链接或名称过长' };
  return {
    payload: {
      title,
      desc: String(body?.desc || '').trim().slice(0, 80),
      icon_type, icon_value,
      inner_url, outer_url,
      open_widget: body?.open_widget ? 1 : 0
    }
  };
}

app.get('/api/items', requireAuth, (req, res) => {
  res.json({ items: db.prepare('SELECT * FROM items WHERE user_id=? ORDER BY sort_order, id').all(req.user.id) });
});

app.post('/api/items', requireAuth, (req, res) => {
  const v = validateItemPayload(req.body);
  if (v.err) return res.status(400).json({ error: v.err });
  const g = db.prepare('SELECT id FROM groups WHERE id=? AND user_id=?').get(Number(req.body?.group_id), req.user.id);
  if (!g) return res.status(400).json({ error: '分组不存在' });
  const order = (db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 AS o FROM items WHERE user_id=?').get(req.user.id)).o;
  const info = db.prepare(`
    INSERT INTO items (user_id, group_id, title, icon_type, icon_value, desc, inner_url, outer_url, open_widget, sort_order)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(req.user.id, g.id, v.payload.title, v.payload.icon_type, v.payload.icon_value,
          v.payload.desc, v.payload.inner_url, v.payload.outer_url, v.payload.open_widget, order);
  res.json({ item: db.prepare('SELECT * FROM items WHERE id=?').get(info.lastInsertRowid) });
});

app.put('/api/items/:id', requireAuth, (req, res) => {
  const it = db.prepare('SELECT * FROM items WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!it) return res.status(404).json({ error: '卡片不存在' });
  const v = validateItemPayload(req.body);
  if (v.err) return res.status(400).json({ error: v.err });
  const g = db.prepare('SELECT id FROM groups WHERE id=? AND user_id=?').get(Number(req.body?.group_id), req.user.id);
  if (!g) return res.status(400).json({ error: '分组不存在' });
  db.prepare(`
    UPDATE items SET group_id=?, title=?, icon_type=?, icon_value=?, desc=?, inner_url=?, outer_url=?, open_widget=?
    WHERE id=?
  `).run(g.id, v.payload.title, v.payload.icon_type, v.payload.icon_value,
          v.payload.desc, v.payload.inner_url, v.payload.outer_url, v.payload.open_widget, it.id);
  res.json({ ok: true });
});

app.delete('/api/items/:id', requireAuth, (req, res) => {
  const it = db.prepare('SELECT id FROM items WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!it) return res.status(404).json({ error: '卡片不存在' });
  db.prepare('DELETE FROM items WHERE id=?').run(it.id);
  res.json({ ok: true });
});

/* ==================== 浮窗便签 ==================== */

const { noteTitleFromContent } = require('./public/note-writer');
const NOTE_CONTENT_MAX = 20000;
const NOTE_COUNT_MAX = 100;
const schedule = require('./public/note-schedule');
function noteResult(row) {
  // 旧版没有标记。只接管系统生成的占位名，保留手动命名和已有日程。
  const auto_title = row.auto_title == null
    ? !row.schedule && /^(?:便签\s*\d+|新便签|未命名)?$/.test(row.title.trim())
    : !!row.auto_title;
  const title = auto_title ? noteTitleFromContent(row.content) : row.title;
  return { ...row, title, auto_title, schedule: row.schedule ? JSON.parse(row.schedule) : null };
}

function noteNaming(body, content, current) {
  const name = String(body.title ?? '').trim();
  const renamed = 'title' in body && name !== current?.title;
  const auto = body.auto_title ?? (renamed ? !name : (current?.auto_title ?? true));
  if (auto) return { title: noteTitleFromContent(content), auto };
  if (current && (!renamed || !name)) return { title: current.title, auto };
  return { title: noteTitleFromContent(name), auto };
}

app.get('/api/notes', requireAuth, (req, res) => {
  if (req.query.versions === '1') {
    const versions = db.prepare('SELECT id, updated_at FROM notes WHERE user_id=?').all(req.user.id);
    return res.json({ userId: req.user.id, versions });
  }
  const notes = db.prepare(
    'SELECT id, title, content, auto_title, schedule, sort_order, updated_at FROM notes WHERE user_id=? ORDER BY sort_order, id'
  ).all(req.user.id);
  res.json({ userId: req.user.id, notes: notes.map(noteResult) });
});

app.post('/api/notes', requireAuth, (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS c FROM notes WHERE user_id=?').get(req.user.id).c;
  if (count >= NOTE_COUNT_MAX) return res.status(400).json({ error: `最多保存 ${NOTE_COUNT_MAX} 条便签` });
  const b = req.body || {};
  if ('auto_title' in b && typeof b.auto_title !== 'boolean') return res.status(400).json({ error: '标题模式无效' });
  const content = String(req.body?.content || '');
  const plan = req.body?.schedule ?? null;
  if (!schedule.valid(plan)) return res.status(400).json({ error: '请检查日程时间和提醒选项' });
  if (content.length > NOTE_CONTENT_MAX) return res.status(400).json({ error: '便签最多 20000 字，请拆分保存' });
  const { title, auto } = noteNaming(b, content);
  const order = db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 AS o FROM notes WHERE user_id=?').get(req.user.id).o;
  const info = db.prepare(
    'INSERT INTO notes (user_id, title, content, auto_title, schedule, sort_order, updated_at) VALUES (?,?,?,?,?,?,?)'
  ).run(req.user.id, title, content, Number(auto), schedule.encode(plan), order, Date.now());
  res.json({ note: noteResult(db.prepare('SELECT * FROM notes WHERE id=?').get(info.lastInsertRowid)) });
});

app.put('/api/notes/:id', requireAuth, (req, res) => {
  const note = db.prepare('SELECT * FROM notes WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!note) return res.status(404).json({ error: '便签不存在' });
  const b = req.body || {};
  if ('auto_title' in b && typeof b.auto_title !== 'boolean') return res.status(400).json({ error: '标题模式无效' });
  const content = 'content' in b ? String(b.content || '') : note.content;
  if (content.length > NOTE_CONTENT_MAX) return res.status(400).json({ error: '便签最多 20000 字，请拆分保存' });
  if ('schedule' in b && !schedule.valid(b.schedule)) return res.status(400).json({ error: '请检查日程时间和提醒选项' });
  const plan = 'schedule' in b ? schedule.encode(b.schedule) : note.schedule;
  const current = noteResult(note);
  const { title, auto } = noteNaming(b, content, current);
  if (content === note.content && title === current.title && auto === current.auto_title && plan === note.schedule) return res.json({ note: current });
  if (b.updated_at != null && b.updated_at !== note.updated_at) {
    return res.status(409).json({ error: '便签已在别处修改', note: noteResult(note) });
  }
  db.prepare('UPDATE notes SET title=?, content=?, auto_title=?, schedule=?, updated_at=? WHERE id=? AND user_id=?')
    .run(title, content, Number(auto), plan, Math.max(Date.now(), note.updated_at + 1), note.id, req.user.id);
  res.json({ note: noteResult(db.prepare('SELECT * FROM notes WHERE id=?').get(note.id)) });
});

app.delete('/api/notes/:id', requireAuth, (req, res) => {
  const note = db.prepare('SELECT id, updated_at FROM notes WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!note) return res.status(404).json({ error: '便签不存在' });
  if (req.body?.updated_at != null && req.body.updated_at !== note.updated_at) {
    return res.status(409).json({ error: '便签已在别处修改，请刷新后再删除' });
  }
  db.prepare('DELETE FROM notes WHERE id=? AND user_id=?').run(note.id, req.user.id);
  res.json({ ok: true });
});

/* ---- 拖拽：把卡片移动到目标分组的目标位置 ---- */
app.post('/api/items/:id/move', requireAuth, (req, res) => {
  const it = db.prepare('SELECT id FROM items WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!it) return res.status(404).json({ error: '卡片不存在' });
  const g = db.prepare('SELECT id FROM groups WHERE id=? AND user_id=?').get(Number(req.body?.group_id), req.user.id);
  if (!g) return res.status(400).json({ error: '目标分组不存在' });
  const idx = Math.max(0, Math.round(Number(req.body?.index) || 0));
  // 目标分组内（排除被移动卡片本身）的现有顺序，插入到指定位置后整组重编号
  const list = db.prepare(
    'SELECT id,sort_order FROM items WHERE user_id=? AND group_id=? AND id<>? ORDER BY sort_order, id'
  ).all(req.user.id, g.id, it.id);
  list.splice(Math.min(idx, list.length), 0, { id: it.id });
  runInTx(() => {
    const upd = db.prepare('UPDATE items SET group_id=?, sort_order=? WHERE id=? AND user_id=?');
    list.forEach((row, i) => {
      if (row.sort_order !== i) upd.run(g.id, i, row.id, req.user.id);
    });
  });
  res.json({ ok: true, order: list.map((row) => row.id) });
});

/* ---- 拖拽：调整分组顺序 ---- */
app.post('/api/groups/reorder', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length) return res.status(400).json({ error: '参数错误' });
  const own = new Set(db.prepare('SELECT id FROM groups WHERE user_id=?').all(req.user.id).map((r) => r.id));
  if (ids.length !== own.size || new Set(ids).size !== own.size || !ids.every((id) => own.has(id))) {
    return res.status(409).json({ error: '分组列表有变化，请刷新后重试' });
  }
  runInTx(() => {
    const upd = db.prepare('UPDATE groups SET sort_order=? WHERE id=? AND user_id=?');
    ids.forEach((id, i) => upd.run(i, id, req.user.id));
  });
  res.json({ ok: true });
});

/* ==================== 面板设置 ==================== */

app.get('/api/settings', requireAuth, (req, res) => res.json({ settings: getSettings(req.user.id) }));

app.put('/api/settings', requireAuth, (req, res) => {
  const s = getSettings(req.user.id);
  const b = req.body || {};
  if ('logoType' in b) s.logoType = b.logoType === 'image' ? 'image' : 'text';
  if ('logo' in b) {
    if (!validImage(b.logo)) return res.status(400).json({ error: 'Logo 图片格式不正确' });
    if (imageTooLarge(b.logo, 2)) return res.status(400).json({ error: 'Logo 图片不能超过 2MB' });
    s.logo = String(b.logo || '');
  }
  if ('wallpaper' in b) {
    if (!validImage(b.wallpaper)) return res.status(400).json({ error: '壁纸图片格式不正确' });
    if (imageTooLarge(b.wallpaper, 6)) return res.status(400).json({ error: '壁纸不能超过 6MB' });
    s.wallpaper = String(b.wallpaper || '');
  }
  if ('blur' in b) s.blur = Math.max(0, Math.min(30, Math.round(Number(b.blur) || 0)));
  if ('glow' in b) s.glow = b.glow ? 1 : 0;
  if ('glass' in b) {
    const g = Math.round(Number(b.glass));
    s.glass = [0, 1, 2, 3].includes(g) ? g : 2;
  }
  if ('theme' in b) s.theme = ['light', 'dark', 'auto'].includes(b.theme) ? b.theme : 'dark';
  if ('cardLayout' in b)
    s.cardLayout = ['horizontal', 'vertical'].includes(b.cardLayout) ? b.cardLayout : 'horizontal';
  if ('siteName' in b) s.siteName = String(b.siteName || '').trim().slice(0, 40);
  if ('searchEngine' in b)
    s.searchEngine = ['bing', 'baidu', 'google', 'duck'].includes(b.searchEngine) ? b.searchEngine : 'bing';
  if ('customCss' in b) s.customCss = String(b.customCss || '').slice(0, 100000);
  if ('customJs' in b) {
    if (b.customJs && (!req.user.is_admin || process.env.ALLOW_CUSTOM_JS !== '1')) {
      return res.status(403).json({ error: '未启用自定义脚本' });
    }
    s.customJs = String(b.customJs || '').slice(0, 100000);
  }
  db.prepare('UPDATE users SET settings=? WHERE id=?').run(JSON.stringify(s), req.user.id);
  // 快捷切换主题、搜索引擎时不重复传输几 MB 的壁纸；保留旧客户端的完整响应。
  const settings = req.query.partial === '1'
    ? Object.fromEntries(Object.entries(s).filter(([key]) => Object.hasOwn(b, key))) : s;
  res.json({ settings });
});

/* ==================== Lucide 图标库（本地打包，离线可用） ==================== */

const LUCIDE_DIR = path.join(__dirname, 'assets', 'lucide');
// 启动时扫描一次图标名列表
const lucideIcons = fs.existsSync(LUCIDE_DIR)
  ? fs.readdirSync(LUCIDE_DIR).filter((f) => f.endsWith('.svg')).map((f) => f.slice(0, -4))
  : [];
// 图标分类标签（来自 lucide-static 官方 tags.json）
const lucideTags = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'assets', 'lucide-tags.json'), 'utf8')); }
  catch { return {}; }
})();
const lucideSet = new Set(lucideIcons);

// 中文关键词 → 英文图标名（搜索优化，与参考站 Komari 同款图标库）
const LUCIDE_ALIASES = {
  '服务器': ['server', 'hard-drive', 'cpu'], '路由器': ['router', 'wifi'], '网盘': ['cloud', 'hard-drive'],
  '电影': ['film', 'clapperboard'], '音乐': ['music', 'headphones'], '视频': ['video', 'play'],
  '下载': ['download', 'arrow-down-to-line'], '上传': ['upload'], '图片': ['image', 'camera'], '相册': ['image', 'images'],
  '工具': ['wrench', 'hammer'], '设置': ['settings', 'sliders-horizontal'], '主页': ['home'],
  '邮箱': ['mail'], '邮件': ['mail'], '聊天': ['message-circle', 'messages-square'], '监控': ['activity', 'gauge'],
  '数据库': ['database'], '代码': ['code', 'file-code'], '终端': ['terminal', 'square-terminal'],
  '安全': ['shield', 'lock'], '锁': ['lock'], '网络': ['network', 'globe'], '游戏': ['gamepad-2'],
  '书': ['book', 'book-open'], '笔记': ['notebook-pen', 'sticky-note'], '购物': ['shopping-cart', 'shopping-bag'],
  '支付': ['credit-card', 'wallet'], '搜索': ['search'], '天气': ['cloud-sun', 'sun'],
  '日历': ['calendar'], '时钟': ['clock'], '文件': ['file-text'], '文件夹': ['folder'],
  '盒子': ['box', 'package'], '电视': ['tv'], '摄像头': ['camera', 'video'],
  '手机': ['smartphone'], '平板': ['tablet'], '域名': ['globe', 'link'], '网址': ['link', 'globe'],
  '统计': ['chart-column', 'chart-line'], '导航': ['compass', 'navigation'], '密钥': ['key'],
  '用户': ['user', 'users'], '钱包': ['wallet'], '照片': ['image', 'camera'],
  '容器': ['container', 'box'], '防火墙': ['shield'], '订阅': ['rss', 'bookmark'],
  '翻译': ['languages', 'globe'], '人工智能': ['bot', 'brain', 'sparkles']
};

// 搜索图标（结果按相关性排序：中文别名 → 名称前缀 → 名称子串 → 标签精确匹配）
app.get('/api/lucide/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (!q) return res.json({ icons: [] });
  const kw = q.replace(/\s+/g, '-'); // "game pad" → "game-pad"，兼容连字符命名
  const starts = [], contains = [];
  const aliasHits = new Set(), tagExact = new Set();

  // 1) 中文别名命中（优先级最高）
  for (const [cn, list] of Object.entries(LUCIDE_ALIASES)) {
    if (cn.includes(q) || q.includes(cn)) list.forEach((n) => n && lucideSet.has(n) && aliasHits.add(n));
  }
  // 2) 图标名：前缀优先，其次子串
  for (const n of lucideIcons) {
    if (n.startsWith(q) || n.startsWith(kw)) starts.push(n);
    else if (n.includes(q) || n.includes(kw)) contains.push(n);
  }
  // 3) 分类标签：仅精确匹配（Lucide 官方标签为同义词表，包含匹配噪音大）
  for (const [name, tags] of Object.entries(lucideTags)) {
    if (Array.isArray(tags) && tags.includes(kw) && lucideSet.has(name)) tagExact.add(name);
  }

  // 名称结果按字母排序，且精确命中置顶
  starts.sort(); contains.sort();
  if (lucideSet.has(q)) {
    const i = starts.indexOf(q);
    if (i > -1) starts.splice(i, 1);
    starts.unshift(q);
  }

  const seen = new Set();
  const icons = [];
  for (const n of [...aliasHits, ...starts, ...contains, ...tagExact]) {
    if (!seen.has(n)) { seen.add(n); icons.push(n); }
    if (icons.length >= 96) break;
  }
  res.json({ icons });
});

// 返回单个图标 SVG（前端用 CSS mask 渲染，颜色跟随主题文字色）
// 不鉴权：登录页也需要显示图标；仅有路径白名单校验，无敏感数据
app.get('/api/lucide/icon/:name', (req, res) => {
  const name = String(req.params.name || '').replace(/\.svg$/, '');
  if (!/^[a-z0-9-]+$/.test(name)) return res.status(400).end();
  const file = path.join(LUCIDE_DIR, `${name}.svg`);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.sendFile(file);
});

const { faviconRoutes, migrateFaviconBleed } = require('./lib/favicons');
app.use(faviconRoutes);

app.use(require('./lib/system'));

/* ==================== 管理员：用户管理 ==================== */

app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, username, is_admin FROM users ORDER BY id').all();
  res.json({ users: rows });
});

app.delete('/api/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
  const u = db.prepare('SELECT id,is_admin FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: '用户不存在' });
  if (u.id === req.user.id) return res.status(400).json({ error: '不能删除自己' });
  // 不允许删除最后一个管理员
  if (u.is_admin) {
    const admins = db.prepare('SELECT COUNT(*) AS c FROM users WHERE is_admin=1').get().c;
    if (admins <= 1) return res.status(400).json({ error: '系统至少需要保留一个管理员' });
  }
  runInTx(() => {
    db.prepare('DELETE FROM items WHERE user_id=?').run(u.id);
    db.prepare('DELETE FROM groups WHERE user_id=?').run(u.id);
    db.prepare('DELETE FROM notes WHERE user_id=?').run(u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
    db.prepare('DELETE FROM users WHERE id=?').run(u.id);
  });
  res.json({ ok: true });
});

app.get('/api/health', (req, res) => {
  db.prepare('SELECT 1 FROM users LIMIT 1').get();
  res.json({ ok: true });
});
app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') return res.status(413).json({ error: '内容过大，请缩小图片后重试' });
  if (err.status === 400) return res.status(400).json({ error: '请求格式不正确' });
  console.error('[server]', err.code || err.name);
  res.status(500).json({ error: '服务暂时不可用，请稍后重试' });
});

/* ==================== 静态资源 ==================== */

app.use(express.static(path.join(__dirname, 'public')));
// 前端 SPA 兜底：非 /api 路径一律返回 index.html
app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

if (require.main === module) {
  const server = app.listen(Number(PORT), process.env.HOST || '0.0.0.0', () => {
    console.log(`nav-panel 已启动，端口: ${server.address().port}`);
    console.log(`数据目录: ${DATA_DIR}`);
    if (process.env.REPAIR_ICONS === '1') migrateFaviconBleed().catch((err) => console.warn('[migrate]', err.code));
  });
  const shutdown = () => server.close(() => { db.close(); process.exit(0); });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = app;
