// Keep the latest server rows while a delete is pending. A poll can still
// update other jobs, and a failure only reveals the affected rows.
export function createStudioDeletes(state, redraw) {
  const items = new Set(), threads = new Set();
  let clearing = false;
  const visibleThreads = () => state.threads.filter(t => !threads.has(t.id));
  const visibleItems = rows => rows.filter(i => !items.has(i.id) && !threads.has(i.threadId));
  const busyThread = id => state.items.some(i => i.threadId === id && (i.status === 'running' || items.has(i.id)));

  async function removeThread(id, send) {
    const list = visibleThreads();
    if (list.length <= 1 || !list.some(t => t.id === id) || busyThread(id)) return false;
    threads.add(id);
    try {
      redraw(id);
      if (!(await send())?.ok) throw new Error('เซิร์ฟเวอร์ยังไม่ยืนยันการลบ');
      state.threads = state.threads.filter(t => t.id !== id);
      state.items = state.items.filter(i => i.threadId !== id);
      return true;
    } finally {
      threads.delete(id);
      redraw(id);
    }
  }

  async function removeItems(id, send) {
    const all = id === null;
    if (clearing || (all && (state.admin || items.size))) return false;
    const targets = visibleItems(state.items).filter(i => (all || i.id === id) && i.status !== 'running');
    if (!targets.length) return false;
    clearing = all;
    for (const item of targets) items.add(item.id);
    try {
      redraw();
      const result = await send();
      if (!result?.ok) throw new Error('เซิร์ฟเวอร์ยังไม่ยืนยันการลบ');
      // Bulk deletion can skip finished outputs still used by another job.
      const removed = new Set(all ? result.removedIds : [id]);
      state.items = state.items.filter(i => !removed.has(i.id));
      return true;
    } finally {
      clearing = false;
      for (const item of targets) items.delete(item.id);
      redraw();
    }
  }
  return { visibleItems, visibleThreads, busyThread, removeItems, removeThread, busy: () => items.size > 0 };
}
