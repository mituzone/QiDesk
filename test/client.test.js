'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { navigationUrl, cardAddresses, filterSections } = require('../public/navigation');
const { createNoteWriter, noteTitleFromContent } = require('../public/note-writer');

test('便签标题取首个非空行，截取 30 字且不拆开表情', () => {
  assert.equal(noteTitleFromContent('  \r\n\t 采购清单  \r\n牛奶'), '采购清单');
  assert.equal(noteTitleFromContent('   \n\t'), '新便签');
  assert.equal(noteTitleFromContent('标题\u2028说明'), '标题');
  const prefix = '中'.repeat(29);
  assert.equal(noteTitleFromContent(prefix + '📅备注'), prefix + '📅');
  assert.equal(noteTitleFromContent(prefix + ' 备注'), prefix);
});

test('首行即时更新标题，保存中锁定同名标题也会持久化', async () => {
  const writes = [];
  const writer = createNoteWriter(async (id, data) => {
    writes.push(data);
    return { updated_at: data.updated_at + 1 };
  }, () => {});
  const note = { id: 1, title: '新便签', content: '', auto_title: true, updated_at: 1 };
  writer.edit(note, { content: '旅行\n订票' });
  assert.equal(note.title, '旅行');
  const saving = writer.flush(note);
  writer.edit(note, { auto_title: false });
  assert.equal(await saving, true);
  assert.deepEqual(writes.map(w => w.auto_title), [true, false]);
  writer.edit(note, { content: '行程' });
  assert.equal(note.title, '旅行');
  writer.edit(note, { auto_title: true });
  assert.equal(note.title, '行程');
});

test('省略协议的 NAS 地址、IPv6 和 HTTPS 地址', () => {
  assert.equal(navigationUrl('nas:8080/path'), 'http://nas:8080/path');
  assert.equal(navigationUrl('192.168.1.10:80'), 'http://192.168.1.10/');
  assert.equal(navigationUrl('[::1]:8080'), 'http://[::1]:8080/');
  assert.equal(navigationUrl('https://NAS.example/a?q=1#b'), 'https://nas.example/a?q=1#b');
  assert.equal(navigationUrl(''), '');
  for (const text of ['file:///tmp/foo', 'invalid address', '/abc', 'ftp://example.com/', 'https://user@example.org']) {
    assert.equal(navigationUrl(text), null);
  }
});

test('卡片菜单与默认打开共用内外网优先级，只提供安全且不同的备用地址', () => {
  const card = { inner_url: 'nas:8080', outer_url: 'https://example.com' };
  const inner = 'http://nas:8080/', outer = 'https://example.com/';
  assert.deepEqual(cardAddresses(card, 'inner'), { url: inner, alternate: outer, fallback: '' });
  assert.deepEqual(cardAddresses(card, 'outer'), { url: outer, alternate: inner, fallback: '' });
  card.inner_url = 'https://example.com/';
  assert.equal(cardAddresses(card, 'inner').alternate, '');
  card.inner_url = 'javascript:alert(1)';
  assert.deepEqual(cardAddresses(card, 'inner'), { url: outer, alternate: '', fallback: '外网' });
  card.outer_url = '';
  assert.deepEqual(cardAddresses(card, 'outer'), { url: '', alternate: '', fallback: '' });
});

test('分组、描述、地址组合筛选保留原有顺序', () => {
  const groups = [{ id: 2, name: '管理' }, { id: 1, name: '媒体' }];
  const items = [{ group_id: 1, title: '照片', desc: 'NAS', inner_url: 'http://nas:80/' },
    { group_id: 2, title: '系统', outer_url: 'https://nas.example.org/' }];
  assert.deepEqual(filterSections(groups, items, null, 'nas').map(s => s.g.id), [2, 1]);
  assert.deepEqual(filterSections(groups, items, null, ' 媒体  nas:80 ')[0].items, [items[0]]);
  assert.deepEqual(filterSections(groups, items, 1, 'example'), []);
});

test('保存中继续输入或重命名时串行写入，失焦与切换不重复提交', async () => {
  const requests = [];
  const writer = createNoteWriter((id, data) => new Promise(resolve => {
    requests.push({ id, data, resolve });
  }), () => {});
  const note = { id: 5, title: '原名', content: '', updated_at: 3 };
  await writer.flush(note);
  assert.equal(requests.length, 0);
  writer.edit(note, { content: '一' });
  const saving = writer.flush(note);
  writer.edit(note, { content: '二' });
  writer.edit(note, { title: '新名', content: '三' });
  assert.equal(writer.flush(note), saving);
  assert.equal(requests.length, 1);
  requests[0].resolve({ updated_at: 4 });
  await new Promise(setImmediate);
  assert.deepEqual(requests[1].data, { title: '新名', content: '三', updated_at: 4 });
  requests[1].resolve({ updated_at: 5 });
  assert.equal(await saving, true);
  assert.equal(note.updated_at, 5);
  assert.equal(note.dirty, false);
  assert.equal(note.content, '三');
});

