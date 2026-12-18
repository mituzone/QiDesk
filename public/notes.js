'use strict';

// 便签正文与日程由服务端保存。窗口布局、音量和已确认的提醒仅属于当前浏览器和账号。
function createNotesDesk() {
  const S = NoteSchedule;
  const windows = new Map();
  const root = $('#note-windows');
  const alarms = $('#note-alarms');
  const key = suffix => `nav-notes-${suffix}:${state.user.id}`;
  const get = (k, fallback) => {
    try { return JSON.parse(localStorage.getItem(key(k))) ?? fallback; } catch { return fallback; }
  };
  function put(k, value) {
    try { localStorage.setItem(key(k), JSON.stringify(value)); } catch { /* 无存储权限时保留内存状态 */ }
  }
  const ico = (name, size = 'sm') => lucideIco(name, size);
  const iconButton = (action, name, title) => `<button type="button" data-act="${action}" class="icon-btn" title="${esc(title)}" aria-label="${esc(title)}">${ico(name)}</button>`;
  const find = id => state.notes.find(n => n.id === id);
  const shortTime = ts => new Date(ts).toTimeString().slice(0, 5);
  const dateLabel = ts => {
    const d = new Date(ts);
    const year = d.getFullYear() === new Date().getFullYear() ? '' : d.getFullYear() + '年';
    return `${year}${d.getMonth()+1}月${d.getDate()}日 ${shortTime(ts)}`;
  };
  let layout, center, agenda = false, volume, editing = null, syncing = false, creating = false;
  const writer = createNoteWriter(async (id, payload) => {
    const options = document.hidden && new Blob([JSON.stringify(payload)]).size < 64000 ? { keepalive: true } : {};
    return (await api('PUT', `/api/notes/${id}`, payload, options)).note;
  }, status);

  function status(n) {
    const el = windows.get(n.id);
    if (!el) return;
    const label = el.querySelector('.note-status');
    label.textContent = n.error || (n.dirty ? (n.pending ? '保存中…' : '等待保存…') : `已保存 ${shortTime(n.updated_at)}`);
    label.title = label.textContent;
    label.classList.toggle('err', !!n.error);
    const retry = el.querySelector('[data-act=retry]');
    retry.hidden = !n.error;
    retry.textContent = n.conflict ? '另存副本' : '重试';
    el.classList.toggle('save-failed', !!n.error);
  }
  async function saveAll() {
    await Promise.all(state.notes.map(writer.flush));
    const failed = state.notes.find(n => n.dirty);
    if (!failed) return true;
    openWindow(failed);
    toast('有便签尚未保存，请先重试或另存副本', true);
    return false;
  }
  async function retry(n) {
    if (!n.conflict) return writer.flush(n);
    const el = windows.get(n.id);
    el.inert = true;
    try {
      const { note } = await api('POST', '/api/notes', { title: `副本 · ${n.title}`, content: n.content, schedule: n.schedule });
      const remote = n.conflict.remote;
      state.notes.splice(state.notes.indexOf(n), 1, ...(remote ? [remote, note] : [note]));
      layout[note.id] = { ...layout[n.id] };
      removeWindow(n, !remote);
      openWindow(note);
      refresh();
      toast('已另存副本，未覆盖其他设备的修改');
    } catch (ex) { toast(ex.message, true); }
    finally { el.inert = false; }
  }
  async function create(title, schedule = null) {
    if (creating) return;
    creating = true;
    try {
      const { note } = await api('POST', '/api/notes', { title, schedule });
      state.notes.push(note);
      return note;
    } finally { creating = false; }
  }
  async function add() {
    try {
      const n = await create();
      if (!n) return;
      leaveCenter();
      openWindow(n);
      refresh();
    } catch (ex) { toast(ex.message, true); }
  }
  function rename(n) {
    editing = n;
    const { body, close } = openLayer('重命名便签', `
      <form>
        <label>便签标题<input name="titleText" maxlength="30" value="${esc(n.title)}" required></label>
        <label class="checkbox"><input type="checkbox" name="follow" ${n.auto_title ? 'checked' : ''}>跟随正文首行</label>
        <div class="modal-actions"><button type="button" id="layer-cancel" class="btn">取消</button>
          <button type="submit" class="btn primary">保存</button></div>
      </form>`);
    const form = body.querySelector('form');
    const { titleText, follow } = form.elements;
    const finish = () => { editing = null; close(); };
    body.querySelector('#layer-cancel').onclick = finish;
    titleText.oninput = () => { follow.checked = false; };
    follow.onchange = () => {
      if (follow.checked) titleText.value = noteTitleFromContent(n.content);
      else titleText.select();
    };
    form.onsubmit = e => {
      e.preventDefault();
      const title = titleText.value.trim(), auto_title = follow.checked;
      if (!title) return titleText.focus();
      finish();
      if (title !== n.title || auto_title !== n.auto_title) change(n, { title, auto_title });
    };
    titleText.focus(); titleText.select();
  }
  async function change(n, fields) {
    writer.edit(n, fields);
    renderStrip(n);
    const ok = await writer.flush(n);
    if (!ok) { leaveCenter(); openWindow(n); toast('保存失败，请在便签中重试或另存副本', true); }
    refresh();
    return ok;
  }
  async function discard(n) {
    editing = n;
    try {
      if (!await uiConfirm({ title: '删除便签', message: `确认删除「${n.title}」及其日程？此操作无法撤销。`, okText: '删除', danger: true })) return;
      if (!await writer.flush(n)) return toast('请先处理未保存的内容', true);
      const el = windows.get(n.id);
      if (el) el.inert = true;
      await api('DELETE', `/api/notes/${n.id}`, { updated_at: n.updated_at });
      state.notes = state.notes.filter(item => item !== n);
      removeWindow(n, true);
      refresh();
    } catch (ex) { toast(ex.message, true); }
    finally { editing = null; const el = windows.get(n.id); if (el) el.inert = false; }
  }

  // 每个窗口保留自己的尺寸和位置。屏幕临时变小时只收进可见区域，不覆盖原有坐标。
  const limit = (v, min, max) => Math.min(max, Math.max(min, v));
  function initialBox() {
    const w = Math.min(350, innerWidth - 16), h = Math.min(325, innerHeight - 85);
    const cols = Math.max(1, Math.floor((innerWidth - 12) / (w + 14)));
    const rows = Math.max(1, Math.floor((innerHeight - 88) / (h + 14)));
    const boxes = [...windows.values()].map(el => el.getBoundingClientRect());
    let x, y;
    for (let i = 0; i < cols * rows; i++) {
      x = Math.max(8, innerWidth - 22 - w - (i % cols) * (w + 14));
      y = Math.max(8, innerHeight - 34 - h - Math.floor(i / cols) * (h + 14));
      if (!boxes.some(b => x < b.right && x+w > b.left && y < b.bottom && y+h > b.top)) return { x, y, w, h };
    }
    return { x: Math.max(8, innerWidth - w - 20 - 20 * (boxes.length % 5)), y: 84 + 38 * (boxes.length % 5), w, h };
  }
  function position(id) {
    const box = layout[id], el = windows.get(id);
    const w = limit(box.w, 276, innerWidth - 16);
    const h = box.collapsed ? 46 : limit(box.h, 204, innerHeight - 16);
    Object.assign(el.style, {
      width: `${w}px`, height: `${h}px`, left: `${limit(box.x, 8, innerWidth - w - 8)}px`,
      top: `${limit(box.y, 8, innerHeight - h - 8)}px`
    });
    el.classList.toggle('pinned', !!box.pinned);
    el.classList.toggle('collapsed', !!box.collapsed);
    const pin = el.querySelector('[data-act=pin]'), min = el.querySelector('[data-act=min]');
    pin.setAttribute('aria-pressed', String(!!box.pinned));
    pin.title = box.pinned ? '取消固定位置' : '固定位置';
    pin.setAttribute('aria-label', pin.title);
    min.title = box.collapsed ? '展开便签' : '最小化便签';
    min.setAttribute('aria-label', min.title);
    min.innerHTML = ico(box.collapsed ? 'maximize-2' : 'minus');
  }
  function front(id) {
    const el = windows.get(id);
    if (el.classList.contains('front')) return;
    root.querySelector('.front')?.classList.remove('front');
    el.classList.add('front');
    el.style.zIndex = String(Math.max(0, ...[...windows.values()].map(w => +w.style.zIndex)) + 1);
    layout[id].order = +el.style.zIndex;
    put('windows', layout);
  }
  function bindMove(handle, id, resize) {
    handle.onpointerdown = e => {
      const box = layout[id];
      if (box.pinned || e.button !== 0 || e.target.closest('button') || !e.isPrimary) return;
      e.preventDefault();
      const rect = windows.get(id).getBoundingClientRect();
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove = ev => {
        const dx = ev.clientX - e.clientX, dy = ev.clientY - e.clientY;
        if (resize) {
          box.w = limit(rect.width + dx, 276, innerWidth - rect.left - 8);
          box.h = limit(rect.height + dy, 204, innerHeight - rect.top - 8);
        } else {
          box.x = limit(rect.left + dx, 8, innerWidth - rect.width - 8);
          box.y = limit(rect.top + dy, 8, innerHeight - rect.height - 8);
        }
        position(id);
      };
      handle.onlostpointercapture = () => { handle.onpointermove = null; put('windows', layout); };
    };
  }
  function removeWindow(n, forget = false) {
    windows.get(n.id)?.remove();
    windows.delete(n.id);
    if (forget) delete layout[n.id];
    else if (layout[n.id]) layout[n.id].open = false;
    put('windows', layout);
    badge();
  }
  function renderName(el, n) {
    const label = el.querySelector('.note-name');
    label.textContent = n.title;
    label.title = `${n.title} · 双击重命名`;
    el.setAttribute('aria-label', `便签：${n.title}`);
  }
  function renderStrip(n) {
    const el = windows.get(n.id);
    if (!el) return;
    renderName(el, n);
    el.querySelector('textarea').placeholder = n.auto_title ? '首行作为标题，换行开始记录…' : '写下想法或待办…';
    const s = n.schedule, strip = el.querySelector('.note-strip');
    strip.hidden = !s;
    if (!s) return;
    strip.classList.toggle('done', s.done);
    strip.classList.toggle('overdue', !s.done && s.due < Date.now());
    strip.innerHTML = `${doneButton(s)}${levelTag(s)}<button data-act="schedule" title="编辑日程">${s.done ? '已完成 · ' : ''}${dateLabel(s.due)}${s.snooze ? ' · 稍后 ' + shortTime(s.snooze) : ''}</button>${ico(s.lead == null || s.done ? 'bell-off' : 'bell', 'xs')}`;
  }
  function levelTag(s) {
    return !s || s.done ? '' : `<span class="note-level" data-level="${s.level || 'normal'}">${S.level(s).name}</span>`;
  }
  function doneButton(s) {
    return iconButton('done', s.done ? 'circle-check' : 'circle', s.done ? '重新打开日程' : '标记完成');
  }
  function toggleDone(n) {
    return change(n, { schedule: { ...n.schedule, done: !n.schedule.done, snooze: null } });
  }
  async function windowAction(n, action) {
    const id = n.id, box = layout[id];
    if (action === 'new') return add();
    if (action === 'rename') return rename(n);
    if (action === 'schedule') return scheduleForm(n);
    if (action === 'done') return toggleDone(n);
    if (action === 'delete') return discard(n);
    if (action === 'retry') return retry(n);
    if (action === 'close') {
      if (await writer.flush(n) && !n.dirty) removeWindow(n);
      else toast('请先保存便签再关闭', true);
      return;
    }
    if (action === 'pin') box.pinned = !box.pinned;
    else if (action === 'min') box.collapsed = !box.collapsed;
    else return;
    position(id); put('windows', layout);
  }

  function contextMenu(target) {
    const n = find(Number(target.dataset.id));
    if (!n) return;
    const floating = target.classList.contains('note-window');
    const box = layout[n.id];
    const items = [];
    if (floating) {
      items.push(
        menuAction(box.pinned ? 'pin-off' : 'pin', box.pinned ? '取消固定位置' : '固定位置', () => windowAction(n, 'pin')),
        menuAction(box.collapsed ? 'maximize-2' : 'minus', box.collapsed ? '展开便签' : '最小化便签', () => windowAction(n, 'min')),
        menuAction('x', '关闭浮窗', () => windowAction(n, 'close'))
      );
    } else {
      items.push(menuAction('square-arrow-out-up-right', '打开浮窗', () => { leaveCenter(); openWindow(n); }));
    }
    items.push(null, menuAction('pencil', '重命名便签', () => rename(n)),
      menuAction('calendar-clock', n.schedule ? '编辑日程' : '设置日程', () => scheduleForm(n)));
    if (n.schedule) items.push(menuAction(n.schedule.done ? 'undo-2' : 'check', n.schedule.done ? '标为未完成' : '标记完成', () => toggleDone(n)));
    items.push(null, menuAction('trash-2', '删除便签', () => discard(n), true));
    return { title: n.title, items, anchor: target };
  }

  function openWindow(n, restoring = false) {
    const id = n.id;
    if (!layout[id]) layout[id] = initialBox();
    const box = layout[id];
    box.open = true;
    if (!restoring) box.collapsed = false;
    if (!windows.has(id)) {
      const el = document.createElement('section');
      el.className = 'note-window';
      el.dataset.id = id;
      el.innerHTML = `<div class="note-head">
          ${ico('grip-vertical', 'xs')}<span class="note-name" title="双击重命名"></span>
          ${iconButton('rename','pencil','重命名便签')}${iconButton('pin','pin','固定位置')}
          ${iconButton('min','minus','最小化便签')}${iconButton('close','x','关闭浮窗')}
        </div>
        <div class="note-strip" hidden></div>
        <textarea aria-label="便签内容" placeholder="写下想法或待办…" spellcheck="false"></textarea>
        <div class="note-foot"><span class="note-status" role="status"></span><button data-act="retry" hidden>重试</button>
          <button data-act="schedule">${ico('calendar-clock','xs')}日程</button>
          ${iconButton('new','plus','新建独立便签')}${iconButton('delete','trash-2','删除便签')}
        </div><div class="note-resize" title="拖动调整大小"></div>`;
      windows.set(id, el);
      root.appendChild(el);
      const editor = el.querySelector('textarea');
      editor.value = n.content;
      editor.oninput = () => {
        const previous = n.title;
        writer.edit(n, { content: editor.value });
        if (previous !== n.title) renderName(el, n);
        clearTimeout(n.timer);
        n.timer = setTimeout(() => writer.flush(n), 600);
      };
      editor.onblur = () => writer.flush(n);
      el.addEventListener('pointerdown', () => front(id), true);
      el.onfocusin = () => front(id);
      bindMove(el.querySelector('.note-head'), id, false);
      bindMove(el.querySelector('.note-resize'), id, true);
      el.querySelector('.note-name').ondblclick = () => rename(n);
      el.onclick = e => windowAction(n, e.target.closest('button')?.dataset.act);
      status(n);
      renderStrip(n);
    }
    position(id);
    front(id);
    if (!restoring) windows.get(id).querySelector('textarea').focus({ preventScroll: true });
    put('windows', layout);
    badge();
  }

  // 便签中心：选择已打开的便签时只置前，不复制编辑器或重置输入光标。
  function badge() {
    const count = state.notes.length;
    const badge = $('#notes-badge');
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.classList.toggle('hidden', !count);
    $('#btn-notes').classList.toggle('active', windows.size > 0);
    $('#btn-notes').setAttribute('aria-label', `便签与日程（${count} 条）`);
  }
  function leaveCenter() {
    if (center?.isConnected) closeModal();
    center = null;
  }
  function refresh() {
    badge();
    renderList();
    checkAlarms();
  }
  function renderList() {
    if (!center?.isConnected) return;
    const list = center.querySelector('.desk-list');
    const q = center.querySelector('input').value.trim().toLowerCase();
    const notes = state.notes.filter(n => !q || `${n.title} ${n.content}`.toLowerCase().includes(q));
    const plans = notes.filter(n => n.schedule).sort((a,b) => a.schedule.due - b.schedule.due);
    const now = Date.now();
    const row = n => {
      const s = n.schedule;
      const mark = layout[n.id]?.pinned ? 'pin' : windows.has(n.id) ? 'panel-right-open' : 'sticky-note';
      const preview = n.auto_title ? n.content.trimStart().replace(/^[^\r\n\u2028\u2029]*/, '') : n.content;
      const detail = agenda ? `${dateLabel(s.due)} · ${reminderLabel(s)}` : (preview.trim().split(/[\r\n\u2028\u2029]/, 1)[0] || `更新于 ${dateLabel(n.updated_at)}`);
      return `<div class="desk-row${s?.done ? ' done' : ''}" data-id="${n.id}">
        ${agenda ? doneButton(s) : `<span class="desk-symbol${windows.has(n.id) ? ' opened' : ''}">${ico(mark)}</span>`}
        <button class="desk-item" data-act="open" title="打开独立浮窗"><strong>${esc(n.title)}</strong><small>${esc(detail)}</small></button>
        ${s ? levelTag(s) : windows.has(n.id) ? '<small class="opened-label">已打开</small>' : ''}
        ${iconButton('schedule', s ? 'calendar-clock' : 'calendar-days', s ? '编辑日程' : '设置日程')}
        ${iconButton('open','square-arrow-out-up-right','打开浮窗')}</div>`;
    };
    center.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', String((b.dataset.tab === 'agenda') === agenda)));
    center.querySelector('[data-count=notes]').textContent = state.notes.length;
    center.querySelector('[data-count=agenda]').textContent = state.notes.filter(n => n.schedule && !n.schedule.done).length;
    center.querySelector('[data-act=create] span:last-child').textContent = agenda ? '新建日程' : '新建便签';
    if (agenda) {
      list.innerHTML = ['已过期','今天','明天','之后','已完成'].map(group => {
        const items = plans.filter(n => S.bucket(n.schedule, now) === group);
        return items.length ? `<h3 class="${group === '已过期' ? 'err' : ''}">${group} · ${items.length}</h3>${items.map(row).join('')}` : '';
      }).join('');
    } else list.innerHTML = notes.map(row).join('');
    if (!list.childElementCount) list.innerHTML = `<div class="desk-empty">${ico(agenda ? 'calendar-days' : 'sticky-note', 'lg')}<p>${q ? '没有匹配的内容' : agenda ? '还没有日程，点击上方「新建日程」' : '新建一张便签，或切换到日程'}</p></div>`;
  }
  function showCenter() {
    center = openModal('便签与日程', `
      <div class="desk-tools">
        <div class="desk-tabs"><button data-tab="notes">便签 <span data-count="notes"></span></button><button data-tab="agenda">日程 <span data-count="agenda"></span></button></div>
        <button class="btn primary" data-act="create">${ico('plus','sm')}<span>新建便签</span></button>
      </div>
      <input aria-label="搜索便签与日程" placeholder="搜索标题或正文…" autocomplete="off">
      <div class="desk-list"></div>
      <div class="desk-sound">${ico('volume-2')}<label for="alarm-vol">提醒音量</label>
        <input type="range" min="0" max="100" id="alarm-vol" value="${volume}"><output>${volume}%</output>
        <button class="btn" data-act="test">试听</button></div>
      <p class="desk-hint">日程提醒需要保持面板打开。点击试听可启用当前页面的声音。</p>`);
    center.classList.add('notes-center');
    center.querySelector('input').oninput = renderList;
    const slider = center.querySelector('#alarm-vol');
    slider.oninput = () => {
      volume = Number(slider.value);
      slider.style.setProperty('--fill', volume + '%');
      center.querySelector('output').textContent = volume + '%';
      put('volume', volume);
    };
    slider.oninput();
    center.onclick = e => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.tab) { agenda = b.dataset.tab === 'agenda'; renderList(); return; }
      const n = find(Number(b.closest('.desk-row')?.dataset.id));
      switch (b.dataset.act) {
        case 'test': return sound('chime', true);
        case 'create': return agenda ? scheduleForm(null) : add();
        case 'schedule': return scheduleForm(n);
        case 'open': leaveCenter(); openWindow(n); break;
        case 'done': return toggleDone(n);
      }
    };
    renderList();
    sync();
  }

  function leadLabel(m) {
    if (m == null) return '不提醒';
    if (m === 0) return '准时提醒';
    return m === 1440 ? '提前 1 天' : m === 60 ? '提前 1 小时' : `提前 ${m} 分钟`;
  }
  function reminderLabel(s) {
    if (s.done) return '已完成';
    if (s.snooze) return `稍后提醒 ${dateLabel(s.snooze)}`;
    return leadLabel(s.lead) + (s.lead === null ? '' : ` · ${S.tones[s.tone]}`);
  }
  function scheduleForm(n) {
    const plan = n?.schedule;
    editing = n;
    const { body, close } = openLayer(plan ? '编辑日程' : n ? '设置日程' : '新建日程', `
      <form class="plan-form">
        <label>标题<input name="subject" maxlength="30" required placeholder="例如：小组周会" value="${esc(n?.title || '')}"></label>
        <label>日程时间<input name="due" type="datetime-local" required value="${S.inputValue(plan?.due || Date.now()+30*60000)}"></label>
        <div class="plan-shortcuts"><button type="button" data-offset="1">1 分钟后</button><button type="button" data-offset="30">30 分钟后</button><button type="button" data-offset="tomorrow">明早 9 点</button></div>
        <fieldset class="level-picker"><legend>提示等级</legend><div>${Object.entries(S.levels).map(([value, level]) =>
          `<label data-level="${value}"><input type="radio" name="level" value="${value}" ${value === (plan?.level || 'normal') ? 'checked' : ''}><span>${level.name}</span></label>`).join('')}</div>
          <p class="desk-hint" aria-live="polite"></p></fieldset>
        <label>提醒时间<select name="lead">${[...S.leads, null].map(m=>`<option value="${m ?? ''}">${leadLabel(m)}</option>`).join('')}</select></label>
        <div class="plan-tone"><label>提示音<select name="tone">${Object.entries(S.tones).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label><button type="button" class="btn" data-act="test">${ico('volume-2','xs')}试听</button></div>
        <p class="desk-hint">使用设备本地时间。关闭便签仍会提醒，关闭面板后将在下次打开时补提醒。</p>
        <div class="error" role="alert"></div>
        <div class="modal-actions">${plan ? '<button type="button" class="btn danger" data-act="remove">移除日程</button>' : ''}
          <button type="button" id="layer-cancel" class="btn">取消</button><button class="btn primary" type="submit">保存日程</button></div>
      </form>`);
    const form = body.querySelector('form');
    const { subject, due, lead, tone, level } = form.elements;
    // datetime-local 只显示分钟。快捷设置需要保留秒数，否则在 xx:59 点「1 分钟后」会立刻到期。
    let exactDue = plan?.due;
    due.oninput = () => { exactDue = null; };
    const preview = body.querySelector('[data-act=test]');
    const error = body.querySelector('.error');
    const finish = () => { editing = null; close(); };
    const cancel = body.querySelector('#layer-cancel');
    cancel.onclick = finish;
    lead.value = plan ? String(plan.lead ?? '') : '0';
    tone.value = plan?.tone || 'chime';
    const updateHint = () => {
      tone.disabled = !lead.value;
      preview.disabled = tone.disabled || tone.value === 'silent';
      const { times, interval } = S.levels[level.value];
      form.querySelector('.level-picker p').textContent = tone.disabled ? '只列入日程，不发送提醒。'
        : tone.value === 'silent' || !volume ? '仅显示提醒卡片，不播放声音。'
        : times === 1 ? '到提醒时间响 1 次。' : `未处理时每 ${interval} 秒响 1 次，最多 ${times} 次。`;
    };
    form.onchange = updateHint;
    updateHint();
    preview.onclick = () => sound(tone.value, true);
    for (const b of form.querySelectorAll('[data-offset]')) b.onclick = () => {
      const d = new Date();
      if (b.dataset.offset === 'tomorrow') { d.setDate(d.getDate()+1); d.setHours(9,0,0,0); }
      else d.setTime(d.getTime() + Number(b.dataset.offset) * 60000);
      exactDue = +d;
      due.value = S.inputValue(+d);
      lead.value = '0'; updateHint();
    };
    if (plan) form.querySelector('[data-act=remove]').onclick = () => { finish(); change(n, { schedule: null }); };
    form.onsubmit = async e => {
      e.preventDefault();
      const title = subject.value.trim(), ts = exactDue ?? new Date(due.value).getTime();
      if (!title) { error.textContent = '请输入日程标题'; return; }
      if (!Number.isFinite(ts) || S.inputValue(ts) !== due.value) { error.textContent = '请选择有效的本地时间'; return; }
      const minutes = lead.value === '' ? null : Number(lead.value);
      const unchanged = plan && ts === plan.due && minutes === plan.lead;
      const schedule = { due: ts, lead: minutes, tone: tone.value, level: level.value, done: !!(unchanged && plan.done), snooze: unchanged ? plan.snooze : null };
      if (!unchanged && ts <= Date.now()) { error.textContent = '请选择未来的日程时间'; return; }
      if (!unchanged && minutes !== null && S.alarm(schedule) <= Date.now()) { error.textContent = '提醒时间已过，请缩短提前量'; return; }
      if (n) { finish(); if (await change(n, { title, schedule, auto_title: n.auto_title && title === n.title })) toast('日程已保存'); return; }
      cancel.disabled = form.querySelector('[type=submit]').disabled = true;
      try {
        const note = await create(title, schedule);
        if (!note) return;
        finish(); refresh(); toast('日程已添加');
      } catch (ex) { error.textContent = ex.message; }
      finally { cancel.disabled = form.querySelector('[type=submit]').disabled = false; }
    };
    if (!n) subject.focus();
  }

  // Web Audio 合成短提示音，不需要外部音频资源。浏览器禁止播放时仍保留站内提醒。
  let audio;
  function unlock() {
    try {
      if (!audio || audio.state === 'closed') audio = new AudioContext();
      if (audio.state === 'suspended') return audio.resume().catch(() => {});
    } catch { /* 不支持音频 */ }
  }
  async function sound(tone, preview = false) {
    if (!volume || tone === 'silent') { if (preview) toast('已静音，请调高提醒音量'); return; }
    if (preview) await unlock();
    if (audio?.state !== 'running') {
      toast('声音未启用，请在便签与日程中点击试听', true);
      return;
    }
    const notes = { chime: [784,1046,1318], piano: [523,659,784,1046], pulse: [880,880] }[tone];
    notes.forEach((hz,i) => {
      const osc = audio.createOscillator(), gain = audio.createGain();
      const at = audio.currentTime + .03 + i * .17;
      osc.frequency.value = hz;
      osc.type = tone === 'piano' ? 'triangle' : 'sine';
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(volume * .0017, at + .014);
      gain.gain.exponentialRampToValueAtTime(.0001, at + (tone === 'pulse' ? .16 : .65));
      osc.connect(gain).connect(audio.destination);
      osc.start(at); osc.stop(at + .7);
    });
  }
  const notices = new Map();
  let receipts = {}, minute = -1;
  function checkAlarms() {
    const now = Date.now();
    if (minute !== Math.floor(now / 60000)) {
      minute = Math.floor(now / 60000);
      renderList();
      for (const n of state.notes) if (n.schedule) renderStrip(n);
    }
    for (const [id, el] of notices) {
      const n = find(id);
      if (!n || S.alarm(n.schedule) !== Number(el.dataset.at) || receipts[id]?.dismissed) {
        el.remove(); notices.delete(id);
      } else if (el.querySelector('strong').textContent !== n.title) el.querySelector('strong').textContent = n.title;
    }
    let play, changed = false;
    for (const n of state.notes) {
      const s = n.schedule, at = S.alarm(s);
      if (at == null || at > now || n.conflict) continue;
      const last = receipts[n.id];
      if (last?.at === at && last.dismissed) continue;
      const ring = S.nextRing(s, last, now);
      if (ring) {
        receipts[n.id] = ring; changed = true;
        if (s.tone !== 'silent' && (!play || S.level(s).times > S.level(play).times)) play = s;
      }
      const level = S.level(s);
      let el = notices.get(n.id);
      if (!el) {
        el = document.createElement('section');
        el.className = 'note-alarm'; el.dataset.at = at;
        el.innerHTML = `<div>${ico('bell-ring')}<b></b><span class="ring-count"></span>${iconButton('dismiss','x','关闭本次提醒')}</div>
          <strong>${esc(n.title)}</strong><small>${dateLabel(s.due)}</small>
          <div><button data-act="later">5 分钟后提醒</button><button data-act="done">${ico('check','xs')}完成</button></div>`;
        el.onclick = e => {
          const action = e.target.closest('button')?.dataset.act;
          if (!action) return;
          if (action === 'dismiss') {
            receipts[n.id] = { at, dismissed: true }; put('alarms', receipts); checkAlarms();
          } else if (action === 'done') toggleDone(n);
          else change(n, { schedule: { ...n.schedule, snooze: Date.now()+300000 } });
        };
        notices.set(n.id, el);
        const next = [...alarms.children].find(a => S.levels[a.dataset.level].times < level.times);
        alarms.insertBefore(el, next || null);
      }
      if (el.dataset.level !== (s.level || 'normal')) {
        el.dataset.level = s.level || 'normal';
        el.querySelector('b').textContent = level.name + ' · 日程提醒';
      }
      const count = receipts[n.id].count || 1;
      const text = s.tone === 'silent' || !volume ? '静音' : level.times === 1 ? '' : Math.min(count, level.times) + ' / ' + level.times;
      const counter = el.querySelector('.ring-count');
      if (counter.textContent !== text) counter.textContent = text;
    }
    if (changed) put('alarms', receipts);
    if (play) sound(play.tone);
  }

  // 只轮询版本，发生差异时才取全文；网络失败、保存中或正在编辑的窗口都不会被覆盖。
  async function sync() {
    if (syncing || creating || editing || state.notes.some(n => n.pending)) return;
    syncing = true;
    try {
      const { versions, userId } = await api('GET', '/api/notes?versions=1');
      if (userId !== state.user.id || !versions) return;
      if (versions.length === state.notes.length && versions.every(v => find(v.id)?.updated_at === v.updated_at)) return;
      const snapshot = new Map(state.notes.map(n => [n.id, n.updated_at]));
      const result = await api('GET', '/api/notes');
      if (result.userId !== state.user.id || creating || editing) return;
      const locked = n => n.pending || n.dirty || n.updated_at !== snapshot.get(n.id);
      for (const n of state.notes.slice()) {
        if (locked(n)) continue;
        const remote = result.notes.find(row => row.id === n.id);
        if (!remote) {
          removeWindow(n, true);
          state.notes.splice(state.notes.indexOf(n), 1);
        } else if (remote.updated_at > n.updated_at) {
          Object.assign(n, remote);
          const editor = windows.get(n.id)?.querySelector('textarea');
          if (editor && editor.value !== n.content) editor.value = n.content;
          renderStrip(n); status(n);
        }
      }
      for (const n of result.notes) if (!find(n.id) && !snapshot.has(n.id)) state.notes.push(n);
      refresh();
    } catch { /* 离线仍使用本地已加载的日程 */ }
    finally { syncing = false; }
  }
  function init() {
    layout = get('windows', null);
    if (!layout || typeof layout !== 'object' || Array.isArray(layout)) {
      layout = {};
      const old = get('ui', {});
      if (old.visible && find(old.activeId)) layout[old.activeId] = { ...old, open: true };
    }
    receipts = get('alarms', {});
    volume = limit(Number(get('volume', 60)), 0, 100);
    for (const id of Object.keys(layout)) {
      const box = layout[id];
      if (!find(+id) || !box || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) delete layout[id];
    }
    for (const id of Object.keys(receipts)) if (!find(+id)) delete receipts[id];
    const visible = state.notes.filter(n => layout[n.id]?.open);
    visible.sort((a,b) => layout[a.id].order - layout[b.id].order).forEach(n => openWindow(n, true));
    $('#btn-notes').onclick = showCenter;
    window.addEventListener('resize', () => windows.forEach((_,id) => position(id)));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) state.notes.forEach(writer.flush);
      else sync().finally(checkAlarms);
    });
    window.addEventListener('beforeunload', e => {
      if (!state.notes.some(n => n.dirty)) return;
      state.notes.forEach(writer.flush);
      e.preventDefault(); e.returnValue = true;
    });
    window.addEventListener('storage', e => {
      if (e.key === key('alarms')) { receipts = get('alarms', receipts); checkAlarms(); }
    });
    const activate = () => {
      if (audio?.state !== 'running' && (state.notes.some(n => n.schedule) || center?.isConnected || $('.plan-form'))) unlock();
    };
    document.addEventListener('click', activate);
    document.addEventListener('keydown', activate);
    setInterval(sync, 30000);
    setInterval(checkAlarms, 1000);
    refresh();
  }
  return { init, saveAll, contextMenu, add, addSchedule: () => scheduleForm(null) };
}
