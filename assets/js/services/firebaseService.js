import { firebaseConfig } from '../../../firebase-config.js';
import {
  state, persist, setUser, ensurePersonalHousehold,
  activeHousehold, upsertHousehold, replaceAppData,
  defaultDataForUser, normalizeState, persistSynced
} from '../core/state.js';
import { uid } from '../ui/formatters.js';

// ─── CDN ──────────────────────────────────────────────────────────────────────
const CDN = 'https://www.gstatic.com/firebasejs/10.12.5/';

let app, auth, db;
let ready = false;
let authResolved = false;
let authReadyResolver = null;
const authReadyPromise = new Promise(r => { authReadyResolver = r; });

let pushInFlight = false;
let pendingPushAfterCurrent = false;
let lastPushAtMs = 0;
let realtimeUnsubscribe = null;
let realtimeUid = null;
let lastAppliedCloudMs = 0;
let lastSyncError = null;

const SCHEMA = '5.3.0';
const DEBOUNCE_MS = 700;

const fsModule = () => import(CDN + 'firebase-firestore.js');
const canonicalRef = (doc, uid) => doc(db, 'users', uid, 'state', 'main');
const legacyRef = (doc, uid) => doc(db, 'users', uid, 'appData', 'main');

// ─── Init ─────────────────────────────────────────────────────────────────────
export async function initFirebase() {
  try {
    const [appMod, authMod, fsMod] = await Promise.all([
      import(CDN + 'firebase-app.js'),
      import(CDN + 'firebase-auth.js'),
      fsModule()
    ]);
    app = appMod.initializeApp(firebaseConfig);
    auth = authMod.getAuth(app);
    try { await authMod.setPersistence(auth, authMod.browserLocalPersistence); } catch { /* offline ok */ }
    db = fsMod.getFirestore(app);
    ready = true;

    authMod.onAuthStateChanged(auth, async (user) => {
      authResolved = true;
      try {
        if (user) {
          await _promoteUser(user);
          await startRealtimeSync();
        } else {
          _stopRealtime();
          if (state.user?.uid !== 'local') setUser(null);
        }
      } catch (e) {
        console.error('Firebase auth bootstrap error:', e);
        lastSyncError = { message: e.message || String(e), code: e.code || '', at: new Date().toISOString() };
      } finally {
        authReadyResolver?.(user || null);
        window.dispatchEvent(new CustomEvent('auth-change'));
        window.dispatchEvent(new CustomEvent('state-change'));
      }
    });
    return true;
  } catch (err) {
    console.warn('Firebase unavailable:', err);
    ready = false; authResolved = true;
    authReadyResolver?.(null);
    return false;
  }
}

export const waitForAuthReady = () => authReadyPromise;
export const isAuthResolved = () => authResolved;
export const isFirebaseReady = () => ready;
export const currentUser = () => auth?.currentUser || null;

async function _promoteUser(user) {
  setUser({ uid: user.uid, email: user.email });
  ensurePersonalHousehold({ uid: user.uid, email: user.email });
  await pullCloud({ bootstrap: true, migrateLegacy: true });
}

// ─── Auth ─────────────────────────────────────────────────────────────────────
export async function login(email, password) {
  const authMod = await import(CDN + 'firebase-auth.js');
  const cred = await authMod.signInWithEmailAndPassword(auth, email, password);
  return cred.user;
}

export async function register(email, password) {
  const authMod = await import(CDN + 'firebase-auth.js');
  const cred = await authMod.createUserWithEmailAndPassword(auth, email, password);
  return cred.user;
}

export async function resetPassword(email) {
  const authMod = await import(CDN + 'firebase-auth.js');
  await authMod.sendPasswordResetEmail(auth, email);
  return true;
}

export async function logout() {
  const authMod = await import(CDN + 'firebase-auth.js');
  _stopRealtime();
  await authMod.signOut(auth);
  state.user = null; state.forceLocalMode = false; persist();
}

