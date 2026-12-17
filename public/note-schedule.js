'use strict';

// 日程使用绝对毫秒时间，展示时转换为当前设备的本地时间。前后端共用同一套取值。
const NoteSchedule = (() => {
  const tones = { chime: '清铃', piano: '琴音', pulse: '短鸣', silent: '静音' };
  const levels = {
    normal: { name: '普通', times: 1, interval: 0 },
    important: { name: '重要', times: 2, interval: 30 },
    urgent: { name: '紧急', times: 3, interval: 10 }
  };
  const level = s => levels[s.level || 'normal'];
  const leads = [0, 5, 10, 15, 30, 60, 1440];
  const timestamp = v => Number.isSafeInteger(v) && v > 0 && v <= 253402300799999;
  function valid(s) {
    return s === null || (!!s && timestamp(s.due) && (s.lead === null || leads.includes(s.lead)) &&
      typeof s.tone === 'string' && Object.hasOwn(tones, s.tone) && typeof s.done === 'boolean' &&
      (s.level === undefined || (typeof s.level === 'string' && Object.hasOwn(levels, s.level))) &&
      (s.snooze === null || (!s.done && s.lead !== null && timestamp(s.snooze) && s.snooze > s.due - s.lead * 60000)));
  }
  function encode(s) {
    if (!s) return null;
    const { due, lead, tone, done, snooze } = s;
    return JSON.stringify({ due, lead, tone, done, snooze, level: s.level || 'normal' });
  }
  function alarm(s) {
    if (!s || s.done || s.lead === null) return null;
    return s.snooze ?? (s.due - s.lead * 60000);
  }
  // 每次实际通知后才开始下一轮计时；从休眠中恢复时不会积压连响。
  function nextRing(s, receipt, now) {
    const at = alarm(s);
    if (at == null || at > now) return null;
    const last = receipt?.at === at ? receipt : null;
    const { times, interval } = level(s);
    if (last && (last.dismissed || last.count >= times || now < last.rang + interval * 1000)) return null;
    return { at, count: (last?.count || 0) + 1, rang: now, dismissed: false };
  }
  function bucket(s, now) {
    if (s.done) return '已完成';
    if (s.due < now) return '已过期';
    const day = new Date(now);
    day.setHours(0, 0, 0, 0);
    if (s.due < day.setDate(day.getDate() + 1)) return '今天';
    if (s.due < day.setDate(day.getDate() + 1)) return '明天';
    return '之后';
  }
  function inputValue(ts) {
    return new Date(ts - new Date(ts).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  return { valid, tones, levels, level, nextRing, leads, encode, alarm, bucket, inputValue };
})();
if (typeof module !== 'undefined') module.exports = NoteSchedule;
