const KEY = 'gestao-feira-domestica-v1';
export const loadLocal = () => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } };
export const saveLocal = (s) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { console.warn('saveLocal failed', e); } };
export const clearLocal = () => localStorage.removeItem(KEY);