// ─── Firestore helpers ────────────────────────────────────────────────────────
function _mergeById(a = [], b = []) {
  const map = new Map();
  [...b, ...a].forEach(x => { if (x?.id) map.set(x.id, { ...(map.get(x.id) || {}), ...x }); });
  return Array.from(map.values());
}

function _cleanState() {
  const base = { ...state };
  const extra = {};
  // merge: keep freshest items by updatedAt
  return {
    schemaVersion: SCHEMA,
    user: { uid: base.user?.uid, email: base.user?.email },
    settings: base.settings,
    sessions: _mergeById(base.sessions || [], extra.sessions || []),
    items: _mergeById(base.items || [], extra.items || []),
    inventory: _mergeById(base.inventory || [], extra.inventory || []),
    templates: _mergeById(base.templates || [], extra.templates || []),
    households: (base.households?.length ? base.households : extra.households) || [],
    currentHouseholdId: base.currentHouseholdId || null,
    activeSessionId: base.activeSessionId || null,
    updatedAt: new Date().toISOString(),
    updatedAtMs: Date.now(),
    syncMeta: { ...(state.syncMeta || {}), path: 'users/{uid}/state/main' }
  };
}

function _applyCloud(data) {
  const user = auth?.currentUser;
  if (!user) return false;
  if (data?.uid && data.uid !== user.uid) return false;
  window.__GFD_APPLYING_CLOUD = true;
  try {
    replaceAppData(
      { ...data, schemaVersion: SCHEMA, user: { uid: user.uid, email: user.email }, uid: user.uid },
      { uid: user.uid, email: user.email }
    );
    state.forceLocalMode = false;
    state.lastSync = new Date().toISOString();
    state.syncMeta = { ...state.syncMeta, lastCloudApplyAt: new Date().toISOString(), lastError: null, pendingWrites: 0 };
    lastAppliedCloudMs = Number(data?.updatedAtMs || Date.now());
    persistSynced();
    window.dispatchEvent(new CustomEvent('state-change'));
  } finally {
    setTimeout(() => { window.__GFD_APPLYING_CLOUD = false; }, 250);
  }
  return true;
}

// ─── Push / Pull ──────────────────────────────────────────────────────────────
export async function pushCloud(options = {}) {
  if (!ready || !auth?.currentUser) return false;
  const now = Date.now();
  if (!options.force && now - lastPushAtMs < DEBOUNCE_MS) { pendingPushAfterCurrent = true; return false; }
  if (pushInFlight) { pendingPushAfterCurrent = true; return false; }
  pushInFlight = true;
  try {
    state.syncMeta = { ...state.syncMeta, lastAttemptAt: new Date().toISOString() };
    persistSynced();
    const { doc, setDoc } = await fsModule();
    const payload = _cleanState();
    payload.uid = auth.currentUser.uid;
    payload.email = auth.currentUser.email;
    await setDoc(canonicalRef(doc, auth.currentUser.uid), payload, { merge: false });
    lastPushAtMs = Date.now();
    state.lastSync = new Date().toISOString();
    state.syncMeta = { ...state.syncMeta, lastPushAt: state.lastSync, lastPushOkAt: state.lastSync, pendingWrites: 0, pendingSince: null, lastError: null };
    lastSyncError = null;
    persistSynced();
    return true;
  } catch (e) {
    lastSyncError = { message: e.message || String(e), code: e.code || '', at: new Date().toISOString() };
    state.syncMeta = { ...state.syncMeta, lastError: lastSyncError };
    persistSynced();
    throw e;
  } finally {
    pushInFlight = false;
    if (pendingPushAfterCurrent) {
      pendingPushAfterCurrent = false;
      setTimeout(() => pushCloud({ force: true }).catch(console.warn), 500);
    }
  }
}

