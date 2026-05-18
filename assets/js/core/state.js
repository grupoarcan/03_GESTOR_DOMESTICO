import { DEFAULT_SETTINGS } from '../config/defaults.js';
import { today, uid } from '../ui/formatters.js';
import { loadLocal, saveLocal } from './storage.js';

// ─── Bootstrap ───────────────────────────────────────────────────────────────
const clientId = localStorage.getItem('gfd_client_id') || (() => {
  const id = 'client_' + uid();
  localStorage.setItem('gfd_client_id', id);
  return id;
})();

const BLANK_SYNC = {
  lastLocalChangeAt: null, lastCloudApplyAt: null,
  lastPushAt: null, lastPushOkAt: null,
  pendingWrites: 0, lastError: null,
  lastAttemptAt: null, pendingSince: null
};

const SCHEMA = '5.3.0';

const SESSION_KEYS = ['sessions', 'shoppingSessions', 'shoppingHistory', 'purchaseSessions', 'feiras', 'fairs', 'history'];
const ITEM_KEYS = ['items', 'shoppingItems', 'purchaseItems', 'itens', 'fairItems'];

function inviteCode() { return `CASA-${uid().slice(0, 6).toUpperCase()}`; }

function arr(v) { return Array.isArray(v) ? v.filter(Boolean) : []; }

function collectArrays(data = {}, keys = []) {
  const out = [];
  keys.forEach(k => out.push(...arr(data[k])));
  if (data.appData) keys.forEach(k => out.push(...arr(data.appData[k])));
  if (data.data) keys.forEach(k => out.push(...arr(data.data[k])));
  return out;
}

function mergeById(a = [], b = []) {
  const map = new Map();
  [...a, ...b].forEach((x, index) => {
    if (!x) return;
    const id = String(x.id || x.sessionId || x.itemId || `legacy_${index}`);
    map.set(id, { ...(map.get(id) || {}), ...x, id });
  });
  return Array.from(map.values());
}

function normalizeSession(raw = {}, index = 0) {
  const mainPlace = raw.mainPlace || raw.place || raw.local || raw.market || arr(raw.places)[0] || 'Mercado';
  const date = String(raw.date || raw.data || raw.createdAt || raw.created_at || today()).slice(0, 10);
  const closed = raw.status === 'closed' || raw.closedAt || raw.finalizada || raw.finishedAt;
  return {
    ...raw,
    id: raw.id || raw.sessionId || raw.uid || `legacy_session_${date}_${index}`,
    places: arr(raw.places).length ? arr(raw.places) : [mainPlace],
    status: closed ? 'closed' : (raw.status || 'open'),
    type: raw.type || raw.tipo || 'Feira mensal',
    title: raw.title || raw.name || raw.nome || `Feira ${date}`,
    date,
    mainPlace,
    estimatedTotal: Number(raw.estimatedTotal ?? raw.estimated ?? 0) || 0,
    realTotal: raw.realTotal ?? raw.totalReal ?? raw.total ?? null,
    difference: raw.difference ?? null,
    differenceReason: raw.differenceReason || raw.reason || '',
    notes: raw.notes || raw.observacoes || '',
    createdAt: raw.createdAt || raw.created_at || new Date().toISOString(),
    closedAt: raw.closedAt || raw.finishedAt || null
  };
}

function normalizeItem(raw = {}, index = 0, fallbackSessionId = '') {
  return {
    ...raw,
    id: raw.id || raw.itemId || `legacy_item_${fallbackSessionId || 'sem_sessao'}_${index}`,
    brand: raw.brand || raw.marca || '',
    done: !!raw.done,
    quantity: Number(raw.quantity ?? raw.qtd ?? raw.qty ?? 1) || 1,
    price: Number(raw.price ?? raw.preco ?? raw.value ?? 0) || 0,
    unit: raw.unit || raw.unidade || 'un',
    name: raw.name || raw.nome || raw.title || 'Item',
    category: raw.category || raw.categoria || 'Outros',
    place: raw.place || raw.local || '',
    note: raw.note || raw.notes || '',
    createdAt: raw.createdAt || raw.created_at || new Date().toISOString(),
    sessionId: raw.sessionId || raw.feiraId || raw.fairId || fallbackSessionId
  };
}

function legacySessionsAndItems(data = {}) {
  const rawSessions = collectArrays(data, SESSION_KEYS);
  const sessions = rawSessions.map(normalizeSession);
  const embeddedItems = [];
  rawSessions.forEach((raw, sIndex) => {
    const sid = sessions[sIndex]?.id;
    ['items', 'itens', 'products', 'produtos'].forEach(k => {
      arr(raw[k]).forEach((item, iIndex) => embeddedItems.push(normalizeItem(item, iIndex, sid)));
    });
  });
  const items = collectArrays(data, ITEM_KEYS).map((item, index) => normalizeItem(item, index));
  return { sessions, items: mergeById(items, embeddedItems) };
}

