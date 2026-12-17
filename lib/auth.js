'use strict';

const crypto = require('node:crypto');
const scrypt = require('node:util').promisify(crypto.scrypt);
const { db, runInTx } = require('../db');
const SESSION_TTL = 30 * 86400;
const cookieOptions = {
  path: '/', httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1'
};

// 保持旧库 salt:hash 格式。异步计算不阻塞其他用户的卡片和便签请求。
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64);
  return `${salt}:${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !/^[a-f0-9]{128}$/i.test(hash)) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), await scrypt(password, salt, 64));
}

function sessionToken(req) {
  return /(?:^|;\s*)sid=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
}

function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const maxAge = SESSION_TTL * 1000;
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?,?,?)')
    .run(token, userId, Date.now() + maxAge);
  res.cookie('sid', token, { ...cookieOptions, maxAge });
}

// 绝大部分请求不需要壁纸等大字段，也不应携带密码哈希。
const sessionUser = db.prepare(`
  SELECT u.id, u.username, u.is_admin FROM sessions s JOIN users u ON u.id=s.user_id
  WHERE s.token=? AND s.expires_at>?`);
function requireAuth(req, res, next) {
  const token = sessionToken(req);
  const user = token && sessionUser.get(token, Date.now());
  if (!user) return res.status(401).json({ error: '未登录或会话已过期' });
  req.user = user;
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user.is_admin) return res.status(403).json({ error: '需要管理员权限' });
  next();
}

function getSettings(id) {
  return JSON.parse(db.prepare('SELECT settings FROM users WHERE id=?').get(id).settings || '{}');
}
function publicUser(id) {
  const u = db.prepare('SELECT id, username, is_admin FROM users WHERE id=?').get(id);
  return { ...u, settings: getSettings(id), allowCustomJs: !!u.is_admin && process.env.ALLOW_CUSTOM_JS === '1' };
}

// 限制同时执行的内存密集型任务；Express 4 不自动转发异步异常。
let pending = 0;
function passwordTask(fn) {
  return async (req, res, next) => {
    if (pending >= 4) return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    pending++;
    try { await fn(req, res); } catch (err) { next(err); } finally { pending--; }
  };
}

function registerAuth(app, defaults) {
  const hasUsers = () => !!db.prepare('SELECT 1 FROM users LIMIT 1').get();
  app.get('/api/auth/has-users', (req, res) => res.json({ hasUsers: hasUsers() }));

  const createUser = (bootstrap) => passwordTask(async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = req.body?.password;
    const closed = () => res.status(403).json({ error: '已完成初始化，请登录或联系管理员创建账号' });
    if (bootstrap && hasUsers()) return closed();
    if (!username || username.length > 32) return res.status(400).json({ error: '用户名需为 1–32 个字符' });
    if (typeof password !== 'string' || password.length < 6 || password.length > 256)
      return res.status(400).json({ error: '密码需为 6–256 个字符' });
    const hash = await hashPassword(password);
    // 两个初始化请求可能同时在等待 scrypt，拿到写锁后必须再次判断。
    const id = runInTx(() => {
      if (bootstrap && hasUsers()) return null;
      const info = db.prepare('INSERT INTO users (username,password_hash,is_admin,settings) VALUES (?,?,?,?) ON CONFLICT(username) DO NOTHING')
        .run(username, hash, Number(bootstrap), JSON.stringify(defaults));
      if (!info.changes) return false;
      if (bootstrap) createSession(res, info.lastInsertRowid);
      return info.lastInsertRowid;
    });
    if (id === null) return closed();
    if (!id) return res.status(409).json({ error: '用户名已存在' });
    res.json(bootstrap ? { ok: true, user: publicUser(id) } : { ok: true });
  });
  app.post('/api/auth/register', createUser(true));
  app.post('/api/admin/users', requireAuth, requireAdmin, createUser(false));

  app.post('/api/auth/login', passwordTask(async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = req.body?.password;
    const user = db.prepare('SELECT id,password_hash FROM users WHERE username=?').get(username);
    if (!user || typeof password !== 'string' || !await verifyPassword(password, user.password_hash) ||
        !db.prepare('SELECT 1 FROM users WHERE id=? AND password_hash=?').get(user.id, user.password_hash)) {
      return res.status(401).json({ error: '用户名或密码错误' });
    }
    createSession(res, user.id);
    res.json({ ok: true, user: publicUser(user.id) });
  }));
  app.post('/api/auth/logout', (req, res) => {
    const token = sessionToken(req);
    if (token) db.prepare('DELETE FROM sessions WHERE token=?').run(token);
    res.clearCookie('sid', cookieOptions);
    res.json({ ok: true });
  });
  app.get('/api/auth/me', requireAuth, (req, res) => res.json(publicUser(req.user.id)));

  app.post('/api/admin/users/:id/password', requireAuth, requireAdmin, passwordTask(async (req, res) => {
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length < 6 || password.length > 256)
      return res.status(400).json({ error: '密码需为 6–256 个字符' });
    const hash = await hashPassword(password);
    const updated = runInTx(() => {
      if (!db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, req.params.id).changes) return false;
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.params.id);
      return true;
    });
    if (!updated) return res.status(404).json({ error: '用户不存在' });
    res.json({ ok: true });
  }));
}

module.exports = { registerAuth, requireAuth, requireAdmin, getSettings };
