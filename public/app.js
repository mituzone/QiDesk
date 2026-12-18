/**
 * app.js — nav-panel 前端单页应用（原生 JS，无任何外部依赖）
 */
'use strict';

/* ==================== 基础工具 ==================== */

const $ = (s) => document.querySelector(s);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function api(method, url, body, options = {}) {
  const opts = { method, headers: {}, credentials: 'same-origin', ...options };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(url, opts); }
  catch { throw new Error('无法连接面板，请检查网络后重试'); }
  let data = null;
  try { data = await res.json(); } catch { /* 忽略非 JSON 响应 */ }
  if (!res.ok || !data) {
    const error = new Error(data?.error || `请求失败 (${res.status})`);
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.className = ''), 2600);
}

function debounce(fn, ms) {
  let h;
  return (...a) => { clearTimeout(h); h = setTimeout(() => fn(...a), ms); };
}

function fmtBytes(n) {
  if (!n && n !== 0) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

/* ==================== 全局状态 ==================== */

const state = {
  user: null,
  groups: [],
  items: [],
  notes: [],
  settings: {},
  netMode: 'inner',
  currentGroupId: null, // null = 全部
  search: ''
};

/* ==================== 模态框基础设施 ==================== */

let activeTimers = [];

function addTimer(id) { activeTimers.push(id); }

function openModal(title, bodyHtml, opts = {}) {
  closeModal();
  const root = $('#modal-root');
  root._previousFocus = document.activeElement;
  root.innerHTML = `
    <div class="modal-overlay">
      <div class="modal ${opts.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head"><span>${esc(title)}</span><button class="modal-close" title="关闭">${lucideIco('x', 'sm')}</button></div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    </div>`;
  const overlay = root.firstElementChild;
  overlay.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target === overlay) closeModal(); });
  overlay.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.querySelector('.modal-close').focus({ preventScroll: true });
  return overlay.querySelector('.modal-body');
}

function closeModal() {
  activeTimers.forEach(clearInterval);
  activeTimers = [];
  const root = $('#modal-root');
  root.replaceChildren();
  root._previousFocus?.focus({ preventScroll: true });
  root._previousFocus = null;
}

/* ---------- 主题一致的二级弹窗（替代系统 prompt / confirm） ---------- */
function openLayer(title, bodyHtml, { small = true } = {}) {
  const root = $('#modal-root');
  const previousFocus = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay stacked';
  wrap.innerHTML = `
    <div class="modal ${small ? 'small' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><span>${esc(title)}</span><button class="modal-close" title="关闭">${lucideIco('x', 'sm')}</button></div>
      <div class="modal-body">${bodyHtml}</div>
    </div>`;
  root.appendChild(wrap);
  const close = () => { wrap.remove(); previousFocus?.focus({ preventScroll: true }); };
  const cancel = () => wrap.querySelector('#layer-cancel').click();
  wrap.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target === wrap) cancel(); });
  wrap.querySelector('.modal-close').addEventListener('click', cancel);
  wrap.querySelector('#layer-cancel').focus({ preventScroll: true });
  return { wrap, body: wrap.querySelector('.modal-body'), close };
}

// 主题一致的输入框弹窗；返回 Promise<string|null>
function uiPrompt({ title = '输入', label = '', value = '', placeholder = '', okText = '确定', inputType = 'text', maxlength = 30, minLength = 1 } = {}) {
  return new Promise((resolve) => {
    const { body, close } = openLayer(title, `
      <label>${esc(label)}<input id="layer-input" type="${esc(inputType)}" maxlength="${maxlength}"
        value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off"></label>
      <div class="error" id="layer-error"></div>
      <div class="modal-actions">
        <button class="btn" id="layer-cancel">取消</button>
        <button class="btn primary" id="layer-ok">${esc(okText)}</button>
      </div>`);
    const input = body.querySelector('#layer-input');
    const error = body.querySelector('#layer-error');
    const done = (v) => { close(); resolve(v); };
    body.querySelector('#layer-cancel').onclick = () => done(null);
    body.querySelector('#layer-ok').onclick = () => {
      const v = inputType === 'password' ? input.value : input.value.trim();
      if (!v) { error.textContent = '请输入内容'; input.focus(); return; }
      if (v.length < minLength) { error.textContent = `至少 ${minLength} 个字符`; input.focus(); return; }
      done(v);
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) body.querySelector('#layer-ok').click(); });
    setTimeout(() => { if (document.contains(input)) { input.focus(); input.select(); } }, 30);
  });
}

// 主题一致的确认弹窗；返回 Promise<boolean>
function uiConfirm({ title = '确认操作', message = '', okText = '确定', danger = false } = {}) {
  return new Promise((resolve) => {
    const { body, close } = openLayer(title, `
      <div class="confirm-text" id="layer-msg"></div>
      <div class="modal-actions">
        <button class="btn" id="layer-cancel">取消</button>
        <button class="btn ${danger ? 'danger-solid' : 'primary'}" id="layer-ok">${esc(okText)}</button>
      </div>`);
    body.querySelector('#layer-msg').textContent = message;
    const done = (v) => { close(); resolve(v); };
    body.querySelector('#layer-cancel').onclick = () => done(false);
    body.querySelector('#layer-ok').onclick = () => done(true);
  });
}

/* ---------- 自绘下拉菜单 ----------
 * 原生 <select> 的弹出列表由系统绘制，CSS 无法保证深色/主题一致；
 * 这里保留原生 select 作为值与表单语义的载体（隐藏），用按钮 + 菜单重建界面。
 */
function closeAllCustomSelects() {
  document.querySelectorAll('.cselect.open').forEach((wrap) => {
    wrap.classList.remove('open');
    wrap.querySelector('.cselect-menu')?.classList.add('hidden');
    wrap.querySelector('.cselect-btn')?.setAttribute('aria-expanded', 'false');
  });
}

function syncCustomSelect(select) {
  const wrap = select && select.closest('.cselect');
  if (!wrap) return;
  const label = wrap.querySelector('.cselect-label');
  const menu = wrap.querySelector('.cselect-menu');
  if (!select.options.length) {
    label.textContent = '请选择分组';
    menu.innerHTML = '<div class="cselect-empty">暂无分组</div>';
    return;
  }
  const current = select.options[select.selectedIndex] || select.options[0];
  label.textContent = current.textContent;
  menu.innerHTML = [...select.options].map((opt, i) => {
    const selected = i === select.selectedIndex;
    return `<button type="button" class="cselect-option${selected ? ' selected' : ''}" role="option"
      aria-selected="${selected}" data-index="${i}">
      <span class="cselect-opt-label">${esc(opt.textContent)}</span>${selected ? '<span class="cselect-tick">✓</span>' : ''}
    </button>`;
  }).join('');
  menu.querySelectorAll('.cselect-option').forEach((item) => {
    item.onclick = () => {
      select.selectedIndex = Number(item.dataset.index);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      syncCustomSelect(select);
      closeAllCustomSelects();
      wrap.querySelector('.cselect-btn')?.focus();
    };
  });
}

function enhanceSelect(select) {
  if (!select || select.dataset.cselect === '1') return;
  select.dataset.cselect = '1';
  const wrap = document.createElement('div');
  wrap.className = 'cselect';
  wrap.innerHTML = `
    <button type="button" class="cselect-btn" aria-haspopup="listbox" aria-expanded="false">
      <span class="cselect-label"></span>
    </button>
    <div class="cselect-menu hidden" role="listbox"></div>`;
  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);
  select.classList.add('cselect-native');

  const btn = wrap.querySelector('.cselect-btn');
  const menu = wrap.querySelector('.cselect-menu');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = wrap.classList.contains('open');
    closeAllCustomSelects();
    if (wasOpen) return;
    wrap.classList.add('open');
    menu.classList.remove('hidden');
    btn.setAttribute('aria-expanded', 'true');
    const opts = [...menu.querySelectorAll('.cselect-option')];
    (opts.find((o) => o.classList.contains('selected')) || opts[0])?.focus();
  });
  btn.addEventListener('keydown', (e) => {
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      closeAllCustomSelects();
      wrap.classList.add('open');
      menu.classList.remove('hidden');
      btn.setAttribute('aria-expanded', 'true');
      const opts = [...menu.querySelectorAll('.cselect-option')];
      (opts.find((o) => o.classList.contains('selected')) || opts[0])?.focus();
    }
  });
  menu.addEventListener('keydown', (e) => {
    const opts = [...menu.querySelectorAll('.cselect-option')];
    const idx = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); opts[Math.min(idx + 1, opts.length - 1)]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); opts[Math.max(idx - 1, 0)]?.focus(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAllCustomSelects(); btn.focus(); }
    else if (e.key === 'Tab') closeAllCustomSelects();
  });
  new MutationObserver(() => syncCustomSelect(select)).observe(select, { childList: true });
  syncCustomSelect(select);
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.cselect')) closeAllCustomSelects();
});

document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const top = $('#modal-root').lastElementChild;
  if (e.key === 'Tab' && top) {
    const focusable = [...top.querySelectorAll('button,input,textarea,select,iframe,[tabindex]')]
      .filter((el) => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const first = focusable[0], last = focusable.at(-1);
    if (!top.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }
  }
  if (e.key !== 'Escape') return;
  const open = document.querySelector('.cselect.open');
  if (open) {
    e.stopPropagation();
    closeAllCustomSelects();
    open.querySelector('.cselect-btn')?.focus();
    return;
  }
  if (!top) {
    if (!$('#engine-menu').classList.contains('hidden')) {
      setEngineMenu(false);
      $('#engine-btn').focus();
    }
    return;
  }
  const btn = top.querySelector('.modal-close');
  if (btn) btn.click();
  else closeModal();
});

/* ==================== 启动流程 ==================== */

boot();

async function boot() {
  try {
    state.user = await api('GET', '/api/auth/me');
    await loadAll();
    showMain();
  } catch (ex) {
    await showLogin();
    if (ex.status !== 401) $('#login-error').textContent = ex.message;
  }
}

