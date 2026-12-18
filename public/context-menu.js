'use strict';

function menuAction(icon, label, run, danger = false) {
  return { icon, label, run, danger };
}

async function copyAddress(url) {
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    // 局域网的 HTTP 页面通常没有 Clipboard API。
    const field = document.createElement('textarea');
    field.value = url;
    field.readOnly = true;
    field.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(field);
    field.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* 下方提供手动复制 */ }
    field.remove();
    if (!copied) {
      const { body, close } = openLayer('复制地址', `
        <label>浏览器未允许自动复制，请手动复制<input readonly></label>
        <div class="modal-actions"><button class="btn primary" id="layer-cancel">关闭</button></div>`);
      body.querySelector('input').value = url;
      body.querySelector('input').select();
      body.querySelector('#layer-cancel').onclick = close;
      return;
    }
  }
  toast('地址已复制');
}

function cardMenu(anchor) {
  const card = state.items.find(it => it.id === Number(anchor.dataset.id));
  if (!card) return;
  const { url, alternate, fallback } = cardAddresses(card, state.netMode);
  const network = fallback || (state.netMode === 'inner' ? '内网' : '外网');
  const other = network === '内网' ? '外网' : '内网';
  const open = address => window.open(address, '_blank', 'noopener,noreferrer');
  const items = [];
  if (url) {
    items.push(menuAction('external-link', '新标签页打开', () => open(url)),
      menuAction('panels-top-left', '小窗口打开', () => openWidget(url, card.title)));
    if (alternate) items.push(menuAction(other === '内网' ? 'house' : 'globe', `用${other}地址打开`, () => open(alternate)));
    items.push(menuAction('link', `复制${network}地址`, () => copyAddress(url)));
    if (alternate) items.push(menuAction('link', `复制${other}地址`, () => copyAddress(alternate)));
    items.push(null);
  }
  items.push(menuAction('pencil', '编辑卡片', () => openCardModal(card)),
    menuAction('copy', '创建副本', () => openCardModal({ ...card, id: null })));

  const reorder = async (index, message) => {
    await moveItem(card.id, card.group_id, index);
    renderCards();
    toast(message);
  };
  const destinations = state.groups.filter(g => g.id !== card.group_id).map(g =>
    menuAction(groupIcon(g.name), g.name, () => moveToGroup(card.id, g.id)));
  if (destinations.length) items.push({ icon: 'folder-input', label: '移动到分组', children: destinations });
  // 排序按完整分组计算，不使用筛选结果中的相对位置。
  const siblings = state.items.filter(it => it.group_id === card.group_id);
  if (siblings[0] !== card) items.push(menuAction('arrow-up-to-line', '移到组内首位', () => reorder(0, '已移到组内首位')));
  if (siblings.at(-1) !== card) items.push(menuAction('arrow-down-to-line', '移到组内末尾', () => reorder(siblings.length - 1, '已移到组内末尾')));
  items.push(null, menuAction('trash-2', '删除卡片', () => deleteCard(card), true));
  return { title: url ? `${card.title} · ${network}` : card.title, items, anchor };
}

function groupMenu(anchor) {
  const id = Number(anchor.dataset.id || anchor.closest('.group-section')?.dataset.groupId);
  const index = state.groups.findIndex(g => g.id === id);
  const group = state.groups[index];
  if (!group) return;
  const shift = delta => {
    const ids = state.groups.map(g => g.id);
    ids.splice(index, 1);
    ids.splice(index + delta, 0, id);
    return reorderGroups(ids);
  };
  const items = [];
  if (!anchor.matches('.group-row')) {
    items.push(menuAction('plus', '添加导航到此分组', () => openCardModal(null, id)));
    const fold = $(`.group-section[data-group-id="${id}"] .group-fold`);
    if (fold) {
      const expanded = fold.getAttribute('aria-expanded') === 'true';
      items.push(menuAction(expanded ? 'chevron-up' : 'chevron-down', expanded ? '收起分组' : '展开分组', () => fold.click()));
    }
    items.push(null, menuAction('folder-plus', '新建分组', newGroup));
  }
  items.push(menuAction('pencil', '重命名分组', () => renameGroup(group)));
  if (index > 0) items.push(menuAction('arrow-up', '上移分组', () => shift(-1)));
  if (index < state.groups.length - 1) items.push(menuAction('arrow-down', '下移分组', () => shift(1)));
  items.push(null, menuAction('trash-2', '删除分组', () => deleteGroup(group), true));
  return { title: group.name, items, anchor };
}

function workspaceMenu(target) {
  const id = Number(target.closest('.group-section')?.dataset.groupId) || state.currentGroupId;
  const group = state.groups.find(g => g.id === id);
  const items = [
    menuAction('plus', '添加导航', () => openCardModal(null, id)),
    menuAction('folder-plus', '新建分组', newGroup),
    menuAction('sliders-horizontal', '分组管理', openGroupModal), null,
    menuAction('sticky-note', '新建便签', notesDesk.add),
    menuAction('calendar-plus', '新建日程', notesDesk.addSchedule), null
  ];
  const folds = [...document.querySelectorAll('.group-fold')];
  if (folds.length > 1) {
    const expand = folds.some(b => b.getAttribute('aria-expanded') === 'false');
    items.push(menuAction(expand ? 'chevrons-down' : 'chevrons-up', expand ? '展开全部分组' : '收起全部分组', () => {
      for (const b of folds) if (b.getAttribute('aria-expanded') !== String(expand)) b.click();
    }));
  }
  if (state.search) items.push(menuAction('search', '清空筛选', clearFilter));
  const light = document.body.classList.contains('light');
  items.push(menuAction(light ? 'moon' : 'sun', light ? '切换到黑夜' : '切换到白天', () => $('#btn-theme').click()),
    menuAction('settings', '面板设置', openSettingsModal));
  return { title: group?.name || '工作台', items, anchor: target };
}