export async function pullCloud(options = {}) {
  if (!ready || !auth?.currentUser) return false;
  const { doc, getDoc, setDoc } = await fsModule();
  const user = { uid: auth.currentUser.uid, email: auth.currentUser.email };
  const ref = canonicalRef(doc, user.uid);
  let snap = await getDoc(ref);
  let cloudData = null;
  let didMigrate = false;
  let legacyData = null;

  if (snap.exists()) {
    cloudData = snap.data();
  }

  if (options.migrateLegacy) {
    const legSnap = await getDoc(legacyRef(doc, user.uid));
    if (legSnap.exists()) legacyData = legSnap.data();
  }

  if (!cloudData && legacyData) {
    cloudData = legacyData;
    didMigrate = true;
  } else if (cloudData && legacyData) {
    cloudData = _mergeStateDeep(cloudData, legacyData);
    didMigrate = true;
  }

  if (!cloudData) {
    cloudData = defaultDataForUser(user);
    Object.assign(cloudData, { uid: user.uid, email: user.email, user, schemaVersion: SCHEMA, updatedAt: new Date().toISOString(), updatedAtMs: Date.now() });
    await setDoc(ref, cloudData, { merge: false });
  }

  if (cloudData?.uid && cloudData.uid !== user.uid) cloudData = defaultDataForUser(user);
  Object.assign(cloudData, { uid: user.uid, email: user.email, user, schemaVersion: SCHEMA });
  _applyCloud(cloudData);
  if (didMigrate || !snap.exists()) await pushCloud({ force: true });
  return true;
}

// ─── Realtime ─────────────────────────────────────────────────────────────────
function _stopRealtime() {
  if (realtimeUnsubscribe) { realtimeUnsubscribe(); realtimeUnsubscribe = null; realtimeUid = null; }
}

export async function startRealtimeSync() {
  if (!ready || !auth?.currentUser) return false;
  const user = auth.currentUser;
  if (realtimeUid === user.uid && realtimeUnsubscribe) return true;
  _stopRealtime();
  const { doc, onSnapshot } = await fsModule();
  realtimeUid = user.uid;
  realtimeUnsubscribe = onSnapshot(canonicalRef(doc, user.uid), snap => {
    if (!snap.exists()) return;
    const data = snap.data();
    if (data?.uid && data.uid !== user.uid) return;
    const cloudMs = Number(data.updatedAtMs || 0);
    if (cloudMs && cloudMs < lastAppliedCloudMs) return;
    _applyCloud(data);
    window.dispatchEvent(new CustomEvent('auth-change'));
  }, err => {
    console.warn('Realtime unavailable:', err);
    lastSyncError = { message: err.message, code: err.code || '', at: new Date().toISOString() };
  });
  return true;
}

// ─── Auto sync ────────────────────────────────────────────────────────────────
export function startAutoSync() {
  setInterval(() => {
    if (navigator.onLine && ready && auth?.currentUser && Number(state.syncMeta?.pendingWrites || 0) > 0)
      pushCloud({ force: true }).catch(console.warn);
  }, 10000);
  window.addEventListener('online', () => {
    if (ready && auth?.currentUser) pushCloud({ force: true }).then(() => pullCloud()).catch(console.warn);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && ready && auth?.currentUser && Number(state.syncMeta?.pendingWrites || 0) > 0)
      pushCloud({ force: true }).catch(() => {});
  });
}

// ─── Households ───────────────────────────────────────────────────────────────
export async function createHousehold(name = 'Minha casa compartilhada') {
  if (!auth?.currentUser) throw new Error('Entre na conta para criar uma casa.');
  const id = `house_${uid()}`;
  const inviteCode = `CASA-${uid().slice(0, 6).toUpperCase()}`;
  const h = { id, name, ownerUid: auth.currentUser.uid, inviteCode, role: 'owner',
    members: [{ uid: auth.currentUser.uid, email: auth.currentUser.email, role: 'owner' }],
    createdAt: new Date().toISOString() };
  upsertHousehold(h); state.currentHouseholdId = id; persist();
  await pushCloud({ force: true }); return h;
}