async function showLogin() {
  $('#main-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  let hasUsers = true;
  try { ({ hasUsers } = await api('GET', '/api/auth/has-users')); }
  catch (ex) { $('#login-error').textContent = ex.message; }
  $('#login-title').textContent = hasUsers ? '账号登录' : '初始化管理员账号';
  $('#login-submit').textContent = hasUsers ? '登录' : '创建并进入';
  $('#login-form').dataset.mode = hasUsers ? 'login' : 'register';
  $('#login-password').autocomplete = hasUsers ? 'current-password' : 'new-password';
  $('#login-password').placeholder = hasUsers ? '输入密码' : '设置密码（至少 6 位）';
  $('#login-submit').disabled = false;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = $('#login-error');
  errEl.textContent = '';
  const username = $('#login-username').value.trim();
  const password = $('#login-password').value;
  const mode = e.target.dataset.mode;
  if (!mode || $('#login-submit').disabled) return;
  $('#login-submit').disabled = true;
  try {
    const r = await api('POST', mode === 'register' ? '/api/auth/register' : '/api/auth/login', { username, password });
    state.user = r.user;
    $('#login-password').value = '';
    await loadAll();
    showMain();
  } catch (ex) {
    if (mode === 'register' && ex.status === 403) await showLogin();
    errEl.textContent = ex.message;
  } finally { $('#login-submit').disabled = false; }
});

async function loadAll() {
  const [g, i, n] = await Promise.all([
    api('GET', '/api/groups'),
    api('GET', '/api/items'),
    api('GET', '/api/notes')
  ]);
  state.groups = g.groups;
  state.items = i.items;
  state.notes = n.notes || [];
  state.settings = state.user.settings || {};
  try {
    const mode = localStorage.getItem(`netMode:${state.user.id}`) ?? localStorage.getItem('netMode');
    state.netMode = mode === 'outer' ? 'outer' : 'inner';
  } catch { /* 浏览器禁止本地存储时不影响登录 */ }
}

function showMain() {
  $('#login-view').classList.add('hidden');
  $('#main-view').classList.remove('hidden');
  $('#btn-admin').classList.toggle('hidden', !state.user.is_admin);
  $('#avatar').textContent = Array.from(state.user.username)[0]?.toUpperCase();
  $('#user-name').textContent = state.user.username;
  $('#user-role').textContent = state.user.is_admin ? '管理员' : '用户';
  updateClock();
  renderAll();
  notesDesk.init();
}

// 与本地分钟边界对齐，后台标签恢复时立即校时。
let clockTimer;
function updateClock() {
  clearTimeout(clockTimer);
  if (document.hidden || $('#main-view').classList.contains('hidden')) return;
  const now = new Date();
  $('#local-time').textContent = now.toTimeString().slice(0, 5);
  const date = now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
  $('#local-date').textContent = `${date}  ${now.toLocaleDateString('zh-CN', { weekday: 'long' })}`;
  clockTimer = setTimeout(updateClock, 60000 - now.getTime() % 60000);
}
document.addEventListener('visibilitychange', updateClock);

// 窄屏沿用同一套侧栏节点，使用原生 dialog 管理焦点、遮罩与 Esc。
const drawer = $('#drawer');
const narrow = matchMedia('(max-width: 960px)');
function placeSidebar() {
  if (drawer.open) drawer.close();
  (narrow.matches ? drawer : $('#main-view')).prepend($('#sidebar'));
}
placeSidebar();
narrow.addEventListener('change', placeSidebar);
$('#open-nav').onclick = () => drawer.showModal();
drawer.addEventListener('click', (e) => {
  if (e.target.closest('.context-menu')) return;
  if (e.target === drawer || e.target.closest('button')) drawer.close();
}, true);

function renderAll() {
  renderNetToggle();
  renderGroups();
  renderCards();
  applySettings();
}

/* ==================== 顶栏：搜索 / 内外网切换 / 退出 ==================== */

function clearFilter() {
  state.search = $('#search-input').value = '';
  renderCards();
  $('#search-input').focus();
}
$('#clear-search').onclick = clearFilter;
$('#search-input').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderCards();
});
$('#search-input').addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    if (state.search) clearFilter(); else e.target.blur();
  }
  if (e.key === 'Enter' && state.search.trim()) $('.cards-grid:not([hidden]) .card-link')?.click();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || drawer.open || e.ctrlKey || e.altKey || e.metaKey || e.isComposing || $('#modal-root').childElementCount ||
      $('#main-view').classList.contains('hidden') || e.target.closest('input,textarea,select,[contenteditable]')) return;
  e.preventDefault();
  $('#search-input').select();
});

function renderNetToggle() {
  $('#net-toggle').querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.netMode);
    b.setAttribute('aria-pressed', String(b.dataset.mode === state.netMode));
  });
}

$('#net-toggle').addEventListener('click', (e) => {
  const mode = e.target.closest('button')?.dataset.mode;
  if (!mode || mode === state.netMode) return;
  state.netMode = mode;
  try { localStorage.setItem(`netMode:${state.user.id}`, mode); } catch { /* 仅当前页面生效 */ }
  renderNetToggle();
  renderCards();
  toast(mode === 'inner' ? '已切换到内网模式' : '已切换到外网模式');
});

$('#btn-logout').addEventListener('click', async () => {
  if (!await notesDesk.saveAll()) return;
  try {
    await api('POST', '/api/auth/logout');
    location.reload();
  } catch (ex) { toast('未能退出：' + ex.message, true); }
});

/* ==================== 分组 ==================== */

async function reloadGroups() {
  const { groups } = await api('GET', '/api/groups');
  state.groups = groups;
}

async function refreshGroups() {
  await reloadGroups();
  renderGroups();
  renderCards();
  if ($('#group-list')) renderGroupList();
}

async function reorderGroups(ids) {
  await api('POST', '/api/groups/reorder', { ids });
  await refreshGroups();
  toast('分组顺序已更新');
}

const groupIcons = [
  [/内网|服务器|NAS|本地/i, 'server'], [/外网|网站|网页/, 'globe'],
  [/项目|开发|代码/, 'folder-kanban'], [/支付|金融|财务/, 'wallet'],
  [/云|cloud/i, 'cloud'], [/聊天|社交|通讯/, 'message-circle'],
  [/智能|\bAI\b/i, 'brain-circuit'], [/影音|视频|电影/, 'film'], [/工具/, 'wrench']
];
function groupIcon(name) {
  return groupIcons.find(([pattern]) => pattern.test(name))?.[1] || 'folder';
}

function updateGroupCounts() {
  const counts = new Map();
  for (const { group_id } of state.items) counts.set(group_id, (counts.get(group_id) || 0) + 1);
  for (const pill of document.querySelectorAll('.group-pill .side-count')) {
    const id = pill.parentElement.dataset.id;
    pill.textContent = id == null ? state.items.length : (counts.get(Number(id)) || 0);
  }
}

const foldedGroups = new Set();
function renderGroups() {
  const bar = $('#group-bar');
  bar.innerHTML = '';
  const mk = (label, id) => {
    const b = document.createElement('button');
    b.className = 'group-pill' + (state.currentGroupId === id ? ' active' : '');
    b.setAttribute('aria-pressed', String(state.currentGroupId === id));
    b.title = label;
    b.innerHTML = `${lucideIco(id == null ? 'layout-grid' : groupIcon(label), 'sm')}
      <span class="group-label">${esc(label)}</span><span class="side-count"></span>`;
    b.onclick = () => {
      state.currentGroupId = id;
      foldedGroups.delete(id);
      renderGroups(); renderCards();
      const selected = $('#group-bar .active');
      if (!narrow.matches) {
        selected?.focus({ preventScroll: true });
        selected?.scrollIntoView({ block: 'nearest' });
      }
      window.scrollTo(0, 0);
    };
    if (id != null) { // 「全部」与「分组管理」不可拖
      b.draggable = true;
      b.dataset.id = id;
      b.addEventListener('dragstart', (e) => {
        drag = { type: 'group', id };
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', String(id)); } catch { /* IE 兼容 */ }
        b.classList.add('dragging');
      });
      b.addEventListener('dragend', () => { drag = null; b.classList.remove('dragging'); clearDropHint(); });
      b.addEventListener('dragover', (e) => {
        if (!drag) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        clearDropHint();
        if (drag.type === 'group') {
          if (drag.id === id) return;
          const r = b.getBoundingClientRect();
          b.classList.add(e.clientY < r.top + r.height / 2 ? 'pill-drop-before' : 'pill-drop-after');
        } else if (drag.type === 'card') {
          b.classList.add('pill-drop-to'); // 卡片拖到标签上 = 移入该分组
          const sec = document.querySelector(`.group-section[data-group-id="${id}"]`);
          const grid = sec ? sec.querySelector('.cards-grid') : null;
          if (grid) moveDragPlaceholder(grid, null);
        }
      });
      b.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!drag) return;
        const kind = drag.type;
        const dragging = drag.id;
        const before = b.classList.contains('pill-drop-before');
        clearDropHint();
        if (kind === 'group') {
          const ids = state.groups.map((g) => g.id).filter((x) => x !== dragging);
          let idx = ids.indexOf(id);
          if (idx < 0) return;
          if (!before) idx += 1;
          ids.splice(idx, 0, dragging);
          try { await reorderGroups(ids); } catch (ex) { toast(ex.message, true); }
        } else if (kind === 'card') {
          try { await moveToGroup(dragging, id); } catch (ex) { toast(ex.message, true); }
        }
        drag = null;
      });
    }
    bar.appendChild(b);
  };
  mk('全部导航', null);
  const heading = document.createElement('div');
  heading.className = 'side-heading';
  heading.textContent = '导航分组';
  bar.appendChild(heading);
  state.groups.forEach((g) => mk(g.name, g.id));
  const manage = document.createElement('button');
  manage.className = 'group-pill manage';
  manage.innerHTML = lucideIco('sliders-horizontal', 'sm') + '分组管理';
  manage.onclick = openGroupModal;
  bar.appendChild(manage);
  updateGroupCounts();
}