function normalizeHousehold(raw = {}, user = null) {
  const isOwner = raw.role === 'owner' || raw.ownerUid === user?.uid;
  const code = raw.inviteCode || (isOwner ? inviteCode() : '');
  return {
    ...raw,
    id: raw.id || `house_${uid()}`,
    name: raw.name || 'Minha casa',
    role: raw.role || (isOwner ? 'owner' : 'editor'),
    ownerUid: raw.ownerUid || (isOwner ? user?.uid : ''),
    inviteCode: code,
    members: arr(raw.members),
    createdAt: raw.createdAt || new Date().toISOString()
  };
}

function blankState(user = null) {
  const hid = user?.uid && user.uid !== 'local' ? `house_${user.uid}` : null;
  return {
    user,
    activeSessionId: null,
    settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
    sessions: [],
    items: [],
    inventory: [],
    templates: [],
    lastSync: null,
    currentHouseholdId: hid,
    households: hid ? [{
      id: hid, name: 'Minha casa', ownerUid: user.uid,
      inviteCode: inviteCode(), role: 'owner',
      members: [{ uid: user.uid, email: user.email, role: 'owner' }],
      createdAt: new Date().toISOString()
    }] : [],
    forceLocalMode: user?.uid === 'local',
    schemaVersion: SCHEMA,
    clientId,
    syncMeta: { ...BLANK_SYNC }
  };
}

function normalize(s) {
  if (!s || typeof s !== 'object') s = blankState();
  const legacy = legacySessionsAndItems(s);
  if (!s.settings?.modules) s.settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  s.settings.modules = { ...DEFAULT_SETTINGS.modules, ...(s.settings.modules || {}) };
  ['categories','units','shoppingTypes','places','stockLevels','differenceReasons','brands'].forEach(k => {
    if (!Array.isArray(s.settings[k])) s.settings[k] = [...(DEFAULT_SETTINGS[k] || [])];
  });
  ['sessions','items','inventory','templates','households'].forEach(k => {
    if (!Array.isArray(s[k])) s[k] = [];
  });
  s.schemaVersion = s.schemaVersion || SCHEMA;
  s.clientId = s.clientId || clientId;
  s.syncMeta = { ...BLANK_SYNC, ...(s.syncMeta || {}) };
  s.sessions = mergeById(s.sessions, legacy.sessions).map(normalizeSession);
  s.items = mergeById(s.items, legacy.items).map((x, index) => normalizeItem(x, index));
  s.households = s.households.map(h => normalizeHousehold(h, s.user));
  return s;
}

export const state = normalize(loadLocal() || blankState());

// ─── Persistence ─────────────────────────────────────────────────────────────
export function persist() {
  normalize(state);
  if (!window.__GFD_APPLYING_CLOUD && !window.__GFD_INTERNAL_SAVE) {
    const now = new Date().toISOString();
    state.syncMeta.lastLocalChangeAt = now;
    if (!state.syncMeta.pendingSince) state.syncMeta.pendingSince = now;
    state.syncMeta.pendingWrites = Number(state.syncMeta.pendingWrites || 0) + 1;
  }
  saveLocal(state);
  window.dispatchEvent(new CustomEvent('local-persist'));
}

export function persistSynced() {
  normalize(state);
  window.__GFD_INTERNAL_SAVE = true;
  try { saveLocal(state); window.dispatchEvent(new CustomEvent('local-persist')); }
  finally { setTimeout(() => { window.__GFD_INTERNAL_SAVE = false; }, 50); }
}

// ─── User / Household ────────────────────────────────────────────────────────
export function setUser(user) {
  state.user = user;
  if (user && user.uid !== 'local') state.forceLocalMode = false;
  persist();
}

export function ensurePersonalHousehold(user) {
  if (!user?.uid) return null;
  const id = `house_${user.uid}`;
  let h = state.households.find(x => x.id === id);
  if (!h) {
    h = { id, name: 'Minha casa', ownerUid: user.uid, inviteCode: inviteCode(), role: 'owner',
      members: [{ uid: user.uid, email: user.email, role: 'owner' }],
      createdAt: new Date().toISOString() };
    state.households.unshift(h);
  } else if (!h.inviteCode) {
    h.inviteCode = inviteCode();
  }
  const activeExists = state.households.some(x => x.id === state.currentHouseholdId);
  const localish = !state.currentHouseholdId || state.currentHouseholdId.includes('local');
  if (user.uid !== 'local' && (localish || !activeExists)) state.currentHouseholdId = id;
  persist();
  return h;
}

export function activeHousehold() {
  return state.households.find(h => h.id === state.currentHouseholdId) || state.households[0] || null;
}

export function setActiveHousehold(id) {
  if (state.households.some(h => h.id === id)) { state.currentHouseholdId = id; persist(); }
}

export function upsertHousehold(h) {
  const i = state.households.findIndex(x => x.id === h.id);
  if (i >= 0) state.households[i] = { ...state.households[i], ...h };
  else state.households.unshift(h);
  if (!state.currentHouseholdId) state.currentHouseholdId = h.id;
  persist();
  return h;
}

// ─── Cloud sync helpers ──────────────────────────────────────────────────────
export function defaultDataForUser(user = null) { return blankState(user); }

export function normalizeState() { return normalize(state); }