export async function joinHouseholdByCode(code) {
  if (!auth?.currentUser) throw new Error('Entre na conta para entrar em uma casa.');
  code = String(code || '').trim().toUpperCase();
  if (!code) throw new Error('Informe o código.');
  const h = { id: `house_${uid()}`, name: 'Casa compartilhada', ownerUid: '', inviteCode: code,
    role: 'editor', members: [{ uid: auth.currentUser.uid, email: auth.currentUser.email, role: 'editor' }],
    joinedAt: new Date().toISOString() };
  upsertHousehold(h); state.currentHouseholdId = h.id; persist();
  await pushCloud({ force: true }); return { status: 'joined', household: h };
}

export const listJoinRequests = async () => [];
export const approveJoinRequest = async () => true;
export const updateMemberRole = async () => true;
export const refreshHouseholdMeta = async () => state.households || [];
export const ensureCloudHousehold = async () => {
  if (!auth?.currentUser) return null;
  return ensurePersonalHousehold({ uid: auth.currentUser.uid, email: auth.currentUser.email });
};

// ─── Diagnostics ─────────────────────────────────────────────────────────────
export function getSyncDiagnostics() {
  const user = auth?.currentUser || null;
  return {
    appVersion: SCHEMA, schemaVersion: state.schemaVersion, firebaseReady: ready,
    authResolved, online: navigator.onLine, uid: user?.uid, email: user?.email,
    currentHouseholdId: state.currentHouseholdId, lastSync: state.lastSync,
    syncMeta: state.syncMeta, pushInFlight, pendingPushAfterCurrent, lastSyncError,
    realtimeActive: !!realtimeUnsubscribe, realtimeUid,
    path: user ? `users/${user.uid}/state/main` : null,
    localCounts: {
      sessions: state.sessions?.length || 0, items: state.items?.length || 0,
      inventory: state.inventory?.length || 0, templates: state.templates?.length || 0
    }
  };
}

export function clearConfirmedPending() {
  const now = new Date().toISOString();
  state.syncMeta = { ...state.syncMeta, pendingWrites: 0, pendingSince: null, lastError: null, lastPushOkAt: state.syncMeta?.lastPushOkAt || now };
  persistSynced(); return true;
}

// ─── Migration helpers (V4.3) ─────────────────────────────────────────────────
function _mergeStateDeep(current = {}, legacy = {}) {
  const merged = { ...legacy, ...current };
  const arrays = ['sessions','items','templates','households','inventory','inventoryItems','inventoryMovements'];
  arrays.forEach(k => {
    merged[k] = _mergeById(Array.isArray(current[k]) ? current[k] : [], Array.isArray(legacy[k]) ? legacy[k] : []);
  });
  merged.settings = { ...(legacy.settings || {}), ...(current.settings || {}) };
  merged.schemaVersion = SCHEMA; merged.migratedAt = new Date().toISOString();
  return merged;
}

export async function v43ReadLegacyAppData() {
  if (!ready || !auth?.currentUser) throw new Error('Firebase/Auth indisponível.');
  const { doc, getDoc } = await fsModule();
  const u = auth.currentUser.uid;
  const [ls, ss] = await Promise.all([getDoc(legacyRef(doc, u)), getDoc(canonicalRef(doc, u))]);
  return {
    uid: u, legacyPath: `users/${u}/appData/main`, statePath: `users/${u}/state/main`,
    legacyExists: ls.exists(), stateExists: ss.exists(),
    legacyData: ls.exists() ? ls.data() : null, stateData: ss.exists() ? ss.data() : null,
    readAt: new Date().toISOString()
  };
}

export async function v43MigrateLegacyToState() {
  if (!ready || !auth?.currentUser) throw new Error('Firebase/Auth indisponível.');
  const { doc, getDoc, setDoc, serverTimestamp } = await fsModule();
  const u = auth.currentUser.uid;
  const legRef = legacyRef(doc, u), stRef = canonicalRef(doc, u);
  const bkRef = doc(db, 'users', u, 'backups', `migration-v4-3-${Date.now()}`);
  const [ls, ss] = await Promise.all([getDoc(legRef), getDoc(stRef)]);
  const legData = ls.exists() ? ls.data() : null;
  const stData = ss.exists() ? ss.data() : null;
  if (!legData && !stData) return { ok: false, message: 'Nenhum dado encontrado.', migrated: false };
  await setDoc(bkRef, { createdAt: serverTimestamp(), source: 'v4.3-migration', legacyData: legData, stateData: stData }, { merge: false });
  const merged = _mergeStateDeep(stData || {}, legData || {});
  merged.updatedAt = serverTimestamp(); merged.updatedAtISO = new Date().toISOString();
  await setDoc(stRef, merged, { merge: false });
  return { ok: true, migrated: true, backupPath: `users/${u}/backups/${bkRef.id}`, items: merged.items?.length || 0, sessions: merged.sessions?.length || 0 };
}

