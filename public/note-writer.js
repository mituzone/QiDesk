'use strict';

// 标题只取第一行非空文本，保留完整正文；按 Unicode 码点截取，避免截断代理对。
function noteTitleFromContent(content) {
  const first = content.trimStart().split(/[\r\n\u2028\u2029]/, 1)[0];
  return Array.from(first).slice(0, 30).join('').trimEnd() || '新便签';
}

// 每条便签最多一个在途写请求。请求期间的编辑合并到下一次写入，绝不把旧响应覆盖到编辑框。
function createNoteWriter(write, notify) {
  function edit(note, changes) {
    Object.assign(note, changes);
    if (note.auto_title) note.title = noteTitleFromContent(note.content);
    note.dirty = true;
    if (!note.conflict) note.error = null;
    notify(note);
  }

  async function drain(note) {
    while (note.dirty) {
      const payload = { title: note.title, content: note.content, updated_at: note.updated_at };
      if ('auto_title' in note) payload.auto_title = note.auto_title;
      // 日程以不可变对象替换，保存期间修改的时间/完成状态也要进入下一次写请求。
      if ('schedule' in note) payload.schedule = note.schedule;
      try {
        const saved = await write(note.id, payload);
        note.updated_at = saved.updated_at;
        note.dirty = note.content !== payload.content || note.title !== payload.title ||
          note.auto_title !== payload.auto_title || note.schedule !== payload.schedule;
      } catch (err) {
        note.error = err.message;
        if (err.status === 409 || err.status === 404) note.conflict = { remote: err.data?.note };
        return false;
      }
    }
    return true;
  }

  function flush(note) {
    if (!note) return Promise.resolve(true);
    clearTimeout(note.timer);
    if (note.pending) return note.pending;
    if (note.conflict) return Promise.resolve(false);
    if (!note.dirty) return Promise.resolve(true);
    note.error = null;
    note.pending = drain(note).finally(() => {
      note.pending = null;
      notify(note);
    });
    notify(note);
    return note.pending;
  }

  return { edit, flush };
}

if (typeof module !== 'undefined') module.exports = { createNoteWriter, noteTitleFromContent };