function confirmGroupRemoval(group, count) {
  const remaining = state.groups.filter((g) => g.id !== group.id);
  return new Promise((resolve) => {
    const { body, close } = openLayer('删除分组', `
      <p class="confirm-text">「${esc(group.name)}」中有 ${count} 张卡片。请选择如何处理这些卡片。</p>
      <label>分组删除后
        <select id="group-destination">
          ${remaining.map((g) => `<option value="${g.id}">移至「${esc(g.name)}」</option>`).join('')}
          <option value="delete">同时永久删除 ${count} 张卡片</option>
        </select>
      </label>
      <div class="modal-actions">
        <button class="btn" id="layer-cancel">取消</button>
        <button class="btn" id="layer-ok"></button>
      </div>`);
    const select = body.querySelector('select');
    const ok = body.querySelector('#layer-ok');
    select.onchange = () => {
      const remove = select.value === 'delete';
      ok.className = 'btn ' + (remove ? 'danger-solid' : 'primary');
      ok.textContent = remove ? '删除分组和卡片' : '移动并删除分组';
    };
    select.onchange();
    body.querySelector('#layer-cancel').onclick = () => { close(); resolve(null); };
    ok.onclick = () => {
      close();
      resolve(select.value === 'delete' ? { deleteCount: count } : { moveTo: Number(select.value) });
    };
  });
}

async function newGroup() {
  const name = await uiPrompt({ title: '新建分组', label: '分组名称', placeholder: '如：NAS 管理 / 影音', okText: '创建' });
  if (!name) return;
  const { group } = await api('POST', '/api/groups', { name });
  await refreshGroups();
  toast(`已创建分组「${name}」`);
  return group;
}

async function renameGroup(group) {
  const name = await uiPrompt({ title: '重命名分组', label: '分组名称', value: group.name, okText: '保存' });
  if (!name || name === group.name) return;
  await api('PUT', `/api/groups/${group.id}`, { name });
  await refreshGroups();
}

async function deleteGroup(group) {
  const count = state.items.filter(it => it.group_id === group.id).length;
  const choice = count ? await confirmGroupRemoval(group, count) : await uiConfirm({
    title: '删除分组', message: `确认删除空分组「${group.name}」？`, okText: '删除', danger: true
  });
  if (!choice) return;
  await api('DELETE', `/api/groups/${group.id}`, count ? choice : {});
  if (state.currentGroupId === group.id) state.currentGroupId = choice.moveTo ?? null;
  foldedGroups.delete(group.id);
  await reloadItems();
  await refreshGroups();
  toast(choice.moveTo ? `已移动 ${count} 张卡片并删除分组` : '已删除分组');
}

function renderGroupList() {
  const list = $('#group-list');
  const { groups } = state;
  if (!groups.length) { list.innerHTML = '<div class="hint">暂无分组，请在下方添加</div>'; return; }
  list.innerHTML = groups.map((g) => `
    <div class="group-row" data-id="${g.id}">
      <span>${esc(g.name)}</span>
      <span>
        <button data-a="rename">改名</button>
        <button data-a="del" class="del">删除</button>
      </span>
    </div>`).join('');
  list.querySelectorAll('.group-row').forEach((row, i) => {
    const group = groups[i];
    const onError = ex => toast(ex.message, true);
    row.querySelector('[data-a=rename]').onclick = () => renameGroup(group).catch(onError);
    row.querySelector('[data-a=del]').onclick = () => deleteGroup(group).catch(onError);
  });
}

function openGroupModal() {
  openModal('分组管理', `
    <div id="group-list"></div>
    <h3>添加分组</h3>
    <div class="row">
      <input id="g-new" placeholder="分组名称，如：NAS 管理 / 影音" maxlength="30">
      <button class="btn primary" id="g-add">添加</button>
    </div>`);

  const list = $('#group-list');

  $('#g-add').onclick = async () => {
    const name = $('#g-new').value.trim();
    if (!name) return toast('请输入分组名称', true);
    const add = $('#g-add');
    add.disabled = true;
    try {
      await api('POST', '/api/groups', { name });
      if (list.isConnected) $('#g-new').value = '';
      await refreshGroups();
    } catch (ex) { toast(ex.message, true); } finally { add.disabled = false; }
  };
  $('#g-new').onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) $('#g-add').click(); };
  reloadGroups().then(() => { if (list.isConnected) renderGroupList(); }).catch(ex => toast(ex.message, true));
}

/* ==================== 卡片渲染与打开 ==================== */

/* ---------- 拖拽状态（卡片移动 / 分组排序共用） ---------- */
let drag = null; // { type: 'card' | 'group', id }

// 清除所有插入位置提示
function clearDropHint() {
  document.querySelectorAll('.drop-before, .drop-after, .drop-to, .pill-drop-before, .pill-drop-after')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after', 'drop-to', 'pill-drop-before', 'pill-drop-after'));
}

/* ---------- 卡片拖拽：拖影 + 占位符 + 邻位 FLIP 位移动画 ---------- */
let dragPlaceholder = null;
let dragSourceEl = null;
const cardReflowAnims = new Map(); // card -> Animation

// 开始拖卡片：自定义拖影，原卡片隐藏，用占位符占住原位置
function beginCardDrag(el, e) {
  drag = { type: 'card', id: Number(el.dataset.id) };
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', String(drag.id)); } catch { /* 兼容 */ }

  const rect = el.getBoundingClientRect();
  // 自定义拖影：缩小一点、轻微倾斜、带投影，和占位符形成“拿起—空位”的反馈
  try {
    const ghost = el.cloneNode(true);
    ghost.classList.add('card-ghost');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, rect.width / 2, rect.height / 2);
    setTimeout(() => ghost.remove(), 0);
  } catch { /* 某些环境不支持 setDragImage，忽略 */ }

  const ph = document.createElement('div');
  ph.className = 'card-placeholder';
  ph.style.height = `${Math.max(40, Math.round(rect.height))}px`;
  dragPlaceholder = ph;
  dragSourceEl = el;
  el.parentNode.insertBefore(ph, el);
  el.classList.add('dragging');
  // 在 dragstart 内同步隐藏拖拽源会让部分浏览器取消拖动。
  requestAnimationFrame(() => { if (dragSourceEl === el) el.style.display = 'none'; });
  document.body.classList.add('drag-card-active');
}

function cleanupCardDrag() {
  if (dragSourceEl) {
    dragSourceEl.style.display = '';
    dragSourceEl.classList.remove('dragging');
    dragSourceEl = null;
  }
  if (dragPlaceholder) {
    dragPlaceholder.remove();
    dragPlaceholder = null;
  }
  document.body.classList.remove('drag-card-active');
  clearDropHint();
  drag = null;
  cardReflowAnims.forEach((a) => { try { a.cancel(); } catch { /* 已结束 */ } });
  cardReflowAnims.clear();
}

// 占位符当前在网格中的插入下标（只数卡片，不数被隐藏的原卡片）
function placeholderIndex(grid) {
  let idx = 0;
  for (const child of grid.children) {
    if (child === dragPlaceholder) break;
    if (child.classList.contains('card') && child !== dragSourceEl) idx++;
  }
  return idx;
}

// 把占位符移动到目标卡片前/后（或网格末尾），并用 FLIP 让其余卡片平滑位移
function moveDragPlaceholder(grid, target, after) {
  const ph = dragPlaceholder;
  if (!ph || !grid) return;
  const siblings = [...grid.children].filter((n) => n !== dragSourceEl);
  const phIdx = siblings.indexOf(ph);
  const targetIdx = target ? siblings.indexOf(target) : -1;
  if (target && targetIdx < 0) return;
  const desired = target ? (after ? targetIdx + 1 : targetIdx) : siblings.length - 1;
  if (ph.parentElement === grid && phIdx === desired) return;

  // 先取消上一轮位移动画，避免 transform 影响位置测量
  cardReflowAnims.forEach((a) => { try { a.cancel(); } catch { /* 已结束 */ } });
  cardReflowAnims.clear();
  const cards = [...document.querySelectorAll('#cards-area .card')].filter((c) => c !== dragSourceEl);
  const before = new Map(cards.map((c) => [c, c.getBoundingClientRect()]));

  if (target) grid.insertBefore(ph, after ? target.nextSibling : target);
  else grid.appendChild(ph);

  for (const card of cards) {
    const prev = before.get(card);
    const now = card.getBoundingClientRect();
    const dx = prev.left - now.left;
    const dy = prev.top - now.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    const anim = card.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: 180, easing: 'cubic-bezier(.2, .8, .2, 1)' }
    );
    cardReflowAnims.set(card, anim);
    anim.finished.then(() => {
      if (cardReflowAnims.get(card) === anim) cardReflowAnims.delete(card);
    }).catch(() => { /* 被下一轮取消 */ });
  }
}

async function reloadItems() {
  const { items } = await api('GET', '/api/items');
  state.items = items;
  updateGroupCounts();
}

async function moveToGroup(id, groupId) {
  const group = state.groups.find(g => g.id === groupId);
  if (!group) return toast('目标分组不存在', true);
  const count = state.items.filter(it => it.group_id === groupId && it.id !== id).length;
  await moveItem(id, groupId, count);
  renderCards();
  toast(`已移动到「${group.name}」`);
}

async function moveItem(id, groupId, index) {
  const { order } = await api('POST', `/api/items/${id}/move`, { group_id: groupId, index });
  foldedGroups.delete(groupId);
  // 复用现有图标，只更新排序。其他设备同时增删卡片时再取全量列表。
  const current = new Map(state.items.filter((it) => it.group_id === groupId || it.id === id).map((it) => [it.id, it]));
  if (order?.length !== current.size || !order.every((key) => current.has(key))) return reloadItems();
  order.forEach((key, i) => Object.assign(current.get(key), { group_id: groupId, sort_order: i }));
  state.items.sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  updateGroupCounts();
}

// 生成 CSS mask 用的 Lucide 图标 HTML（单色线条，颜色跟随文字色，Komari 同款风格）
function lucideIco(name, cls = '') {
  const u = `/api/lucide/icon/${/^[a-z0-9-]+$/.test(name) ? name : 'image'}`;
  return `<span class="lucide-ico ${cls}" style="--i:url('${u}')"></span>`;
}

// 文件选择：原生 file 控件已隐藏，这里只同步「文件名」展示
function bindFileField(inputSel) {
  const input = $(inputSel);
  if (!input) return;
  const field = input.closest('.file-field');
  if (!field) return;
  const name = field.querySelector('.file-name');
  input.addEventListener('change', () => {
    const f = input.files && input.files[0];
    if (name) name.textContent = f ? f.name : '未选择文件';
    field.classList.toggle('has-file', !!f);
  });
}

function setFileFieldText(inputSel, text) {
  const input = $(inputSel);
  const field = input && input.closest('.file-field');
  if (!field) return;
  const name = field.querySelector('.file-name');
  if (name) name.textContent = text;
  field.classList.toggle('has-file', text !== '未选择文件');
}