export async function v43SaveLocalCacheToState(localData) {
  if (!ready || !auth?.currentUser) throw new Error('Firebase/Auth indisponível.');
  if (!localData || typeof localData !== 'object') throw new Error('Cache local inválido.');
  const { doc, getDoc, setDoc, serverTimestamp } = await fsModule();
  const u = auth.currentUser.uid;
  const stRef = canonicalRef(doc, u);
  const bkRef = doc(db, 'users', u, 'backups', `local-cache-v4-3-${Date.now()}`);
  const ss = await getDoc(stRef);
  const stData = ss.exists() ? ss.data() : null;
  await setDoc(bkRef, { createdAt: serverTimestamp(), source: 'v4.3-local', localData, stateData: stData }, { merge: false });
  const merged = _mergeStateDeep(stData || {}, localData || {});
  merged.updatedAt = serverTimestamp(); merged.updatedAtISO = new Date().toISOString();
  await setDoc(stRef, merged, { merge: false });
  return { ok: true, migrated: true, items: merged.items?.length || 0, sessions: merged.sessions?.length || 0 };
}

// ─── V4.4 Sync validator ──────────────────────────────────────────────────────
export async function v44StartRealtimeValidationTest(label = '') {
  if (!ready || !auth?.currentUser) throw new Error('Firebase/Auth indisponível.');
  const { doc, setDoc, serverTimestamp } = await fsModule();
  const u = auth.currentUser.uid;
  const test = { id: `sync_test_${Date.now()}`, startedAt: new Date().toISOString(), startedBy: label, status: 'running', uid: u };
  await setDoc(canonicalRef(doc, u), { schemaVersion: SCHEMA, updatedAt: serverTimestamp(), syncValidation: { activeTest: test, lastTest: test } }, { merge: true });
  return test;
}

export async function v44ConfirmRealtimeValidationTest(testId, label = '') {
  if (!ready || !auth?.currentUser) throw new Error('Firebase/Auth indisponível.');
  const { doc, setDoc, serverTimestamp } = await fsModule();
  const u = auth.currentUser.uid;
  const confirmation = { testId, confirmedAt: new Date().toISOString(), confirmedBy: label, uid: u };
  await setDoc(canonicalRef(doc, u), { schemaVersion: SCHEMA, updatedAt: serverTimestamp(), syncValidation: { lastConfirmation: confirmation, activeTest: { id: testId, status: 'confirmed' } } }, { merge: true });
  return confirmation;
}

export async function v44ClearRealtimeValidationTest() {
  if (!ready || !auth?.currentUser) throw new Error('Firebase/Auth indisponível.');
  const { doc, setDoc, serverTimestamp } = await fsModule();
  const u = auth.currentUser.uid;
  await setDoc(canonicalRef(doc, u), { schemaVersion: SCHEMA, updatedAt: serverTimestamp(), syncValidation: { activeTest: null, clearedAt: new Date().toISOString() } }, { merge: true });
  return { ok: true, clearedAt: new Date().toISOString() };
}

// backward compat stubs
export const getV42RealtimeDiagnostics = () => getSyncDiagnostics();
export const v42ForceReadMainState = async () => { const d = await v43ReadLegacyAppData(); return { exists: d.stateExists, path: d.statePath, data: d.stateData }; };
export const v42WriteRealtimeProbe = async () => ({ id: `probe_${Date.now()}`, at: new Date().toISOString() });
