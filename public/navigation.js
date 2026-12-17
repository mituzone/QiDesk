'use strict';

// 前后端共用同一套地址规则，打开老卡片时也兼容省略协议的 NAS 地址。
function navigationUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.length > 4096 || /[\u0000-\u001f\\]/.test(raw)) return null;
  const hasProtocol = /^https?:\/\//i.test(raw);
  if (!hasProtocol && (/^[/?#]/.test(raw) || /^[a-z][\w+.-]*:(?!\d+(?:[/?#]|$))/i.test(raw))) return null;
  try {
    const url = new URL(hasProtocol ? raw : `http://${raw}`);
    if (!url.hostname || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function filterSections(groups, items, currentGroupId, search) {
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sections = new Map();
  for (const g of groups) {
    if (currentGroupId == null || currentGroupId === g.id) sections.set(g.id, { g, items: [] });
  }
  for (const it of items) {
    const section = sections.get(it.group_id);
    if (!section) continue;
    if (terms.length) {
      const text = [section.g.name, it.title, it.desc, it.inner_url, it.outer_url].join(' ').toLowerCase();
      if (!terms.every((term) => text.includes(term))) continue;
    }
    section.items.push(it);
  }
  return [...sections.values()].filter((section) => section.items.length);
}

if (typeof module !== 'undefined') module.exports = { navigationUrl, filterSections };
