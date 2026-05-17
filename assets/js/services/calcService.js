import { sessionItems } from '../core/state.js';

export const itemSubtotal = (i) => (Number(i.quantity) || 0) * (Number(i.price) || 0);

export function totalsBySession(sessionId) {
  const items = sessionItems(sessionId);
  const total = items.reduce((s, i) => s + itemSubtotal(i), 0);
  const doneTotal = items.filter(i => i.done).reduce((s, i) => s + itemSubtotal(i), 0);
  const byPlace = {};
  items.forEach(i => {
    const p = i.place || 'Sem local';
    byPlace[p] = (byPlace[p] || 0) + itemSubtotal(i);
  });
  return {
    total, doneTotal, openTotal: total - doneTotal,
    byPlace, count: items.length, doneCount: items.filter(i => i.done).length
  };
}

export function monthTotal(sessions, items) {
  const month = new Date().toISOString().slice(0, 7);
  return sessions.filter(s => String(s.date).startsWith(month)).reduce((sum, s) => {
    const si = items.filter(i => i.sessionId === s.id);
    return sum + (s.realTotal ?? si.reduce((a, i) => a + itemSubtotal(i), 0));
  }, 0);
}