test('网络故障允许手动重试，版本冲突不循环覆盖远端', async () => {
  let attempts = 0;
  const writer = createNoteWriter(async () => {
    attempts++;
    if (attempts === 1) throw Error('断网');
    if (attempts === 2) return { updated_at: 2 };
    throw Object.assign(Error('冲突'), { status: 409, data: { note: { content: '其他设备' } } });
  }, () => {});
  const note = { id: 2, title: '测试', updated_at: 1 };
  writer.edit(note, { content: '草稿' });
  assert.equal(await writer.flush(note), false);
  assert.equal(note.dirty, true);
  assert.equal(await writer.flush(note), true);
  writer.edit(note, { content: '新草稿' });
  assert.equal(await writer.flush(note), false);
  assert.equal(await writer.flush(note), false);
  assert.equal(attempts, 3);
  assert.equal(note.content, '新草稿');
  assert.equal(note.conflict.remote.content, '其他设备');
});

const schedules = require('../public/note-schedule');
const example = { due: new Date(2026, 11, 17, 14, 30).getTime(), lead: 10, tone: 'chime', done: false, snooze: null };

test('普通、重要、紧急分别限响 1/2/3 次，确认后停止，睡眠后不连响', () => {
  const at = example.due - 600000;
  for (const [level, interval, times] of [['normal',0,1],['important',30000,2],['urgent',10000,3]]) {
    const s = { ...example, level };
    assert.equal(schedules.nextRing(s, null, at - 1), null);
    let r = schedules.nextRing(s, null, at);
    assert.equal(r.count, 1);
    assert.equal(schedules.nextRing(s, { ...r, dismissed: true }, at + 600000), null);
    for (let i=2; i<=times; i++) {
      assert.equal(schedules.nextRing(s,r,r.rang+interval-1), null);
      r = schedules.nextRing(s,r,r.rang+interval);
      assert.equal(r.count, i);
    }
    assert.equal(schedules.nextRing(s,r,at+3600000), null);
  }
  const s = { ...example, level: 'urgent' };
  const first = schedules.nextRing(s,null,at+3600000);
  assert.equal(schedules.nextRing(s,first,at+3600001), null);
});

test('日程分组、关闭提醒、完成、推迟和旧版默认等级', () => {
  const now = example.due - 10000;
  assert.equal(schedules.bucket(example, now), '今天');
  assert.equal(schedules.bucket(example, example.due + 1), '已过期');
  assert.equal(schedules.bucket(example, new Date(2026,11,16,23,59).getTime()), '明天');
  assert.equal(schedules.bucket({ ...example, done: true }, now), '已完成');
  assert.equal(schedules.alarm({ ...example, done: true }), null);
  assert.equal(schedules.alarm({ ...example, lead: null }), null);
  const later = { ...example, snooze: now + 300000 };
  const old = { at: schedules.alarm(example), dismissed: true };
  assert.equal(schedules.nextRing(later,old,now), null);
  assert.equal(schedules.nextRing(later,old,later.snooze).count, 1);
  assert.equal(JSON.parse(schedules.encode(example)).level, 'normal');
  assert.equal(new Date(schedules.inputValue(example.due)).getTime(), example.due);
});

test('多浮窗分别保存，正文在途时修改等级不会丢失', async () => {
  const writes = [];
  const writer = createNoteWriter(async (id, body) => {
    writes.push({ id, body });
    return { updated_at: body.updated_at + 1 };
  }, () => {});
  const a = { id: 1, title: 'A', content: '', schedule: null, updated_at: 1 };
  const b = { ...a, id: 2, title: 'B' };
  writer.edit(a, {content:'第一张'});
  const pending = writer.flush(a);
  writer.edit(b, {content:'第二张'});
  writer.edit(a, {schedule: {...example, level:'urgent'}});
  await Promise.all([pending, writer.flush(b)]);
  assert.deepEqual(writes.map(w=>w.id), [1,2,1]);
  assert.equal(writes[1].body.schedule, null);
  assert.equal(writes[2].body.schedule.level, 'urgent');
  assert.equal(writes[2].body.content, '第一张');
  assert.equal(writes[2].body.updated_at, 2);
});
