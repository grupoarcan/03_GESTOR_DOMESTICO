export const money = (v = 0) =>
  Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export const dateBR = (v) =>
  v ? new Date(v + 'T00:00:00').toLocaleDateString('pt-BR') : '-';

export const uid = () =>
  crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(16).slice(2)}`;

export const today = () => new Date().toISOString().slice(0, 10);

export const num = (v) =>
  Number(String(v ?? '0').replace(',', '.')) || 0;

export const esc = (v = '') =>
  String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export const titleCase = (v) =>
  String(v || '').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