export function replaceAppData(data = {}, user = null) {
  const safe = blankState(user || state.user || null);
  const legacy = legacySessionsAndItems(data);
  state.user = user || data.user || safe.user;
  state.activeSessionId = data.activeSessionId || safe.activeSessionId;
  state.settings = data.settings
    ? { ...JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), ...data.settings, modules: { ...DEFAULT_SETTINGS.modules, ...(data.settings.modules || {}) } }
    : safe.settings;
  state.sessions = legacy.sessions;
  state.items = legacy.items;
  state.inventory = Array.isArray(data.inventory) ? data.inventory : [];
  state.templates = Array.isArray(data.templates) ? data.templates : [];
  state.lastSync = data.lastSync || null;
  state.schemaVersion = data.schemaVersion || SCHEMA;
  state.clientId = state.clientId || data.clientId || clientId;
  localStorage.setItem('gfd_client_id', state.clientId);
  state.syncMeta = { ...BLANK_SYNC, ...(data.syncMeta || {}), lastCloudApplyAt: new Date().toISOString() };
  state.currentHouseholdId = data.currentHouseholdId || safe.currentHouseholdId;
  state.households = Array.isArray(data.households) && data.households.length ? data.households : safe.households;
  state.forceLocalMode = !!safe.forceLocalMode;
  normalizeState(); persist();
  return state;
}

// ─── Settings ────────────────────────────────────────────────────────────────
export function upsertSettings(patch) {
  state.settings = { ...state.settings, ...patch, modules: { ...state.settings.modules, ...(patch.modules || {}) } };
  persist();
}

export function addPreset(kind, value) {
  const v = String(value || '').trim();
  if (!v) return false;
  if (!Array.isArray(state.settings[kind])) state.settings[kind] = [];
  const exists = state.settings[kind].some(x => String(x).toLowerCase() === v.toLowerCase());
  if (!exists) { state.settings[kind].push(v); persist(); return true; }
  return false;
}

// ─── Sessions ────────────────────────────────────────────────────────────────
export function createSession(payload = {}) {
  const s = {
    id: uid(), type: payload.type || 'Feira mensal', title: payload.title || 'Nova feira',
    date: payload.date || today(), mainPlace: payload.mainPlace || 'Mercado',
    status: 'open', places: payload.places || [payload.mainPlace || 'Mercado'],
    estimatedTotal: 0, realTotal: null, difference: null, differenceReason: '',
    notes: '', createdAt: new Date().toISOString(), closedAt: null
  };
  state.sessions.unshift(s);
  state.activeSessionId = s.id;
  persist();
  return s;
}

export function updateSession(id, patch) {
  const s = state.sessions.find(x => x.id === id);
  if (s) { Object.assign(s, patch); persist(); }
  return s;
}

export function deleteSession(id) {
  state.sessions = state.sessions.filter(s => s.id !== id);
  state.items = state.items.filter(i => i.sessionId !== id);
  if (state.activeSessionId === id) state.activeSessionId = state.sessions[0]?.id || null;
  persist();
}

export function activeSession() {
  return state.sessions.find(s => s.id === state.activeSessionId) || state.sessions[0] || null;
}

// ─── Items ───────────────────────────────────────────────────────────────────
export function addItem(item) {
  const full = { id: uid(), done: false, createdAt: new Date().toISOString(), brand: '', ...item };
  state.items.unshift(full);
  persist();
  return full;
}

export function updateItem(id, patch) {
  const it = state.items.find(x => x.id === id);
  if (it) { Object.assign(it, patch); persist(); }
  return it;
}

export function deleteItem(id) { state.items = state.items.filter(i => i.id !== id); persist(); }

export function sessionItems(sessionId) { return state.items.filter(i => i.sessionId === sessionId); }

// ─── Inventory ───────────────────────────────────────────────────────────────
export function addInventoryFromSession(sessionId) {
  sessionItems(sessionId).filter(i => i.done).forEach(i => {
    const found = state.inventory.find(x =>
      x.name.toLowerCase() === i.name.toLowerCase() && x.unit === i.unit);
    if (found) {
      found.quantity = Number(found.quantity || 0) + Number(i.quantity || 0);
      found.lastPurchaseDate = today(); found.lastPrice = i.price;
    } else {
      state.inventory.push({ id: uid(), name: i.name, category: i.category,
        quantity: i.quantity, unit: i.unit, level: 'normal',
        lastPurchaseDate: today(), lastPrice: i.price });
    }
  });
  persist();
}

// ─── Templates ───────────────────────────────────────────────────────────────
export function createTemplate(payload = {}) {
  const t = { id: `tpl_${uid()}`, name: payload.name || 'Modelo de lista',
    type: payload.type || 'Manual', items: payload.items || [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  state.templates.unshift(t); persist(); return t;
}

export function updateTemplate(id, patch) {
  const t = state.templates.find(x => x.id === id);
  if (t) { Object.assign(t, patch, { updatedAt: new Date().toISOString() }); persist(); }
  return t;
}

export function deleteTemplate(id) { state.templates = state.templates.filter(t => t.id !== id); persist(); }
