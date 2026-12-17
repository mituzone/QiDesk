'use strict';
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const si = require('systeminformation');
const { DATA_DIR } = require('../db');
const { requireAuth, requireAdmin } = require('./auth');
const router = require('express').Router();

/* ==================== 系统状态 ==================== */

async function sampleStatus() {
  const [load, mem, disks, net] = await Promise.allSettled([
    si.currentLoad(),
    si.mem(),
    fs.promises.statfs(DATA_DIR),
    si.networkStats('*')           // '*' 表示所有物理网卡
  ]);
  const out = {};
  if (load.value) out.cpu = { load: Math.round(load.value.currentLoad * 10) / 10 };
  if (mem.value) out.mem = { used: mem.value.active ?? mem.value.used, total: mem.value.total };
  if (disks.value) {
    const { blocks, bfree, bsize } = disks.value;
    out.disk = { used: (blocks - bfree) * bsize, total: blocks * bsize, mount: '数据目录' };
  }
  if (net.value) {
    let rx = 0, tx = 0;
    for (const n of net.value) { rx += Math.max(0, n.rx_sec || 0); tx += Math.max(0, n.tx_sec || 0); }
    out.net = { rx, tx };
  }
  return out;
}

// 同时打开多个页面时复用一次采样，避免重复查询磁盘和网卡。
let sample;
router.get('/api/status', requireAuth, async (req, res, next) => {
  if (!sample) sample = sampleStatus().finally(() => {
    setTimeout(() => { sample = null; }, 2000).unref();
  });
  try { res.json(await sample); } catch (err) { next(err); }
});

/* ==================== Docker 管理（仅管理员） ==================== */

// 仅连接显式挂载的 socket；本地开发不自动接管 Windows Docker Desktop。
function dockerSocketPath() {
  if (process.env.DOCKER_SOCKET) return process.env.DOCKER_SOCKET;
  try { if (fs.existsSync('/var/run/docker.sock')) return '/var/run/docker.sock'; } catch {}
  return null;
}

function isPanel(id) {
  const host = os.hostname();
  return /^[a-f0-9]{12,64}$/.test(host) && id.slice(0, 12) === host.slice(0, 12);
}

// 通过 socket 直连 Docker Engine API（不依赖 dockerode）
function dockerFetch(method, apiPath) {
  return new Promise((resolve, reject) => {
    const sock = dockerSocketPath();
    if (!sock) return reject(new Error('未检测到 Docker socket（挂载 /var/run/docker.sock 后可用）'));
    const req = http.request({ socketPath: sock, path: apiPath, method }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (d) => (data += d));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(data || 'null'); } catch {}
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', (e) => reject(new Error(`Docker 连接失败：${e.message}`)));
    req.setTimeout(method === 'GET' ? 5000 : 20000, () => req.destroy(new Error('Docker 请求超时，请刷新确认容器状态')));
    req.end();
  });
}

router.get('/api/docker/containers', requireAuth, requireAdmin, async (req, res) => {
  if (!dockerSocketPath()) return res.json({ enabled: false, containers: [] });
  try {
    const r = await dockerFetch('GET', '/containers/json?all=1');
    if (r.status !== 200) return res.status(502).json({ error: `Docker API 返回 ${r.status}` });
    if (!Array.isArray(r.body)) return res.status(502).json({ error: 'Docker 返回的容器信息格式异常' });
    const list = r.body.map((c) => ({
      id: String(c.Id).slice(0, 12),
      self: isPanel(c.Id),
      name: String(c.Names?.[0] || '').replace(/^\//, ''),
      image: c.Image || '',
      state: c.State || '',
      status: c.Status || ''
    }));
    res.json({ enabled: true, containers: list });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// 启动 / 停止 / 重启容器
router.post('/api/docker/containers/:id/:action', requireAuth, requireAdmin, async (req, res) => {
  const { id, action } = req.params;
  if (!/^(?:[a-f0-9]{12}|[a-f0-9]{64})$/.test(id)) return res.status(400).json({ error: '容器 ID 无效' });
  if (isPanel(id)) return res.status(409).json({ error: '请通过宿主机管理面板自身' });
  if (!['start', 'stop', 'restart'].includes(action))
    return res.status(400).json({ error: '不支持的操作' });
  try {
    const r = await dockerFetch('POST', `/containers/${encodeURIComponent(id)}/${action}`);
    if (r.status === 304 && action !== 'restart') return res.json({ ok: true, unchanged: true });
    if (r.status < 200 || r.status >= 300) {
      const error = r.status === 404 ? '容器不存在，请刷新列表' : `操作失败：Docker 返回 ${r.status}`;
      return res.status(r.status === 404 ? 404 : 502).json({ error });
    }
    res.json({ ok: true, status: r.status });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

module.exports = router;