// 拖动条：用 --fill 在原生轨道上画出已选比例
function bindRangeFill(input) {
  if (!input) return;
  const paint = () => {
    const min = Number(input.min) || 0;
    const max = Number(input.max) || 100;
    const pct = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--fill', `${pct}%`);
  };
  input.addEventListener('input', paint);
  paint();
}

function iconHtml(it) {
  if (it.icon_type === 'lucide' && it.icon_value)
    return lucideIco(it.icon_value);
  if (it.icon_type === 'image' && it.icon_value)
    return `<img src="${esc(it.icon_value)}" alt="" loading="lazy">`;
  if (it.icon_type === 'iconify' && it.icon_value) // 旧版数据兼容
    return `<img src="https://api.iconify.design/${encodeURIComponent(it.icon_value)}.svg" alt="" loading="lazy">`;
  if (it.icon_type === 'favicon' && it.icon_value)
    return `<img class="favicon-ico" src="${esc(it.icon_value)}" alt="" loading="lazy">`; // 透明图标：加浅色底垫，黑图标在深色主题下也可见
  if (it.icon_type === 'favicon-bleed' && it.icon_value)
    return `<img class="favicon-ico bleed" src="${esc(it.icon_value)}" alt="" loading="lazy">`; // 满幅图标：不套白框，直接圆角显示
  if (it.icon_type === 'url' && it.icon_value)
    return `<img src="${esc(it.icon_value)}" alt="" loading="lazy">`;
  return `<span class="icon-fallback">${esc((it.title || '?').slice(0, 1).toUpperCase())}</span>`;
}

// 单张卡片的 DOM（点击打开，铅笔进入编辑，鼠标可拖动排序/换分组）
function cardEl(it) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = it.id;
  const inner = state.netMode === 'inner';
  const { url, fallback } = cardAddresses(it, state.netMode);
  const host = url ? new URL(url).host : '请编辑地址';
  const hint = `${fallback ? '当前模式未配置，使用' + fallback + ' · ' : ''}${host}`;
  el.innerHTML = `
    <a class="card-link" ${url ? `href="${esc(url)}"` : 'tabindex="0"'} draggable="false" target="_blank" rel="noopener noreferrer" title="${esc(hint)}" aria-label="打开${esc(it.title)} · ${esc(hint)}"></a>
    <button type="button" class="card-edit" aria-label="编辑${esc(it.title)}" title="编辑">${lucideIco('pencil', 'xs')}</button>
    <div class="card-icon">${iconHtml(it)}</div>
    <div class="card-body">
      <div class="card-title">${esc(it.title)}</div>
      <div class="card-desc">${fallback ? lucideIco(inner ? 'globe' : 'house', 'xs') : ''}${esc(it.desc || host)}</div>
    </div>`;
  el.querySelector('.card-link').addEventListener('click', (e) => {
    if (!url) { e.preventDefault(); return toast('请编辑卡片，填写有效的 HTTP 或 HTTPS 地址', true); }
    if (it.open_widget && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      openWidget(url, it.title);
    }
  });
  el.querySelector('.card-edit').addEventListener('click', (e) => {
    e.stopPropagation();
    openCardModal(it);
  });
  // 图标 img 默认自成拖拽源，禁用后整张卡片一起拖，拖影更完整
  el.querySelectorAll('img').forEach((img) => {
    img.draggable = false;
    img.onerror = () => {
      const text = document.createElement('span');
      text.className = 'icon-fallback';
      text.textContent = Array.from(it.title)[0]?.toUpperCase() || '?';
      img.replaceWith(text);
    };
  });
  // ---- 拖拽 ----
  // 筛选结果中的下标不是完整分组内的下标，避免拖动时意外乱序。
  el.draggable = !state.search.trim();
  el.addEventListener('dragstart', (e) => beginCardDrag(el, e));
  el.addEventListener('dragend', () => cleanupCardDrag());
  el.addEventListener('dragover', (e) => {
    if (!drag || drag.type !== 'card' || drag.id === it.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = el.getBoundingClientRect();
    const singleColumn = el.parentElement.clientWidth < r.width * 2;
    const before = singleColumn ? e.clientY < r.top + r.height / 2 : e.clientX < r.left + r.width / 2;
    clearDropHint();
    el.classList.add(before ? 'drop-before' : 'drop-after');
    moveDragPlaceholder(el.parentElement, el, !before);
  });
  el.addEventListener('drop', async (e) => {
    if (!drag || drag.type !== 'card' || drag.id === it.id) return;
    e.preventDefault();
    e.stopPropagation();
    const before = el.classList.contains('drop-before');
    clearDropHint();
    const dragging = drag.id;
    drag = null;
    // 目标分组内（排除被拖卡片）的新位置
    const list = state.items.filter((x) => x.group_id === it.group_id && x.id !== dragging);
    let idx = list.findIndex((x) => x.id === it.id);
    if (idx < 0) idx = list.length;
    if (!before) idx += 1;
    // 同分组且位置没变 → 不发请求（含自身列表里的下标 == 不含自身列表里的插入位）
    const src = state.items.find((x) => x.id === dragging);
    if (src && src.group_id === it.group_id) {
      const withSelf = state.items.filter((x) => x.group_id === it.group_id);
      const curIdx = withSelf.findIndex((x) => x.id === dragging);
      if (curIdx === idx) return;
    }
    try {
      await moveItem(dragging, it.group_id, idx);
      renderCards();
      toast('卡片已移动');
    } catch (ex) { toast(ex.message, true); }
  });
  return el;
}

// 卡片按分组分区显示：每个分组一个标题 + 自己的卡片网格，结构更清晰
function renderCards() {
  const area = $('#cards-area');
  area.innerHTML = '';
  const kw = state.search.trim().toLowerCase();
  const sections = filterSections(state.groups, state.items, state.currentGroupId, kw);
  const total = sections.reduce((n, s) => n + s.items.length, 0);
  $('#clear-search').classList.toggle('hidden', !state.search);
  $('#search-key').classList.toggle('hidden', !!state.search);
  const summary = $('#filter-summary');
  summary.classList.toggle('hidden', !kw);
  const selectedGroup = state.groups.find((g) => g.id === state.currentGroupId);
  summary.textContent = kw ? `${selectedGroup?.name || '全部分组'} · 找到 ${total} 张卡片${total ? '　回车打开第一项' : ''}` : '';

  if (!total) {
    const hasGroups = state.groups.length > 0;
    area.innerHTML = `<div class="empty">
      <div class="empty-ico">${lucideIco('compass', 'xl')}</div>
      <p class="empty-title">${kw ? '没有匹配的卡片' : selectedGroup ? `「${esc(selectedGroup.name)}」还没有卡片` : (hasGroups ? '还没有导航卡片' : '还没有分组')}</p>
      <p class="empty-sub">${kw ? '换个关键词试试' : (hasGroups ? '把你的 NAS、路由器、影音库等入口加进来' : '先建一个分组，比如「NAS 管理」')}</p>
      <button class="btn primary" id="empty-add">
        ${lucideIco(kw ? 'x' : hasGroups ? 'plus' : 'folder-plus', 'sm')}
        ${kw ? '清空筛选' : hasGroups ? '添加导航' : '新建分组'}
      </button>
    </div>`;
    const b = $('#empty-add');
    b.onclick = kw ? clearFilter : () => (hasGroups ? openCardModal(null) : openGroupModal());
    return;
  }
  sections.forEach((s) => {
    const sec = document.createElement('section');
    sec.className = 'group-section';
    sec.dataset.groupId = s.g.id;
    const h = document.createElement('h2');
    h.className = 'group-title';
    h.innerHTML = `<button class="group-fold" aria-controls="grid-${s.g.id}">
        ${lucideIco(groupIcon(s.g.name), 'sm')}<span class="group-label">${esc(s.g.name)}</span>
        <span class="group-count">${s.items.length}</span>${lucideIco('chevron-down', 'xs')}
      </button><button class="icon-btn group-add" title="添加到${esc(s.g.name)}">${lucideIco('plus', 'sm')}</button>`;
    const grid = document.createElement('div');
    grid.className = 'cards-grid';
    grid.id = `grid-${s.g.id}`;
    const fold = h.querySelector('.group-fold');
    const setFolded = (value) => {
      grid.hidden = value;
      fold.setAttribute('aria-expanded', String(!value));
    };
    setFolded(!kw && foldedGroups.has(s.g.id));
    fold.onclick = () => {
      setFolded(!grid.hidden);
      if (!kw) {
        if (grid.hidden) foldedGroups.add(s.g.id); else foldedGroups.delete(s.g.id);
      }
    };
    h.querySelector('.group-add').onclick = () => openCardModal(null, s.g.id);
    s.items.forEach((it) => grid.appendChild(cardEl(it)));
    // 拖到本分区空白处 = 把占位符移到该分组末尾
    sec.addEventListener('dragover', (e) => {
      if (!drag || drag.type !== 'card') return;
      if (e.target.closest && e.target.closest('.card')) return; // 卡片自己会处理并阻止冒泡语义
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      // 指针落在占位符本身的空隙上：保持当前位置，不要甩到末尾
      if (dragPlaceholder) {
        const pr = dragPlaceholder.getBoundingClientRect();
        if (e.clientX >= pr.left && e.clientX <= pr.right && e.clientY >= pr.top && e.clientY <= pr.bottom) {
          document.querySelectorAll('.drop-to').forEach((el) => el.classList.remove('drop-to'));
          return;
        }
      }
      clearDropHint();
      sec.classList.add('drop-to');
      moveDragPlaceholder(grid, null);
    });
    sec.addEventListener('drop', async (e) => {
      if (!drag || drag.type !== 'card') return;
      if (e.target.closest && e.target.closest('.card')) return;
      e.preventDefault();
      clearDropHint();
      const dragging = drag.id;
      drag = null;
      const idx = dragPlaceholder && dragPlaceholder.parentElement === grid
        ? placeholderIndex(grid)
        : state.items.filter((x) => x.group_id === s.g.id && x.id !== dragging).length;
      try {
        await moveItem(dragging, s.g.id, idx);
        renderCards();
        toast(`已移动到「${s.g.name}」`);
      } catch (ex) { toast(ex.message, true); }
    });
    sec.append(h, grid);
    area.appendChild(sec);
  });
}

/* ==================== 浮窗便签 ==================== */