function contextFor(target) {
  if ($('#main-view').classList.contains('hidden') || drag || target.closest('input,textarea,select,[contenteditable],.context-menu')) return;
  const top = $('#modal-root').lastElementChild;
  if (top && !top.contains(target)) return;
  const note = target.closest('.note-window,.desk-row');
  if (note) return notesDesk.contextMenu(note);
  const card = target.closest('.card');
  if (card) return cardMenu(card);
  const group = target.closest('.group-title,.group-pill[data-id],.group-row');
  if (group) return groupMenu(group);
  if (target.closest('#group-bar') || (target.closest('#main-view') && !target.closest('button,a,.web-search,.account,#drawer'))) {
    return workspaceMenu(target);
  }
}

// 菜单挂到当前顶层（窄屏的原生 dialog 会让外部节点不可交互）。
let activeMenu = null;
function dismissMenu(restoreFocus = false) {
  if (!activeMenu) return;
  const { menu, trigger } = activeMenu;
  activeMenu = null;
  menu.remove();
  if (restoreFocus) trigger?.focus({ preventScroll: true });
}

function showContextMenu(event) {
  dismissMenu();
  const keyboard = event.type === 'keydown';
  if (!keyboard && (event.shiftKey || !window.getSelection().isCollapsed)) return;
  const model = contextFor(event.target);
  if (!model) return;
  event.preventDefault();
  setEngineMenu(false);
  closeAllCustomSelects();
  const { anchor, title, items } = model;
  const trigger = event.target.closest('a,button') || anchor.querySelector('.group-fold,.desk-item,[data-act=rename],.card-link') || document.activeElement;
  const rect = event.target.getBoundingClientRect();
  const x = keyboard ? rect.left + 12 : event.clientX;
  const y = keyboard ? rect.bottom : event.clientY;
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.setAttribute('role', 'menu');
  activeMenu = { menu, trigger };
  (drawer.open ? drawer : document.body).appendChild(menu);

  function draw(page, heading, selected = 0) {
    menu.setAttribute('aria-label', heading);
    menu.innerHTML = `<div class="menu-title" title="${esc(heading)}">${esc(heading)}</div>`;
    for (const item of page) {
      if (!item) { menu.appendChild(document.createElement('hr')); continue; }
      const button = document.createElement('button');
      button.type = 'button';
      if (page !== items) button.title = item.label;
      button.tabIndex = -1;
      button.setAttribute('role', 'menuitem');
      button.classList.toggle('danger', !!item.danger);
      button.innerHTML = `${lucideIco(item.icon, 'sm')}<span class="menu-label">${esc(item.label)}</span>`;
      if (item.children) {
        button.setAttribute('aria-haspopup', 'menu');
        button.innerHTML += lucideIco('chevron-right', 'xs menu-next');
      }
      button.onclick = async () => {
        if (!anchor.isConnected) return dismissMenu();
        if (item.children) {
          const back = { icon: 'arrow-left', label: '返回', backTo: buttons.indexOf(button) };
          return draw([back, null, ...item.children], item.label, 1);
        }
        if (item.backTo != null) return draw(items, title, item.backTo);
        dismissMenu(true);
        if (drawer.open) drawer.close();
        try { await item.run(); } catch (ex) { toast(ex.message, true); }
      };
      menu.appendChild(button);
    }
    const buttons = [...menu.querySelectorAll('button')];
    menu.style.left = `${Math.max(8, Math.min(x, document.documentElement.clientWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, document.documentElement.clientHeight - menu.offsetHeight - 8))}px`;
    menu.scrollTop = 0;
    buttons[selected].focus({ preventScroll: true });
    menu.onkeydown = e => {
      e.stopPropagation();
      const i = buttons.indexOf(document.activeElement);
      if (e.key === 'Tab') return dismissMenu(true);
      if (e.key === 'Escape') { e.preventDefault(); return dismissMenu(true); }
      if (e.key === 'ArrowLeft' && page !== items) return buttons[0].click();
      if (e.key === 'ArrowRight' && buttons[i]?.hasAttribute('aria-haspopup')) return buttons[i].click();
      const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: buttons.length - 1 }[e.key];
      if (next == null) return;
      e.preventDefault();
      buttons[(next + buttons.length) % buttons.length].focus();
    };
  }
  draw(items, title);
}

document.addEventListener('contextmenu', showContextMenu);
document.addEventListener('keydown', e => {
  if (!e.isComposing && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) showContextMenu(e);
});
function dismissOutside(e) {
  if (activeMenu && !activeMenu.menu.contains(e.target)) dismissMenu();
}
document.addEventListener('pointerdown', dismissOutside, true);
document.addEventListener('focusin', dismissOutside, true);
document.addEventListener('scroll', dismissOutside, true);
window.addEventListener('blur', () => dismissMenu());
window.addEventListener('resize', () => dismissMenu());
drawer.addEventListener('close', () => dismissMenu());
