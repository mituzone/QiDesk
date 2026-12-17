'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nav-panel-test-'));
process.env.DATA_DIR = tmp;
process.env.ALLOW_CUSTOM_JS = '0';
process.env.FAVICON_PROVIDER = '0';
process.env.COOKIE_SECURE = '0';
const socket = process.platform === 'win32' ? `\\\\.\\pipe\\nav-test-${randomUUID()}` : path.join(tmp, 'mock.sock');
process.env.DOCKER_SOCKET = socket;
const app = require('../server');
const { db } = require('../db');
const server = http.createServer(app);
const mock = http.createServer((req, res) => {
  if (req.url === '/containers/json?all=1') {
    return res.end(JSON.stringify([{ Id: '0123456789ab', Names: ['/测试'], State: 'running' }]));
  }
  res.writeHead(req.url.endsWith('/stop') ? 500 : 204).end();
});
let origin, admin;
const login = { username: 'test', password: randomUUID() };
async function request(method, path, body, cookie = admin, status = 200) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(origin + '/api/' + path, { method, headers, body: JSON.stringify(body) });
  const data = await response.json();
  assert.equal(response.status, status, `${method} ${path}: ${response.status} ${data.error || ''}`);
  return { ...data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

before(async () => {
  mock.listen(socket);
  await once(mock, 'listening');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  const first = await request('POST', 'auth/register', login);
  assert.equal(first.user.is_admin, 1);
  admin = first.cookie;
});

after(async () => {
  await Promise.all([mock, server].map(s => new Promise(resolve => { s.close(resolve); s.closeAllConnections(); })));
  db.close();
  // 测试只创建此临时库及空图标目录，不递归删除任何项目文件。
  fs.unlinkSync(path.join(tmp, 'nav-panel.db'));
  fs.rmdirSync(path.join(tmp, 'favicons'));
  fs.rmdirSync(tmp);
});

test('健康检查、首次初始化后关闭注册、正常登录与退出', async () => {
  assert.equal((await request('GET', 'health', undefined, '')).ok, true);
  await request('POST', 'auth/register', { ...login, username: 'different' }, '', 403);
  const account = await request('POST', 'auth/login', login, '');
  assert.equal(account.user.password_hash, undefined);
  assert.equal((await request('GET', 'auth/me', undefined, account.cookie)).username, login.username);
  await request('POST', 'auth/logout', undefined, account.cookie);
  await request('GET', 'auth/me', undefined, account.cookie, 401);
});

test('移动分组保留卡片与顺序，未确认不删除非空分组', async () => {
  const group = async name => (await request('POST', 'groups', { name })).group.id;
  const a = await group('原组'), b = await group('新组');
  await request('PUT', `groups/${a}`, { name: '长'.repeat(31) }, admin, 400);
  await request('POST', 'groups/reorder', { ids: [a, a] }, admin, 409);
  await request('POST', 'groups/reorder', { ids: [b, a] });
  for (const [title, group_id] of [['旧一', a], ['旧二', a], ['已有', b]]) {
    const { item } = await request('POST', 'items', { title, group_id, inner_url: 'nas:3000' });
    assert.equal(item.inner_url, 'http://nas:3000/');
  }
  await request('DELETE', `groups/${a}`, {}, admin, 409);
  await request('DELETE', `groups/${a}`, { moveTo: a }, admin, 400);
  await request('DELETE', `groups/${a}`, { moveTo: b });
  const { items } = await request('GET', 'items');
  assert.deepEqual(items.map(it => it.title), ['已有', '旧一', '旧二']);
  assert.ok(items.every(it => it.group_id === b));
  await request('DELETE', `groups/${b}`, { deleteCount: 3 });
  assert.equal((await request('GET', 'items')).items.length, 0);
});

test('便签自动取首行，手动标题可锁定和恢复，旧编号名与日程名分别处理', async () => {
  const content = '\n  采购清单  \r\n牛奶';
  const { note } = await request('POST', 'notes', { content });
  const url = `notes/${note.id}`;
  const read = async () => (await request('GET', 'notes')).notes.find(n => n.id === note.id);
  const edit = async patch => (await request('PUT', url, patch)).note;
  assert.equal(note.title, '采购清单');
  assert.equal(note.content, content);
  assert.equal(note.auto_title, true);
  await request('PUT', url, { auto_title: 'false' }, admin, 400);
  assert.equal((await edit({ content: '早餐\n鸡蛋' })).title, '早餐');
  assert.equal((await edit({ title: '周末' })).auto_title, false);
  await edit({ content: '周六\n买菜' });
  assert.equal((await read()).title, '周末');
  await edit({ auto_title: true });
  assert.equal((await read()).title, '周六');
  const legacy = db.prepare('UPDATE notes SET auto_title=NULL, title=? WHERE id=?');
  legacy.run('旧标题', note.id);
  assert.equal((await read()).title, '旧标题');
  legacy.run('便签 3', note.id);
  assert.equal((await read()).title, '周六');
  await edit({ schedule: { due: Date.now()+3600000, lead: 15, tone: 'piano', done: false, snooze: null } });
  legacy.run('便签 3', note.id);
  assert.equal((await read()).title, '便签 3');
  await request('DELETE', url, {});
});

test('便签旧版本不能覆盖或删除新版本，超长内容不被静默截断', async () => {
  const { note } = await request('POST', 'notes', { title: '记事' });
  const endpoint = `notes/${note.id}`;
  const { note: changed } = await request('PUT', endpoint, { updated_at: note.updated_at, content: '已保存' });
  assert.ok(changed.updated_at > note.updated_at);
  const conflict = await request('PUT', endpoint, { updated_at: note.updated_at, content: '冲突' }, admin, 409);
  assert.equal(conflict.note.content, '已保存');
  await request('PUT', endpoint, { content: 'a'.repeat(20001) }, admin, 400);
  await request('DELETE', endpoint, { updated_at: note.updated_at }, admin, 409);
  await request('DELETE', endpoint, { updated_at: changed.updated_at });
});

test('组内拖动及跨组移动只返回 ID 顺序，重载后新顺序仍然生效', async () => {
  const a = (await request('POST', 'groups', { name: '一' })).group.id;
  const b = (await request('POST', 'groups', { name: '二' })).group.id;
  const ids = [];
  for (const title of ['A', 'B', 'C']) {
    const { item } = await request('POST', 'items', { title, group_id: a, inner_url: 'nas:3000' });
    ids.push(item.id);
  }
  const [first, second, third] = ids;
  const move = (id, group_id, index) => request('POST', `items/${id}/move`, { group_id, index });
  assert.deepEqual((await move(third, a, 0)).order, [third, first, second]);
  assert.deepEqual((await move(first, b, 0)).order, [first]);
  const { items } = await request('GET', 'items');
  assert.deepEqual(items.filter(it => it.group_id === a).map(it => it.id), [third, second]);
  assert.equal(items.find(it => it.id === first).group_id, b);
});

test('用户数据隔离、改密会话失效，删除时清理便签', async () => {
  const info = { username: 'reader', password: randomUUID() };
  await request('POST', 'admin/users', info);
  const { user, cookie } = await request('POST', 'auth/login', info, '');
  assert.equal(user.is_admin, 0);
  await request('GET', 'docker/containers', undefined, cookie, 403);
  const { note } = await request('POST', 'notes', { title: '测试' }, cookie);
  assert.equal((await request('GET', 'notes')).notes.length, 0);
  await request('POST', `admin/users/${user.id}/password`, { password: randomUUID() });
  await request('GET', 'auth/me', undefined, cookie, 401);
  await request('DELETE', `admin/users/${user.id}`);
  assert.equal(db.prepare('SELECT id FROM notes WHERE id=?').get(note.id), undefined);
});

test('外观增量保存保留图片与其他偏好', async () => {
  const logo = 'data:image/png;base64,iVBORw0KGgo=';
  await request('PUT', 'settings', { logo, theme: 'dark' });
  const result = await request('PUT', 'settings?partial=1', { theme: 'light' });
  assert.deepEqual(result.settings, { theme: 'light' });
  const { settings } = await request('GET', 'settings');
  assert.equal(settings.logo, logo);
  assert.equal(settings.theme, 'light');
  await request('PUT', 'settings', { wallpaper: 'invalid' }, admin, 400);
  assert.ok((await request('GET', 'lucide/search?q=服务器')).icons.includes('server'));
});

test('本地图标抓取与缓存命中，不需要外网服务', async (t) => {
  let hits = 0;
  const site = http.createServer((req, res) => {
    hits++;
    if (req.url === '/icon.svg') return res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"></svg>');
    res.end('<html><head><link rel="icon" href="/icon.svg"></head></html>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const host = `127.0.0.1:${site.address().port}`;
  t.after(() => {
    site.close(); site.closeAllConnections();
    for (const ext of ['svg', 'json']) {
      const iconFile = path.join(tmp, 'favicons', `${host.replace(':', '_')}.${ext}`);
      if (fs.existsSync(iconFile)) fs.unlinkSync(iconFile);
    }
  });
  const data = await request('POST', 'favicon/fetch', { url: host });
  assert.match(data.dataUrl, /^data:image\/svg\+xml;base64,/);
  const cached = await request('POST', 'favicon/fetch', { url: host });
  assert.equal(cached.dataUrl, data.dataUrl);
  assert.equal(hits, 2);
});

test('系统状态显示数据所在磁盘，连续读取复用采样', async (t) => {
  const si = require('systeminformation');
  const cpu = t.mock.method(si, 'currentLoad', async () => ({ currentLoad: 34.56 }));
  t.mock.method(si, 'mem', async () => ({ active: 5, used: 6, total: 9 }));
  t.mock.method(si, 'networkStats', async () => [{ rx_sec: 10, tx_sec: 8 }]);
  const [a,b] = await Promise.all([request('GET', 'status'), request('GET', 'status')]);
  assert.equal(cpu.mock.callCount(), 1);
  assert.equal(a.cpu.load, 34.6);
  assert.equal(a.mem.used, 5);
  assert.equal(b.net.tx, 8);
  assert.ok(a.disk.total > 0);
});

test('模拟 Docker：容器列表、成功和失败反馈，不访问宿主机 Docker', async () => {
  const { containers } = await request('GET', 'docker/containers');
  assert.equal(containers[0].name, '测试');
  await request('POST', 'docker/containers/0123456789ab/stop', undefined, admin, 502);
  assert.equal((await request('POST', 'docker/containers/0123456789ab/start')).ok, true);
});

test('日程持久化、字段校验、旧客户端兼容及冲突保护', async () => {
  const schedule = { due: Date.now()+3600000, lead: 15, tone: 'piano', level: 'important', done: false, snooze: null };
  const { note } = await request('POST','notes',{ title: '会议', schedule });
  const url = `notes/${note.id}`;
  assert.deepEqual(note.schedule, schedule);
  const { note: edited } = await request('PUT',url,{content:'会议资料',updated_at:note.updated_at});
  assert.deepEqual(edited.schedule,schedule);
  const urgent = { ...schedule, level:'urgent' };
  const current = (await request('PUT',url,{schedule:urgent,updated_at:edited.updated_at})).note;
  const conflict = await request('PUT',url,{schedule:null,updated_at:edited.updated_at},admin,409);
  assert.deepEqual(conflict.note.schedule, urgent);
  assert.deepEqual((await request('GET','notes')).notes.find(n=>n.id===note.id).schedule,urgent);
  const versions = (await request('GET','notes?versions=1')).versions;
  assert.deepEqual(versions.find(n=>n.id===note.id), {id:note.id,updated_at:current.updated_at});
  for (const bad of [{due:'today'},{lead:-1},{level:'bad'},{tone:'bad'},{done:'no'},{snooze:1}]) {
    await request('PUT',url,{ schedule:{ ...urgent,...bad } },admin,400);
  }
  const reset = (await request('PUT',url,{schedule:null,updated_at:current.updated_at})).note;
  assert.equal(reset.content,'会议资料');
  assert.equal(reset.schedule,null);
  await request('DELETE',url,{updated_at:reset.updated_at});
});