const notesDesk = createNotesDesk();

$('#btn-add').addEventListener('click', () => openCardModal(null));
$('#btn-add-top').addEventListener('click', () => openCardModal(null));

/* ==================== 卡片编辑 ==================== */

async function deleteCard(card, editor) {
  const ok = await uiConfirm({
    title: '删除卡片', message: `确认删除卡片「${card.title}」？`, okText: '删除', danger: true
  });
  if (!ok) return;
  await api('DELETE', `/api/items/${card.id}`);
  if (editor?.isConnected) closeModal();
  await reloadItems();
  renderCards();
  toast('已删除');
}

function openCardModal(card, initialGroup = state.currentGroupId) {
  const isEdit = card?.id != null; // 副本预填原卡片，但保存时创建新记录
  const body = openModal(isEdit ? '编辑卡片' : '添加卡片', `
    <label>标题<input id="f-title" maxlength="50" placeholder="如：群晖 DSM"></label>
    <label>描述<input id="f-desc" maxlength="80" placeholder="可选"></label>
    <label>分组
      <div class="select-row">
        <select id="f-group">
          ${state.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}
        </select>
        <button type="button" class="btn" id="f-new-group">${lucideIco('folder-plus', 'xs')}新建</button>
      </div>
      <div class="hint ${state.groups.length ? 'hidden' : ''}" id="f-group-hint">还没有分组，点右侧「新建」创建一个</div>
    </label>
    <div class="form-label">图标</div>
    <div class="icon-editor">
      <div class="icon-tabs">
        <button type="button" data-t="lucide" class="active">图标库</button>
        <button type="button" data-t="url">图片链接</button>
        <button type="button" data-t="image">本地上传</button>
      </div>
      <div class="icon-panel" id="ip-lucide">
        <input id="f-icon-q" placeholder="搜索图标，如 server / 电影 / cloud">
        <div class="icon-results" id="icon-results"><div class="hint">输入关键词搜索（Lucide 图标库，本地离线可用）</div></div>
      </div>
      <div class="icon-panel hidden" id="ip-url">
        <input id="f-icon-url" placeholder="https://example.com/logo.png">
      </div>
      <div class="icon-panel hidden" id="ip-image">
        <div class="file-field">
          <input type="file" id="f-icon-file" accept="image/*" class="file-input">
          <label for="f-icon-file" class="file-btn">
            ${lucideIco('upload', 'xs')}选择图片
          </label>
          <span class="file-name">未选择文件</span>
        </div>
        <div class="hint">最大 2MB，直接存入数据库</div>
      </div>
      <div class="icon-preview-wrap">
        <div class="icon-preview" id="icon-preview"></div>
        <div class="icon-meta" id="icon-meta">尚未选择图标</div>
      </div>
    </div>
    <label>内网地址
      <div class="url-row">
        <input id="f-inner" placeholder="http://192.168.1.10:5000">
        <button type="button" class="btn url-fetch" id="f-fetch-inner" disabled title="从该地址抓取站点图标">获取图标</button>
      </div>
    </label>
    <label>外网地址
      <div class="url-row">
        <input id="f-outer" placeholder="https://nas.example.com">
        <button type="button" class="btn url-fetch" id="f-fetch-outer" disabled title="从该地址抓取站点图标">获取图标</button>
      </div>
    </label>
    <label class="checkbox"><input type="checkbox" id="f-widget"> 以面板内小窗口打开（部分网站禁止嵌入）</label>
    <div class="error" id="f-error"></div>
    <div class="modal-actions">
      ${isEdit ? '<button class="btn danger" id="f-del">删除</button>' : ''}
      <button class="btn primary" id="f-save">保存</button>
    </div>`);

  // 预填数据（iconify 为旧版数据，仅在预览中兼容显示）
  const initType = ['lucide', 'url', 'image', 'favicon', 'favicon-bleed', 'iconify'].includes(card?.icon_type) ? card.icon_type : 'lucide';
  let icon = { type: initType, value: card?.icon_value || '' };
  let iconRequest = 0;
  if (initType === 'url') $('#f-icon-url').value = icon.value;
  $('#f-title').focus({ preventScroll: true });
  // 三个来源各自的草稿值：切换 tab 时不丢已选图标（也避免把 favicon 的 dataURL 当成 lucide 名称）
  const iconDrafts = { lucide: '', url: '', image: '' };
  if (initType in iconDrafts && card?.icon_value) iconDrafts[initType] = card.icon_value;
  if (card) {
    $('#f-title').value = card.title;
    $('#f-desc').value = card.desc || '';
    $('#f-group').value = card.group_id;
    $('#f-inner').value = card.inner_url || '';
    $('#f-outer').value = card.outer_url || '';
    $('#f-widget').checked = !!card.open_widget;
  } else if (initialGroup != null) {
    $('#f-group').value = initialGroup;
  }

  // 分组改成自绘下拉（原生 select 隐藏，仅保留值）
  enhanceSelect($('#f-group'));

  // 分组下拉：支持在卡片弹窗内直接新建分组（弹出主题一致的二级弹窗，不会丢当前表单）
  const refreshGroupSelect = (selectedId) => {
    const sel = $('#f-group');
    if (!sel) return;
    sel.innerHTML = state.groups.map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('');
    if (selectedId != null) sel.value = String(selectedId);
    syncCustomSelect(sel);
    $('#f-group-hint').classList.toggle('hidden', state.groups.length > 0);
  };
  $('#f-new-group').onclick = async () => {
    try {
      const group = await newGroup();
      if (group && body.isConnected) refreshGroupSelect(group.id);
    } catch (ex) { toast(ex.message, true); }
  };

  const err = (m) => {
    if (body.isConnected) body.querySelector('#f-error').textContent = m;
    else if (m) toast(m, true);
  };

  // 图标元信息文案（参考 sun-panel：获取后直接提示图标类型与来源）
  const KIND_LABEL = {
    'icon': '站点图标', 'shortcut icon': '快捷图标', 'apple-touch-icon': '触屏高清图标',
    'fluid-icon': '高清排版图标', 'alternate icon': '备用图标', 'mask-icon': '遮罩图标',
    'favicon.ico': '根目录 favicon.ico', 'favicon.im': '第三方图标服务'
  };
  const fmtBytes = (n) => (n >= 1024 ? (n / 1024).toFixed(n >= 10240 ? 0 : 1) + ' KB' : n + ' B');
  const describeIcon = (r) => {
    const parts = [KIND_LABEL[r.kind] || '站点图标'];
    if (r.width && r.height) parts.push(`${r.width}×${r.height}`);
    else if (r.format) parts.push(r.format);
    if (r.bytes) parts.push(fmtBytes(r.bytes));
    if (r.source) { try { parts.push(new URL(r.source).host); } catch { /* 忽略非法来源 */ } }
    return parts.join(' · ');
  };
  const dataUrlBytes = (v) => {
    const m = /^data:[^;]+;base64,(.*)$/i.exec(v || '');
    return m ? Math.floor(m[1].length * 3 / 4) : 0;
  };

  const updatePreview = (metaText) => {
    const p = $('#icon-preview');
    const meta = $('#icon-meta');
    if (!p || !meta) return; // 抓取还没结束用户就关了弹窗
    if (!icon.value) {
      p.innerHTML = '<span class="icon-fallback">未选择</span>';
      meta.textContent = metaText || '尚未选择图标，可搜索图标库或填写地址后点「获取图标」';
      return;
    }
    if (icon.type === 'lucide') {
      p.innerHTML = lucideIco(icon.value);
      meta.textContent = metaText || `Lucide 图标库 · ${icon.value}`;
    } else if (icon.type === 'favicon') {
      p.innerHTML = `<img class="favicon-ico" src="${esc(icon.value)}" alt="">`;
      meta.textContent = metaText || `站点图标 · ${fmtBytes(dataUrlBytes(icon.value))}`;
    } else if (icon.type === 'favicon-bleed') {
      p.innerHTML = `<img class="favicon-ico bleed" src="${esc(icon.value)}" alt="">`;
      meta.textContent = metaText || `站点图标 · ${fmtBytes(dataUrlBytes(icon.value))}`;
    } else if (icon.type === 'image') {
      p.innerHTML = `<img src="${esc(icon.value)}" alt="">`;
      meta.textContent = metaText || `本地图片 · ${fmtBytes(dataUrlBytes(icon.value))}`;
    } else if (icon.type === 'iconify') {
      p.innerHTML = `<img src="https://api.iconify.design/${encodeURIComponent(icon.value)}.svg" alt="">`;
      meta.textContent = metaText || `Iconify（旧数据） · ${icon.value}`;
    } else {
      p.innerHTML = `<img src="${esc(icon.value)}" alt="">`; // url
      meta.textContent = metaText || '外链图片';
    }
  };
  updatePreview();

  // 统一设置图标：先暂存当前来源的草稿值，避免切换来源时丢失已选内容
  const applyIcon = (next, metaText) => {
    iconRequest++;
    if (icon.type in iconDrafts) iconDrafts[icon.type] = icon.value;
    icon = next;
    updatePreview(metaText);
  };

  // 图标来源 tab 切换
  const panels = { lucide: $('#ip-lucide'), url: $('#ip-url'), image: $('#ip-image') };
  const showIconPanel = (type) => {
    body.querySelectorAll('.icon-tabs button').forEach((x) => x.classList.toggle('active', x.dataset.t === type));
    Object.entries(panels).forEach(([k, el]) => el.classList.toggle('hidden', k !== type));
  };
  // 切换来源：先暂存当前来源的值，再恢复目标来源的草稿
  const selectIconTab = (type) => {
    iconRequest++;
    if (icon.type in iconDrafts) iconDrafts[icon.type] = icon.value;
    icon = { type, value: iconDrafts[type] || '' };
    showIconPanel(type);
    updatePreview();
  };
  // 预选中与图标来源一致的 tab（favicon / 旧 iconify 数据没有对应 tab，此时三个面板都收起，仅显示预览）
  showIconPanel(icon.type);
  body.querySelectorAll('.icon-tabs button').forEach((b) => {
    b.onclick = () => selectIconTab(b.dataset.t);
  });

  // Lucide 图标搜索（防抖 350ms，走本地服务，无外部依赖）
  $('#f-icon-q').addEventListener('input', debounce(async (e) => {
    const q = e.target.value.trim();
    const box = body.querySelector('#icon-results');
    if (!box.isConnected) return;
    if (!q) { box.innerHTML = '<div class="hint">输入关键词搜索（Lucide 图标库，本地离线可用）</div>'; return; }
    try {
      const { icons } = await api('GET', '/api/lucide/search?q=' + encodeURIComponent(q));
      if (!box.isConnected || q !== e.target.value.trim()) return;
      box.innerHTML = icons.length
        ? icons.map((n) => {
            const ico = lucideIco(n, 'lg');
            return `<button type="button" class="icon-cell" data-name="${esc(n)}" title="${esc(n)}">${ico}</button>`;
          }).join('')
        : '<div class="hint">无结果，试试其他关键词</div>';
      box.querySelectorAll('.icon-cell').forEach((cell) => {
        cell.onclick = () => applyIcon({ type: 'lucide', value: cell.dataset.name });
      });
    } catch (ex) {
      box.innerHTML = `<div class="hint">${esc(ex.message)}</div>`;
    }
  }, 350));

  // 图片链接
  $('#f-icon-url').addEventListener('input', (e) => {
    const v = e.target.value.trim();
    applyIcon({ type: 'url', value: v });
  });

  // ---- 从地址获取站点图标（参考 sun-panel：地址输入框旁各一个「获取图标」） ----
  const fetchPairs = [
    { input: '#f-inner', btn: '#f-fetch-inner', name: '内网' },
    { input: '#f-outer', btn: '#f-fetch-outer', name: '外网' }
  ];
  const syncFetchButtons = () => {
    if (!body.isConnected) return;
    for (const { input, btn } of fetchPairs) {
      const b = $(btn), inp = $(input);
      if (!b || !inp) continue; // 弹窗已关闭
      b.disabled = !inp.value.trim() || b.dataset.busy === '1';
    }
  };
  const fetchIconFrom = async (pair, silent) => {
    const url = $(pair.input).value.trim();
    if (!url) { if (!silent) err(`请先填写${pair.name}地址`); return false; }
    const btn = $(pair.btn);
    if (btn.dataset.busy === '1') return false;
    const request = ++iconRequest;
    btn.dataset.busy = '1';
    btn.dataset.manual = silent ? '0' : '1';
    btn.textContent = '获取中…';
    syncFetchButtons();
    err('');
    try {
      // dataURL 直接存入卡片，离线可用；满幅图标（无透明边距）单独标记，渲染时不套白框
      // 手动点击 = 强制刷新（绕过 7 天缓存）；编辑时静默自动取则命中缓存，秒回
      const r = await api('POST', '/api/favicon/fetch', { url, force: !silent });
      if (!body.isConnected || request !== iconRequest || $(pair.input).value.trim() !== url) return false;
      applyIcon({ type: r.bleed ? 'favicon-bleed' : 'favicon', value: r.dataUrl }, describeIcon(r));
      if (!silent) toast('已获取图标 · ' + describeIcon(r));
      return true;
    } catch (ex) {
      if (!silent && body.isConnected && request === iconRequest) err(ex.message || '获取失败');
      return false;
    } finally {
      delete btn.dataset.busy;
      btn.textContent = '获取图标';
      syncFetchButtons();
    }
  };
  for (const pair of fetchPairs) {
    $(pair.btn).onclick = () => fetchIconFrom(pair, false);
    // 回车即触发对应按钮，少点一次
    $(pair.input).addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $(pair.btn).click(); }
    });
    $(pair.input).addEventListener('input', syncFetchButtons);
  }
  syncFetchButtons();

  // 编辑已有卡片且未设置图标时自动尝试一次（失败不打扰）
  if (isEdit && !icon.value) {
    const pair = fetchPairs.find((p) => $(p.input).value.trim());
    if (pair) fetchIconFrom(pair, true);
  } else if (card) {
    updatePreview();
  }

  // 本地上传 → base64
  bindFileField('#f-icon-file');
  $('#f-icon-file').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) {
      $('#f-error').textContent = '图片不能超过 2MB';
      e.target.value = '';
      setFileFieldText('#f-icon-file', '未选择文件');
      return;
    }
    const r = new FileReader();
    const request = ++iconRequest;
    save.disabled = true;
    r.onloadend = () => { save.disabled = false; };
    r.onload = () => {
      if (!body.isConnected || request !== iconRequest) return;
      applyIcon({ type: 'image', value: r.result }); err('');
    };
    r.onerror = () => err('读取图片失败');
    r.readAsDataURL(f);
  });

  // 保存
  const save = $('#f-save');
  save.onclick = async () => {
    err('');
    if (body.querySelector('.url-fetch[data-busy="1"][data-manual="1"]')) return err('正在获取图标，请稍后保存');
    const title = $('#f-title').value.trim();
    if (!title) return err('请填写标题');
    const inner = $('#f-inner').value.trim();
    const outer = $('#f-outer').value.trim();
    if (!inner && !outer) return err('内网 / 外网地址至少填写一个');
    if (navigationUrl(inner) === null || navigationUrl(outer) === null) return err('请使用 HTTP 或 HTTPS 地址，不要在地址中包含账号密码');
    const groupId = Number($('#f-group').value);
    if (!groupId) return err('请先新建或选择分组');
    const payload = {
      title,
      desc: $('#f-desc').value.trim(),
      group_id: groupId,
      inner_url: inner, outer_url: outer,
      icon_type: icon.type, icon_value: icon.value || '',
      open_widget: $('#f-widget').checked
    };
    save.disabled = true;
    save.textContent = '保存中…';
    try {
      if (isEdit) await api('PUT', `/api/items/${card.id}`, payload);
      else await api('POST', '/api/items', payload);
      if (body.isConnected) {
        closeModal();
        if (state.currentGroupId != null) state.currentGroupId = groupId;
        foldedGroups.delete(groupId);
        if (!isEdit) state.search = $('#search-input').value = '';
        renderGroups();
      }
      await reloadItems();
      renderCards();
      toast('已保存');
    } catch (ex) { err(ex.message); }
    finally { save.disabled = false; save.textContent = '保存'; }
  };

  // 删除
  if (isEdit) $('#f-del').onclick = () => deleteCard(card, body).catch(ex => err(ex.message));
}

/* ==================== 网页搜索（引擎可切换，选择保存为默认） ==================== */

const ENGINES = {
  bing:   { name: '必应',   url: 'https://www.bing.com/search?q=',   badge: 'b', color: '#0067b8' },
  baidu:  { name: '百度',   url: 'https://www.baidu.com/s?wd=',      badge: 'B', color: '#2932e1' },
  google: { name: 'Google', url: 'https://www.google.com/search?q=', badge: 'G', color: '#4285f4' },
  duck:   { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=',   badge: 'D', color: '#de5833' }
};
const ENGINE_KEYS = Object.keys(ENGINES);

function currentEngineKey() {
  const k = (state.settings || {}).searchEngine;
  return ENGINE_KEYS.includes(k) ? k : 'bing';
}

function engineBadge(k) {
  const e = ENGINES[k];
  return `<span class="engine-badge" style="background:${e.color}">${esc(e.badge)}</span>`;
}

function renderEngineUI() {
  const btn = $('#engine-btn');
  if (!btn) return;
  const key = currentEngineKey();
  const e = ENGINES[key];
  btn.setAttribute('aria-label', `切换搜索引擎，当前为${e.name}`);
  btn.innerHTML = `${engineBadge(key)}<span>${esc(e.name)}</span>${lucideIco('chevron-down', 'xs')}`;
  $('#web-input').placeholder = '搜索网页…';
  const menu = $('#engine-menu');
  menu.innerHTML = ENGINE_KEYS.map((k) => `
    <button type="button" data-k="${k}" class="${k === key ? 'active' : ''}">
      ${engineBadge(k)}<span>${esc(ENGINES[k].name)}</span>
    </button>`).join('');
  menu.querySelectorAll('button').forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      setEngineMenu(false);
      btn.focus();
      if (b.dataset.k === currentEngineKey()) return;
      try {
        await updateSettings({ searchEngine: b.dataset.k });
        renderEngineUI();
        toast(`默认搜索引擎：${ENGINES[b.dataset.k].name}`);
      } catch (ex) { toast(ex.message, true); }
    };
  });
}

function setEngineMenu(open) {
  $('#engine-menu').classList.toggle('hidden', !open);
  $('#engine-btn').setAttribute('aria-expanded', String(open));
}
$('#engine-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  setEngineMenu($('#engine-menu').classList.contains('hidden'));
});
// 点击其他区域收起引擎菜单
document.addEventListener('click', () => setEngineMenu(false));

function doWebSearch() {
  const q = $('#web-input').value.trim();
  if (!q) { $('#web-input').focus(); return; }
  window.open(ENGINES[currentEngineKey()].url + encodeURIComponent(q), '_blank', 'noopener,noreferrer');
}

$('#web-go').addEventListener('click', doWebSearch);
$('#web-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) doWebSearch();
});

/* ==================== 外观设置 ==================== */

async function updateSettings(changes) {
  const { settings } = await api('PUT', '/api/settings?partial=1', changes);
  Object.assign(state.settings, settings);
}

// 解析主题设置：dark / light / auto（白天 7:00–19:00 为浅色，其余深色，与参考站 beijing 模式一致）
function resolveTheme(t) {
  if (t === 'light') return 'light';
  if (t === 'auto') {
    const h = new Date().getHours();
    return (h >= 7 && h < 19) ? 'light' : 'dark';
  }
  return 'dark';
}

let _themeTimer = null;
function applyTheme() {
  const s = state.settings || {};
  const cur = resolveTheme(s.theme);
  document.body.classList.toggle('light', cur === 'light');
  // 记住当前主题，刷新/登录页首帧直接就是对的颜色
  try { localStorage.setItem('nav-theme', cur); } catch (e) {}
  // 当前是浅色 → 显示月亮（点击进入黑夜）；当前是深色 → 显示太阳（点击进入白天）
  const ico = $('#theme-ico');
  if (ico) ico.style.setProperty('--i', `url('/api/lucide/icon/${cur === 'light' ? 'moon' : 'sun'}')`);
  const btn = $('#btn-theme');
  if (btn) btn.title = cur === 'light' ? '切换到黑夜（当前：白天）' : '切换到白天（当前：黑夜）';
  // auto 模式每 5 分钟复查一次昼夜
  clearInterval(_themeTimer);
  if ((s.theme || 'dark') === 'auto') _themeTimer = setInterval(applyTheme, 5 * 60 * 1000);
}

function applySettings() {
  const s = state.settings || {};
  // 默认背景光晕 + 主题（浅色/深色/自动）
  document.body.classList.toggle('glow', s.glow !== 0);
  // 毛玻璃强度档位（0-3，默认 2）
  document.body.classList.remove('glass-0', 'glass-1', 'glass-2', 'glass-3');
  document.body.classList.add('glass-' + ([0, 1, 2, 3].includes(s.glass) ? s.glass : 2));
  // 卡片布局：左右（图标在左，默认） / 上下（图标在上）
  document.body.classList.toggle('cards-row', s.cardLayout !== 'vertical');
  applyTheme();
  // 壁纸 + 模糊
  const wp = $('#wallpaper');
  if (s.wallpaper) {
    wp.style.display = 'block';
    wp.style.backgroundImage = `url("${s.wallpaper}")`;
    // 模糊 + 压暗，保证前景卡片可读性
    wp.style.filter = `blur(${s.blur || 0}px) brightness(0.5)`;
  } else {
    wp.style.display = 'none';
  }
  // 自定义图片优先，文字模式沿用站点名或用户名。
  const siteName = (s.siteName || '').trim();
  $('#logo-wrap').innerHTML = (s.logoType === 'image' && s.logo)
    ? `<img class="logo-img" src="${esc(s.logo)}" alt="logo">`
    : `<img class="brand-mark" src="/mark.svg" alt=""><span class="logo-text">${esc(siteName || state.user.username)}</span>`;
  $('#mobile-brand').innerHTML = $('#logo-wrap').innerHTML;
  document.title = siteName ? `${siteName} · 导航` : '导航面板';
  // 自定义 CSS
  $('#custom-style').textContent = s.customCss || '';
  // 网页搜索框（引擎徽标 + 占位文案随设置更新）
  renderEngineUI();
  // 自定义 JS：内容变化时重新执行一次
  if (state.user.allowCustomJs && s.customJs && window.__customJs !== s.customJs) {
    window.__customJs = s.customJs;
    try { new Function(s.customJs)(); }
    catch (e) { console.warn('自定义 JS 执行出错：', e); }
  }
}

$('#btn-settings').addEventListener('click', openSettingsModal);

// 顶栏白天/黑夜一键切换（手动点击后退出 auto 模式）
$('#btn-theme').addEventListener('click', async () => {
  const next = document.body.classList.contains('light') ? 'dark' : 'light';
  try {
    await updateSettings({ theme: next });
    applyTheme();
    toast(next === 'light' ? '已切换到白天' : '已切换到黑夜');
  } catch (ex) { toast(ex.message || '切换失败'); }
});

function openSettingsModal() {
  const s = state.settings || {};
  const panel = openModal('面板设置', `
    <div class="icon-tabs">
      <button type="button" data-t="look" class="active">外观</button>
      <button type="button" data-t="adv">高级（自定义 ${state.user.allowCustomJs ? 'CSS/JS' : 'CSS'}）</button>
    </div>
    <div id="sp-look">
      <label>站点名称（左上角显示，留空则显示用户名）
        <input id="s-name" maxlength="40" value="${esc((s.siteName || '').trim())}" placeholder="我的导航站">
      </label>
      <label>主题
        <select id="s-theme">
          <option value="dark" ${(s.theme || 'dark') === 'dark' ? 'selected' : ''}>深色（默认）</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>浅色（参考站同款玻璃风）</option>
          <option value="auto" ${s.theme === 'auto' ? 'selected' : ''}>自动（白天浅色 / 夜间深色）</option>
        </select>
      </label>
      <label>默认搜索引擎（网页搜索框使用）
        <select id="s-engine">
          ${ENGINE_KEYS.map((k) => `<option value="${k}" ${currentEngineKey() === k ? 'selected' : ''}>${esc(ENGINES[k].name)}</option>`).join('')}
        </select>
      </label>
      <label>毛玻璃效果
        <select id="s-glass">
          <option value="0" ${(s.glass ?? 2) === 0 ? 'selected' : ''}>关闭（实色面板）</option>
          <option value="1" ${(s.glass ?? 2) === 1 ? 'selected' : ''}>柔和</option>
          <option value="2" ${(s.glass ?? 2) === 2 ? 'selected' : ''}>适中（默认）</option>
          <option value="3" ${(s.glass ?? 2) === 3 ? 'selected' : ''}>浓郁</option>
        </select>
      </label>
      <label>卡片布局
        <select id="s-card-layout">
          <option value="horizontal" ${(s.cardLayout || 'horizontal') === 'horizontal' ? 'selected' : ''}>左右（图标在左，标题 / 描述在右）</option>
          <option value="vertical" ${s.cardLayout === 'vertical' ? 'selected' : ''}>上下（图标在上）</option>
        </select>
      </label>
      <div class="field-label">Logo 图片（当前显示用户名）</div>
      <div class="file-field">
        <input type="file" id="s-logo-file" accept="image/*" class="file-input">
        <label for="s-logo-file" class="file-btn">
          ${lucideIco('upload', 'xs')}选择图片
        </label>
        <span class="file-name">未选择文件</span>
      </div>
      <div class="row">
        <div class="icon-preview" id="s-logo-preview"></div>
        <button class="btn" id="s-logo-clear">恢复文字 Logo</button>
      </div>
      <div class="field-label">壁纸图片</div>
      <div class="file-field">
        <input type="file" id="s-wall-file" accept="image/*" class="file-input">
        <label for="s-wall-file" class="file-btn">
          ${lucideIco('upload', 'xs')}选择图片
        </label>
        <span class="file-name">未选择文件</span>
      </div>
      <div class="row"><button class="btn" id="s-wall-clear">清除壁纸</button></div>
      <label>壁纸模糊程度 <span id="s-blur-val" class="range-val">${s.blur || 0} px</span></label>
      <input type="range" id="s-blur" min="0" max="30" value="${s.blur || 0}">
      <label class="checkbox"><input type="checkbox" id="s-glow" ${s.glow !== 0 ? 'checked' : ''}>
        显示默认背景光晕（未设置壁纸时生效）
      </label>
      <div class="modal-actions"><button class="btn primary" id="s-save-look">保存外观</button></div>
    </div>
    <div id="sp-adv" class="hidden">
      <label>自定义 CSS
        <textarea id="s-css" rows="6" spellcheck="false" placeholder="/* 如：.card { border-radius: 4px; } */">${esc(s.customCss || '')}</textarea>
      </label>
      ${state.user.allowCustomJs ? `<label>自定义 JS
        <textarea id="s-js" rows="6" spellcheck="false" placeholder="// 如：console.log('自定义 JS 已执行')">${esc(s.customJs || '')}</textarea>
      </label>
      <div class="hint">脚本以管理员身份执行，仅使用自己信任的代码。</div>` : ''}
      <div class="modal-actions"><button class="btn primary" id="s-save-adv">保存高级设置</button></div>
    </div>`);

  // 外观页下拉统一改为自绘菜单（原生弹层无法跟随主题）
  ['#s-theme', '#s-engine', '#s-glass', '#s-card-layout'].forEach((id) => enhanceSelect($(id)));

  // tab 切换
  const tabs = { look: $('#sp-look'), adv: $('#sp-adv') };
  document.querySelectorAll('.icon-tabs button').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.icon-tabs button').forEach((x) => x.classList.toggle('active', x === b));
      Object.entries(tabs).forEach(([k, el]) => el.classList.toggle('hidden', k !== b.dataset.t));
    };
  });

  let logo = (s.logoType === 'image' ? s.logo : '');
  let wallpaper = s.wallpaper || '';
  const previewLogo = () => {
    $('#s-logo-preview').innerHTML = logo
      ? `<img src="${esc(logo)}" alt="">`
      : '<span class="icon-fallback">文字</span>';
  };
  previewLogo();

  bindFileField('#s-logo-file');
  bindFileField('#s-wall-file');
  setFileFieldText('#s-logo-file', logo ? '当前已设置' : '未选择文件');
  setFileFieldText('#s-wall-file', wallpaper ? '当前已设置' : '未选择文件');

  let reading = 0;
  const readFile = (inputId, maxMB, cb, hasCurrent) => {
    $(inputId).addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (!f) return;
      if (f.size > maxMB * 1024 * 1024) {
        toast(`图片不能超过 ${maxMB}MB`, true);
        e.target.value = '';
        setFileFieldText(inputId, hasCurrent() ? '当前已设置' : '未选择文件');
        return;
      }
      const r = new FileReader();
      reading++;
      r.onloadend = () => { reading--; };
      r.onload = () => { if (e.target.isConnected && e.target.files[0] === f) cb(r.result); };
      r.onerror = () => toast('图片读取失败，请重新选择', true);
      r.readAsDataURL(f);
    });
  };
  readFile('#s-logo-file', 2, (v) => { logo = v; previewLogo(); }, () => !!logo);
  readFile('#s-wall-file', 6, (v) => { wallpaper = v; toast('壁纸已读取，点击保存生效'); }, () => !!wallpaper);

  $('#s-logo-clear').onclick = () => {
    logo = '';
    previewLogo();
    $('#s-logo-file').value = '';
    setFileFieldText('#s-logo-file', '未选择文件');
  };
  $('#s-wall-clear').onclick = () => {
    wallpaper = '';
    $('#s-wall-file').value = '';
    setFileFieldText('#s-wall-file', '未选择文件');
  };

  bindRangeFill($('#s-blur'));
  $('#s-blur').addEventListener('input', (e) => { $('#s-blur-val').textContent = `${e.target.value} px`; });

  const saveLook = $('#s-save-look');
  saveLook.onclick = async () => {
    if (reading) return toast('正在读取图片，请稍后保存');
    saveLook.disabled = true;
    try {
      await updateSettings({
        siteName: $('#s-name').value,
        logoType: logo ? 'image' : 'text',
        ...(logo !== s.logo && { logo }),
        ...(wallpaper !== (s.wallpaper || '') && { wallpaper }),
        blur: Number($('#s-blur').value),
        glow: $('#s-glow').checked ? 1 : 0,
        glass: Number($('#s-glass').value),
        cardLayout: $('#s-card-layout').value,
        theme: $('#s-theme').value,
        searchEngine: $('#s-engine').value
      });
      applySettings();
      if (panel.isConnected) closeModal();
      toast('外观已保存');
    } catch (ex) { toast(ex.message, true); } finally { saveLook.disabled = false; }
  };

  $('#s-save-adv').onclick = async () => {
    try {
      await updateSettings({
        customCss: $('#s-css').value,
        ...(state.user.allowCustomJs && { customJs: $('#s-js').value })
      });
      window.__customJs = null; // 强制重新执行
      applySettings();
      if (panel.isConnected) closeModal();
      toast('高级设置已保存');
    } catch (ex) { toast(ex.message, true); }
  };
}

/* ==================== 系统状态 & Docker ==================== */

$('#btn-status').addEventListener('click', openStatusModal);

function openStatusModal() {
  const isAdmin = !!state.user.is_admin;
  const panel = openModal('系统状态', `
    <div class="stat-grid">
      <div class="stat"><div class="stat-name">CPU 负载</div><div class="bar"><div id="st-cpu" class="bar-fill"></div></div><div id="st-cpu-t" class="stat-val">-</div></div>
      <div class="stat"><div class="stat-name">内存</div><div class="bar"><div id="st-mem" class="bar-fill"></div></div><div id="st-mem-t" class="stat-val">-</div></div>
      <div class="stat"><div class="stat-name">磁盘</div><div class="bar"><div id="st-disk" class="bar-fill"></div></div><div id="st-disk-t" class="stat-val">-</div></div>
      <div class="stat"><div class="stat-name">网络速率</div><div id="st-net" class="stat-val">-</div><div class="hint">↓ 下载 / ↑ 上传（实时）</div></div>
    </div>
    <div id="status-error" role="status" class="error"></div>
    ${isAdmin ? `
      <h3>Docker 容器</h3>
      <div id="docker-wrap"><div class="hint">加载中…</div></div>` : ''}
  `, { wide: isAdmin });

  let sampling = false;
  const tick = async () => {
    if (sampling || document.hidden || !panel.isConnected) return;
    sampling = true;
    try {
      const st = await api('GET', '/api/status');
      if (!panel.isConnected) return;
      $('#status-error').textContent = '';
      // 进度条按阈值变色：绿 <50%，黄 <80%，红 ≥80%（Komari 信号色风格）
      const setBar = (id, pct) => {
        const el = $(id);
        if (!el) return;
        el.style.width = `${Math.min(100, pct)}%`;
        el.classList.remove('warn', 'high');
        if (pct >= 80) el.classList.add('high');
        else if (pct >= 50) el.classList.add('warn');
      };
      if (st.cpu) { setBar('#st-cpu', st.cpu.load); $('#st-cpu-t').textContent = `${st.cpu.load}%`; }
      if (st.mem) {
        const pct = st.mem.total ? (st.mem.used / st.mem.total) * 100 : 0;
        setBar('#st-mem', pct);
        $('#st-mem-t').textContent = `${fmtBytes(st.mem.used)} / ${fmtBytes(st.mem.total)}`;
      }
      if (st.disk) {
        const pct = st.disk.total ? (st.disk.used / st.disk.total) * 100 : 0;
        setBar('#st-disk', pct);
        $('#st-disk-t').textContent = `${fmtBytes(st.disk.used)} / ${fmtBytes(st.disk.total)}${st.disk.mount ? ` (${esc(st.disk.mount)})` : ''}`;
      }
      if (st.net) $('#st-net').textContent = `↓ ${fmtBytes(st.net.rx)}/s　↑ ${fmtBytes(st.net.tx)}/s`;
    } catch (ex) { if (panel.isConnected) $('#status-error').textContent = `状态更新失败：${ex.message}`; }
    finally { sampling = false; }
  };
  tick();
  addTimer(setInterval(tick, 3000));

  if (isAdmin) {
    const wrap = $('#docker-wrap');
    let loading = false, acting = false, enabled = true;
    const loadDocker = async () => {
      if (!enabled || loading || acting || !wrap.isConnected || document.hidden) return;
      loading = true;
      try {
        const result = await api('GET', '/api/docker/containers');
        if (!wrap.isConnected || acting) return;
        const { containers } = result;
        if (result.enabled === false) {
          enabled = false;
          wrap.innerHTML = '<div class="hint">未连接 Docker。需要管理容器时，请按部署说明启用 compose.docker.yml。</div>';
          return;
        }
        if (!containers.length) { wrap.innerHTML = '<div class="hint">没有容器</div>'; return; }
        wrap.innerHTML = `
          <table class="docker-table">
            <thead><tr><th>名称</th><th>镜像</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>${containers.map((c) => `
              <tr>
                <td>${esc(c.name || c.id)}</td>
                <td style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(c.image)}</td>
                <td class="state-${esc(c.state)}">${esc(c.status || c.state)}</td>
                <td class="docker-actions" data-id="${esc(c.id)}">
                  ${c.self ? '<span class="hint">当前面板</span>' : `
                  <button data-a="start" ${c.state === 'running' ? 'disabled' : ''}>启动</button>
                  <button data-a="stop" ${c.state !== 'running' ? 'disabled' : ''}>停止</button>
                  <button data-a="restart">重启</button>`}
                </td>
              </tr>`).join('')}</tbody>
          </table>`;
        wrap.querySelectorAll('.docker-actions').forEach((cell) => {
          cell.querySelectorAll('button').forEach((b) => {
            b.onclick = async () => {
              if (acting || loading) return;
              acting = true;
              const name = cell.parentElement.cells[0].textContent;
              const action = b.textContent;
              try {
                if (b.dataset.a !== 'start' && !await uiConfirm({
                  title: `${action}容器`, message: `确定${action}「${name}」吗？正在使用此服务的连接会中断。`, okText: action, danger: true
                })) return;
                if (!wrap.isConnected) return;
                wrap.querySelectorAll('button').forEach((button) => { button.disabled = true; });
                b.textContent = '处理中…';
                const r = await api('POST', `/api/docker/containers/${cell.dataset.id}/${b.dataset.a}`);
                toast(r.unchanged ? '容器已处于目标状态' : `${name} 已${action}`);
              } catch (ex) { toast(ex.message, true); }
              finally { acting = false; loadDocker(); }
            };
          });
        });
      } catch (ex) {
        wrap.innerHTML = `<div class="hint">${esc(ex.message)}</div>`;
      } finally { loading = false; }
    };
    loadDocker();
    addTimer(setInterval(loadDocker, 5000));
  }
}

/* ==================== 用户管理（管理员） ==================== */

$('#btn-admin').addEventListener('click', openAdminModal);

function openAdminModal() {
  openModal('用户管理', `
    <div id="user-list"></div>
    <h3>新建用户</h3>
    <div class="row">
      <input id="u-name" placeholder="用户名" maxlength="32" style="flex:1">
      <input id="u-pass" type="password" placeholder="密码（≥6位）" style="flex:1">
      <button class="btn primary" id="u-add">创建</button>
    </div>
    <div class="hint">每个用户拥有完全独立的导航页与设置，互不可见</div>`);

  const list = $('#user-list');

  async function refresh() {
    const { users } = await api('GET', '/api/admin/users');
    list.innerHTML = users.map((u) => `
      <div class="user-row" data-id="${u.id}">
        <span>${esc(u.username)}${u.is_admin ? '<span class="badge">管理员</span>' : ''}</span>
        <span>
          <button data-a="pwd">改密</button>
          ${u.id === state.user.id ? '' : '<button data-a="del" class="del">删除</button>'}
        </span>
      </div>`).join('');
    list.querySelectorAll('.user-row').forEach((row) => {
      const u = users.find((x) => x.id === Number(row.dataset.id));
      row.querySelector('[data-a=pwd]').onclick = async () => {
        const pw = await uiPrompt({
          title: `修改「${u.username}」的密码`,
          label: '新密码（至少 6 位，保存后该用户所有会话下线）',
          placeholder: '输入新密码',
          okText: '修改密码',
          inputType: 'password',
          maxlength: 64,
          minLength: 6
        });
        if (!pw) return;
        try {
          if (u.id === state.user.id && !await notesDesk.saveAll()) { closeModal(); return; }
          await api('POST', `/api/admin/users/${u.id}/password`, { password: pw });
          toast('密码已修改');
          if (u.id === state.user.id) location.reload(); // 自己改密后需要重新登录
        } catch (ex) { toast(ex.message, true); }
      };
      const delBtn = row.querySelector('[data-a=del]');
      if (delBtn) delBtn.onclick = async () => {
        const ok = await uiConfirm({
          title: '删除用户',
          message: `确认删除用户「${u.username}」？该账号的分组、卡片和便签将永久删除。`,
          okText: '删除',
          danger: true
        });
        if (!ok) return;
        try {
          await api('DELETE', `/api/admin/users/${u.id}`);
          await refresh();
        } catch (ex) { toast(ex.message, true); }
      };
    });
  }

  const create = $('#u-add');
  create.onclick = async () => {
    const username = $('#u-name').value.trim();
    const password = $('#u-pass').value;
    if (!username || !password) return toast('请填写用户名和密码', true);
    create.disabled = true;
    try {
      await api('POST', '/api/admin/users', { username, password });
      if (!list.isConnected) return;
      $('#u-name').value = ''; $('#u-pass').value = '';
      await refresh();
      toast('用户已创建');
    } catch (ex) { toast(ex.message, true); } finally { create.disabled = false; }
  };

  refresh().catch((ex) => toast(ex.message, true));
}

/* ==================== 内置小窗口 ==================== */

function openWidget(url, title) {
  openModal(title || '小窗口', `
    <div class="widget-frame-wrap">
      <iframe id="widget-frame" src="${esc(url)}" referrerpolicy="no-referrer"></iframe>
    </div>
    <div class="widget-actions">
      <button class="btn" id="w-open">${lucideIco('external-link', 'xs')} 新标签页打开</button>
      <button class="btn" id="w-refresh">${lucideIco('refresh-cw', 'xs')} 刷新</button>
      <span class="hint">部分网站禁止被嵌入，无法显示时请用新标签页打开</span>
    </div>`, { wide: true });
  $('#w-open').onclick = () => window.open(url, '_blank', 'noopener,noreferrer');
  $('#w-refresh').onclick = () => { $('#widget-frame').src = url; };
}
