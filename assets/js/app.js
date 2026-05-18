import {
  state, persist, createSession, updateSession, deleteSession,
  addItem, updateItem, deleteItem, sessionItems, activeSession,
  upsertSettings, addInventoryFromSession, activeHousehold,
  setActiveHousehold, upsertHousehold, createTemplate, updateTemplate,
  deleteTemplate, addPreset
} from './core/state.js';
import { money, dateBR, today, num, esc, uid } from './ui/formatters.js';
import { toast } from './ui/toast.js';
import {
  initFirebase, login, register, logout, pushCloud, pullCloud,
  startAutoSync, currentUser, isFirebaseReady, waitForAuthReady,
  createHousehold, joinHouseholdByCode, listJoinRequests,
  approveJoinRequest, refreshHouseholdMeta, getSyncDiagnostics,
  resetPassword
} from './services/firebaseService.js';
import { itemSubtotal, totalsBySession, monthTotal } from './services/calcService.js';

// ─── Globals ──────────────────────────────────────────────────────────────────
const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);

let activePlace = 'Todos';
let syncTimer = null;
let isPullingCloud = false;
// Categoria aberta/fechada na lista de itens (persiste em memória, não no banco)
let openCategories = {};
let openHistoryCards = {};
// Flag para evitar re-render durante interação com inputs
let _suppressRender = false;
let _pendingRenderAll = false;

function isEditingField() {
  return !!document.activeElement?.matches?.('input,select,textarea');
}

function deferRenderAll() {
  _pendingRenderAll = true;
}

function flushDeferredRender() {
  if (!_pendingRenderAll || isEditingField()) return;
  _pendingRenderAll = false;
  renderAll();
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
function boot() {
  wire();
  document.body.classList.add('auth-visible');
  initFirebase().then(async () => {
    startAutoSync();
    await waitForAuthReady().catch(() => null);
    renderShell();
    renderAll();
  }).catch(() => { renderShell(); renderAll(); });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/service-worker.js')
      .then(reg => { reg.update().catch(() => {}); if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' }); })
      .catch(console.warn);
  }
}

// ─── Wire (eventos estáticos — só uma vez) ────────────────────────────────────
function wire() {
  // Nav
  $$('.nav button').forEach(btn => btn.onclick = () => showSection(btn.dataset.section));

  // Auth
  $('#loginBtn').onclick = async () => {
    try {
      toast('Entrando…'); state.forceLocalMode = false;
      await login($('#authEmail').value, $('#authPassword').value);
      renderShell(); renderAll(); toast('Login realizado!');
    } catch (e) { toast(e.message || 'Não consegui entrar.'); }
  };
  $('#registerBtn').onclick = async () => {
    try {
      toast('Criando conta…'); state.forceLocalMode = false;
      await register($('#authEmail').value, $('#authPassword').value);
      renderShell(); renderAll(); toast('Conta criada!');
    } catch (e) { toast(e.message || 'Não consegui criar a conta.'); }
  };
  $('#resetPasswordBtn')?.addEventListener('click', async () => {
    const email = $('#authEmail').value.trim();
    if (!email) return toast('Informe seu e-mail para recuperar a senha.');
    try {
      await resetPassword(email);
      toast('Enviamos o link de recuperação para seu e-mail.');
    } catch (e) { toast(e.message || 'Não consegui enviar a recuperação.'); }
  });
  $('#localModeBtn').onclick = () => {
    state.forceLocalMode = true;
    state.user = { uid: 'local', email: 'modo-local' };
    state.currentHouseholdId = null;
    persist(); renderShell(); renderAll();
  };

  // Sidebar actions
  $('#syncBtn').onclick = syncNow;
  $('#logoutBtn').onclick = () => logout().then(() => { renderShell(); renderAll(); toast('Sessão encerrada.'); }).catch(() => {});

  // Shopping — botões estáticos
  $('#newSessionBtn').onclick = openSessionModal;
  $('#quickAddBtn').onclick = handleQuickAdd;
  $('#quickAddInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); handleQuickAdd(); } });
  // Suprimir re-render enquanto o usuário digita num input qualquer
  document.addEventListener('focusin', e => { if (e.target.matches('input,select,textarea')) _suppressRender = true; });
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      _suppressRender = isEditingField();
      flushDeferredRender();
    }, 180);
  });

  // FAB mobile
  $('#fabQuickAdd').onclick = () => { showSection('shopping'); setTimeout(() => $('#quickAddInput')?.focus(), 80); };
  $('#mobileNewFairBtn').onclick = openSessionModal;

  // Dashboard
  $('#suggestBtn').onclick = repeatLastItems;
  $('#quickFairBtn').onclick = openQuickFairModal;

  // Eventos globais
  window.addEventListener('state-change', () => {
    if (_suppressRender || isEditingField()) { deferRenderAll(); return; }
    renderAll();
  });
  window.addEventListener('auth-change', renderShell);
  window.addEventListener('local-persist', scheduleCloudSync);
  window.addEventListener('online', () => { renderShell(); toast('Internet voltou. Sincronizando…'); });
  window.addEventListener('offline', () => { renderShell(); toast('Offline. Dados salvos localmente.'); });
  window.addEventListener('render-history', renderHistory);
  window.addEventListener('pagehide', () => { if (currentUser() && navigator.onLine) pushCloud({ force: true }).catch(() => {}); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && currentUser() && navigator.onLine) pushCloud({ force: true }).catch(() => {});
  });
}

// ─── Shell ────────────────────────────────────────────────────────────────────
function renderShell() {
  const hasCloud = !!currentUser();
  const hasLocal = !!(state.forceLocalMode && state.user?.uid === 'local');
  const hasUser = hasCloud || hasLocal;

  document.body.classList.toggle('auth-visible', !hasUser);
  $('#authScreen').classList.toggle('hidden', !!hasUser);
  $('#app').classList.toggle('hidden', !hasUser);

  if (!hasUser) return;

  $('#userStatus').textContent = currentUser()?.email || state.user?.email || 'Modo local';
  const hh = activeHousehold();
  const houseEl = $('#householdStatus');
  if (houseEl) houseEl.textContent = currentUser() ? (hh ? hh.name : 'Minha casa') : 'local';

  const diag = getSyncDiagnostics?.();
  const pending = Number(diag?.syncMeta?.pendingWrites || 0);
  const _statusMsg = currentUser()
    ? `Firebase ${navigator.onLine ? '🟢 online' : '🔴 offline'}${pending ? ' · ' + pending + ' pend.' : ''}`
    : (isFirebaseReady() ? 'Modo local' : 'Modo local');
  $('#syncStatus').textContent = _statusMsg;
  const _topEl = $('#syncStatusTop'); if (_topEl) _topEl.textContent = _statusMsg;
  const _mobEl = $('#mobileSync'); if (_mobEl) _mobEl.textContent = _statusMsg;

  // Banner de aviso modo local com pendências
  renderSyncBanner(pending, hasLocal, hasCloud);
}

function renderSyncBanner(pending, hasLocal, hasCloud) {
  let banner = $('#syncBanner');
  const show = (hasLocal && hasCloud) || (pending > 0 && currentUser() && !navigator.onLine);
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'syncBanner';
    banner.className = 'sync-banner hidden';
    $('#app').prepend(banner);
  }
  banner.classList.toggle('hidden', !show);
  if (show) {
    banner.innerHTML = `⚠️ <strong>${pending > 0 ? `${pending} alterações` : 'Dados'} não sincronizados.</strong>
      <button class="btn small" id="syncBannerBtn">Sincronizar agora</button>`;
    $('#syncBannerBtn').onclick = syncNow;
  }
}

// ─── Navigation ───────────────────────────────────────────────────────────────
function showSection(id) {
  const valid = ['dashboard','shopping','purchase','history','family','templates','settings'];
  if (!valid.includes(id)) id = 'dashboard';
  $$('.section').forEach(s => s.classList.remove('active'));
  ($('#' + id) || $('#dashboard')).classList.add('active');
  $$('.nav button').forEach(b => b.classList.toggle('active', b.dataset.section === id));
  const titles = {
    dashboard: 'Dashboard', shopping: 'Feira Atual', purchase: 'Modo Compra',
    history: 'Histórico', family: 'Família', templates: 'Listas Prontas', settings: 'Configurações'
  };
  $('#pageTitle').textContent = titles[id] || 'App';
  // Renderizar só a seção ativa para não destruir inputs de outras abas
  renderSection(id);
}

function renderSection(id) {
  switch(id) {
    case 'dashboard': renderDatalists(); renderDashboard(); break;
    case 'shopping':  renderDatalists(); renderShopping(); break;
    case 'purchase':  renderDatalists(); renderPurchaseMode(); break;
    case 'history':   renderHistory(); break;
    case 'family':    renderFamily(); break;
    case 'templates': renderTemplates(); break;
    case 'settings':  renderSettings(); break;
  }
}

function renderAll() {
  if (_suppressRender || isEditingField()) { deferRenderAll(); return; }
  renderDatalists();
  renderDashboard();
  renderShopping();
  renderPurchaseMode();
  renderHistory();
  renderTemplates();
  // Família e configurações só re-renderizam se estiverem ativas (evita apagar inputs)
  const activeId = $('.section.active')?.id;
  if (activeId === 'family') renderFamily();
  if (activeId === 'settings') renderSettings();
}

// ─── Datalists — nunca dispara renderAll ──────────────────────────────────────
function renderDatalists() {
  if (_suppressRender || isEditingField()) return;
  const set = (id, arr) => {
    const el = $(id); if (!el) return;
    const html = arr.map(x => `<option value="${esc(x)}"></option>`).join('');
    if (el.innerHTML !== html) el.innerHTML = html; // só atualiza se mudou
  };
  set('#categoriesList', state.settings.categories);
  set('#unitsList', state.settings.units);
  set('#placesList', state.settings.places);
  set('#itemSuggestions', [...new Set(state.items.map(i => i.name).filter(Boolean))].slice(0, 120));
  set('#brandsList', [...new Set([...(state.settings.brands || []), ...state.items.map(i => i.brand).filter(Boolean)])].slice(0, 160));
}

// ─── Dashboard (inclui Central Inteligente) ───────────────────────────────────
function renderDashboard() {
  const s = activeSession();
  const t = s ? totalsBySession(s.id) : { total: 0, count: 0, doneCount: 0 };
  const metrics = [
    ['🛒', 'Feira atual', money(t.total), `${t.count} itens lançados`],
    ['✅', 'Comprados', String(t.doneCount), 'itens no carrinho'],
    ['📅', 'Mês atual', money(monthTotal(state.sessions, state.items)), 'total gasto'],
    ['📦', 'Feiras', String(state.sessions.length), 'no histórico']
  ];
  const metricsEl = $('#metrics');
  if (metricsEl) metricsEl.innerHTML = metrics.map(([ico, label, val, sub]) =>
    `<div class="card metric-card">
      <div class="metric-icon">${ico}</div>
      <div class="metric-label">${label}</div>
      <div class="metric-value">${val}</div>
      <div class="metric-sub muted">${sub}</div>
    </div>`).join('');

  const recentEl = $('#recentSessions');
  if (recentEl) recentEl.innerHTML = state.sessions.slice(0, 5).map(s => {
    const tt = totalsBySession(s.id);
    return `<div class="item clickable" data-open-session="${s.id}">
      <div class="item-icon">🧾</div>
      <div>
        <div class="item-title">${esc(s.title)}</div>
        <div class="item-meta">${dateBR(s.date)} • ${esc(s.type)} •
          <span class="status-badge ${s.status === 'closed' ? 'badge-closed' : 'badge-open'}">${s.status === 'closed' ? 'finalizada' : 'aberta'}</span>
        </div>
      </div>
      <div class="item-price">${money(s.realTotal ?? tt.total)}</div>
    </div>`;
  }).join('') || '<div class="empty">Crie sua primeira feira.</div>';

  $$('[data-open-session]').forEach(el => el.onclick = () => {
    state.activeSessionId = el.dataset.openSession; persist(); showSection('shopping');
  });

  // Central Inteligente embaixo
  renderAnalytics();
}

function renderAnalytics() {
  const a = analyticsData();
  const diff = a.monthTotalValue - a.prevTotalValue;
  const diffText = a.prevTotalValue ? `${diff >= 0 ? '+' : ''}${money(diff)} vs mês ant.` : '1º mês com dados';
  const topCat = Object.entries(a.byCategory).sort((x, y) => y[1] - x[1])[0];
  const topPlace = Object.entries(a.byPlace).sort((x, y) => y[1] - x[1])[0];
  const closed = a.sessions.filter(s => s.status === 'closed').length;

  const smartEl = $('#smartSummary');
  if (smartEl) smartEl.innerHTML = `
    <div class="grid cols-2 mini-metrics">
      <div class="mini-card"><span class="pill">Mês</span><strong>${money(a.monthTotalValue)}</strong><small>${diffText}</small></div>
      <div class="mini-card"><span class="pill">Finalizadas</span><strong>${closed}</strong><small>${a.sessions.length} no total</small></div>
      <div class="mini-card"><span class="pill">Cat. líder</span><strong>${esc(topCat?.[0] || '—')}</strong><small>${topCat ? money(topCat[1]) : '—'}</small></div>
      <div class="mini-card"><span class="pill">Local líder</span><strong>${esc(topPlace?.[0] || '—')}</strong><small>${topPlace ? money(topPlace[1]) : '—'}</small></div>
    </div>`;

  const catEl = $('#categoryChart');
  if (catEl) catEl.innerHTML = renderMiniBars(a.byCategory, 'Adicione itens com categoria.');
  const placeEl = $('#placeChart');
  if (placeEl) placeEl.innerHTML = renderMiniBars(a.byPlace, 'Adicione locais de compra.');

  // Recorrência
  const recurrent = Object.values(a.itemGroups)
    .map(g => ({ ...g, avgGap: avgGapDays(g.dates), avgPrice: g.prices.length ? g.prices.reduce((x, p) => x + p.price, 0) / g.prices.length : 0 }))
    .filter(g => g.count >= 2).sort((x, y) => y.count - x.count).slice(0, 10);
  const recurEl = $('#recurrencePanel');
  if (recurEl) recurEl.innerHTML = recurrent.length
    ? recurrent.map(g => `<div class="item">
        <div class="item-icon">🔁</div>
        <div><div class="item-title">${esc(g.name)}</div>
        <div class="item-meta">${g.count}× • ${g.avgGap ? `ciclo ${g.avgGap}d` : ''} • ${money(g.avgPrice)}</div></div>
        <button class="btn small secondary" data-add-recurrent="${esc(g.name)}">Adicionar</button>
      </div>`).join('')
    : '<div class="empty">Compre o mesmo item em 2 feiras para ver aqui.</div>';

  $$('[data-add-recurrent]').forEach(btn => btn.onclick = () => {
    const target = activeSession(); if (!target) return toast('Crie uma feira antes.');
    const g = a.itemGroups[String(btn.dataset.addRecurrent).toLowerCase()]; if (!g) return;
    addItem({ sessionId: target.id, name: g.name, category: g.category, quantity: 1, unit: g.unit, price: Number(g.avgPrice.toFixed(2)), place: target.mainPlace || 'Mercado', note: 'recorrente' });
    showSection('shopping'); toast('Item recorrente adicionado.');
  });

  // Inteligência de preços
  const priceInsights = Object.values(a.itemGroups).filter(g => g.prices.length >= 2).map(g => {
    const sorted = [...g.prices].sort((x, y) => String(x.date).localeCompare(String(y.date)));
    const first = sorted[0].price, last = sorted.at(-1).price, pct = first ? ((last - first) / first) * 100 : 0;
    return { ...g, first, last, pct };
  }).sort((x, y) => Math.abs(y.pct) - Math.abs(x.pct)).slice(0, 8);

  const priceEl = $('#priceIntelligence');
  if (priceEl) priceEl.innerHTML = priceInsights.length
    ? `<table class="table"><thead><tr><th>Item</th><th>1ª vez</th><th>Última</th><th>Var.</th></tr></thead>
        <tbody>${priceInsights.map(g =>
          `<tr><td>${esc(g.name)}</td><td>${money(g.first)}</td><td>${money(g.last)}</td>
           <td><strong class="${g.pct > 10 ? 'danger-text' : g.pct < 0 ? 'green-text' : ''}">${g.pct >= 0 ? '+' : ''}${g.pct.toFixed(1)}%</strong></td></tr>`
        ).join('')}</tbody></table>`
    : '<div class="empty">Compare preços comprando o mesmo item em 2+ feiras.</div>';
}

// ─── Shopping ─────────────────────────────────────────────────────────────────
function renderShopping() {
  if (_suppressRender || isEditingField()) { deferRenderAll(); return; }

  let s = activeSession();
  if (!s && state.user) {
    s = createSession({ title: `Feira ${dateBR(today())}`, date: today(), type: 'Feira semanal', mainPlace: 'Mercado' });
  }
  if (!s) { $('#sessionInfo').innerHTML = '<div class="empty">Entre ou use modo local para começar.</div>'; return; }
  state.activeSessionId = s.id; persist();

  const totals = totalsBySession(s.id);

  // Header da sessão
  $('#sessionInfo').innerHTML = `
    <div class="session-header">
      <div>
        <span class="pill">${esc(s.type)}</span>
        <h3 class="session-title">${esc(s.title)}</h3>
        <p class="muted">📅 ${dateBR(s.date)} •
          <span class="status-badge ${s.status === 'closed' ? 'badge-closed' : 'badge-open'}">${s.status === 'closed' ? 'finalizada' : 'aberta'}</span>
        </p>
        <p class="muted">📍 ${(s.places || []).map(esc).join(', ') || 'Nenhum local'}</p>
      </div>
      <div class="actions flex-wrap">
        <button class="btn small secondary" id="goToPurchaseBtn">⚡ Modo compra</button>
        <button class="btn small secondary" id="openListBuilderBtn">📋 Lista pronta</button>
        <button class="btn small secondary" data-edit-session="${s.id}">✏️ Editar</button>
        <button class="btn small danger" data-del-session="${s.id}">🗑️ Excluir</button>
      </div>
    </div>`;

  $('#goToPurchaseBtn').onclick = () => showSection('purchase');
  $('#openListBuilderBtn').onclick = () => openListBuilderModal();
  $('[data-edit-session]').onclick = () => openSessionModal(s);
  $('[data-del-session]').onclick = () => {
    if (confirm(`Excluir "${s.title}" e todos os seus itens?`)) {
      deleteSession(s.id); renderAll();
    }
  };

  // Abas de local
  const allPlaces = [...new Set(['Todos', ...(s.places || [])])];
  $('#locationTabs').innerHTML = allPlaces.map(p =>
    `<button class="location-tab ${activePlace === p ? 'active' : ''}" data-place="${esc(p)}">
      ${esc(p)}${p !== 'Todos' ? ` <small>${money(totals.byPlace[p] || 0)}</small>` : ''}
      ${p !== 'Todos' ? `<span class="place-remove" data-del-place="${esc(p)}">×</span>` : ''}
    </button>`
  ).join('') + `<button class="location-tab btn-add-place" id="addPlaceBtn">＋ Local</button>`;

  $$('.location-tab[data-place]').forEach(b => b.onclick = ev => {
    if (ev.target?.dataset?.delPlace) { ev.stopPropagation(); deletePlace(ev.target.dataset.delPlace); return; }
    activePlace = b.dataset.place; renderShopping();
  });
  $('#addPlaceBtn').onclick = addPlace;

  // Rótulo do local ativo no formulário
  const placeVal = activePlace !== 'Todos' ? activePlace : (s.mainPlace || 'Mercado');
  const qpEl = $('#quickPlace'); if (qpEl) qpEl.value = placeVal;
  const ipEl = $('#itemPlace'); if (ipEl) ipEl.value = placeVal;

  // Totais sidebar
  const activePlaceTotal = activePlace !== 'Todos' ? (totals.byPlace[activePlace] || 0) : totals.total;
  const ptEl = $('#partialTotal'); if (ptEl) ptEl.textContent = money(totals.total);
  const tmEl = $('#totalMeta'); if (tmEl) tmEl.textContent = `${totals.count} itens • ${totals.doneCount} comprados`;
  const btvEl = $('#bottomTotalValue'); if (btvEl) btvEl.textContent = money(activePlaceTotal);
  const btmEl = $('#bottomTotalMeta'); if (btmEl) btmEl.textContent = activePlace !== 'Todos' ? `${activePlace} • total ${money(totals.total)}` : `${totals.count} itens • ${totals.doneCount} comprados`;
  const placeTotEl = $('#placeTotals');
  if (placeTotEl) placeTotEl.innerHTML = Object.entries(totals.byPlace).map(([p, v]) =>
    `<div class="place-total-row"><span>${esc(p)}</span><strong>${money(v)}</strong></div>`).join('');

  // Botão fechar local atual (se não for "Todos")
  const closeLocalBtn = $('#closeLocalBtn');
  if (closeLocalBtn) {
    closeLocalBtn.classList.toggle('hidden', activePlace === 'Todos');
    closeLocalBtn.onclick = () => openCloseLocalModal(activePlace);
  }

  // Formulário de item — preenchimento rápido
  const addItemBtn = $('#addItemBtn');
  if (addItemBtn) addItemBtn.onclick = handleAddItem;

  // Itens em sanfona por categoria
  renderItemsByCategory(s, totals);
}

function renderItemsByCategory(s, totals) {
  const allItems = sessionItems(s.id)
    .filter(i => activePlace === 'Todos' || (i.place || 'Sem local') === activePlace);

  // Agrupar por categoria
  const groups = {};
  allItems.forEach(i => {
    const cat = i.category || 'Outros';
    if (!groups[cat]) groups[cat] = [];
    groups[cat].push(i);
  });

  // Inicializar estados de abertura (aberto por padrão na primeira vez)
  Object.keys(groups).forEach(cat => {
    if (openCategories[cat] === undefined) openCategories[cat] = true;
  });

  const itemsEl = $('#itemsList');
  if (!itemsEl) return;

  if (!allItems.length) {
    itemsEl.innerHTML = '<div class="empty">Nenhum item neste local. Use o formulário acima para adicionar.</div>';
    return;
  }

  itemsEl.innerHTML = Object.entries(groups).map(([cat, items]) => {
    const catTotal = items.reduce((a, i) => a + itemSubtotal(i), 0);
    const doneCnt = items.filter(i => i.done).length;
    const isOpen = openCategories[cat] !== false;

    return `<details class="cat-accordion ${isOpen ? 'open' : ''}" data-cat="${esc(cat)}" ${isOpen ? 'open' : ''}>
      <summary class="cat-summary">
        <span class="cat-arrow">▸</span>
        <span class="cat-name">${esc(cat)}</span>
        <span class="cat-meta">${doneCnt}/${items.length} • ${money(catTotal)}</span>
      </summary>
      <div class="cat-items">
        ${items.sort((a, b) => Number(a.done) - Number(b.done)).map(i => renderItemRow(i)).join('')}
      </div>
    </details>`;
  }).join('');

  // Persistir estado aberto/fechado sem re-renderizar tudo
  $$('.cat-accordion').forEach(det => {
    det.addEventListener('toggle', () => {
      openCategories[det.dataset.cat] = det.open;
    });
  });

  // Eventos dos itens
  $$('[data-check]').forEach(el => el.onchange = () => {
    updateItem(el.dataset.check, { done: el.checked }); renderItemsByCategory(s, totalsBySession(s.id));
  });
  $$('[data-del-item]').forEach(b => b.onclick = () => { deleteItem(b.dataset.delItem); renderShopping(); });
  $$('[data-edit-item]').forEach(b => b.onclick = () => openItemEdit(b.dataset.editItem));
  $$('[data-dup-item]').forEach(b => b.onclick = () => {
    const it = state.items.find(x => x.id === b.dataset.dupItem);
    if (it) { const { id: _, createdAt: __, ...copy } = it; addItem({ ...copy, done: false }); renderShopping(); }
  });
}

function renderItemRow(i) {
  const last = lastSimilarItem(i.name, i.id);
  return `<div class="item ${i.done ? 'done' : ''}">
    <input type="checkbox" ${i.done ? 'checked' : ''} data-check="${i.id}">
    <div class="item-body">
      <div class="item-title">
        ${esc(i.name)}
        ${i.brand ? `<span class="brand-badge">${esc(i.brand)}</span>` : ''}
        ${i.done ? '<span class="done-badge">✓</span>' : ''}
      </div>
      <div class="item-meta">
        ${esc(i.quantity)} ${esc(i.unit)} • ${money(i.price)} un. • ${esc(i.place || 'Sem local')}
        ${i.note ? ` • <em>${esc(i.note)}</em>` : ''}
        ${last && last.id !== i.id ? `<span class="price-hint">Último: ${money(last.price)}</span>` : ''}
      </div>
    </div>
    <div class="item-right">
      <div class="item-price">${money(itemSubtotal(i))}</div>
      <div class="actions">
        <button class="btn small secondary" data-edit-item="${i.id}" title="Editar">✏️</button>
        <button class="btn small secondary" data-dup-item="${i.id}" title="Duplicar">⧉</button>
        <button class="btn small danger" data-del-item="${i.id}" title="Excluir">✕</button>
      </div>
    </div>
  </div>`;
}

// ─── Fechar local (por aba) ───────────────────────────────────────────────────
function openCloseLocalModal(place) {
  const s = activeSession(); if (!s || place === 'Todos') return;
  const totals = totalsBySession(s.id);
  const expected = totals.byPlace[place] || 0;
  const prev = (s.placeClosures || {})[place] || {};
  modal(`<h3>🏁 Fechar — ${esc(place)}</h3>
    <p class="muted">Previsto: <strong>${money(expected)}</strong></p>
    <div class="form">
      <div class="field"><label>Valor real pago</label>
        <input id="placeRealTotal" inputmode="decimal" value="${String((prev.realTotal ?? expected).toFixed(2)).replace('.', ',')}">
      </div>
      <div class="field"><label>Motivo da diferença</label>
        <select id="placeDiffReason">${state.settings.differenceReasons.map(x => `<option ${prev.reason === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>
      </div>
      <div class="field"><label>Observações</label>
        <textarea id="placeCloseNotes">${esc(prev.notes || '')}</textarea>
      </div>
      <button class="btn green" id="saveCloseLocal">✅ Fechar este local</button>
    </div>`);
  $('#saveCloseLocal').onclick = () => {
    const real = num($('#placeRealTotal').value);
    const closures = { ...(s.placeClosures || {}) };
    closures[place] = { place, expected, realTotal: real, difference: real - expected, reason: $('#placeDiffReason').value, notes: $('#placeCloseNotes').value, closedAt: new Date().toISOString() };
    updateSession(s.id, { placeClosures: closures });
    // Se todos os locais foram fechados, fechar a feira
    const allClosed = (s.places || []).every(p => closures[p]);
    if (allClosed) {
      const total = Object.values(closures).reduce((a, c) => a + (c.realTotal || 0), 0);
      updateSession(s.id, { status: 'closed', realTotal: total, closedAt: new Date().toISOString() });
      closeModal(); renderAll(); toast(`Feira finalizada! Total: ${money(total)}`);
    } else {
      closeModal(); renderShopping(); toast(`Local fechado. Dif.: ${money(real - expected)}`);
    }
  };
}

// ─── Lançamento rápido (sem itens detalhados) ─────────────────────────────────
function openQuickFairModal() {
  const placeOpts = state.settings.places.map(p => `<option>${esc(p)}</option>`).join('');
  const typeOpts = state.settings.shoppingTypes.map(t => `<option>${esc(t)}</option>`).join('');
  modal(`<h3>⚡ Lançar Feira Sem Detalhar Itens</h3>
    <p class="muted">Registre o gasto total de uma ida ao mercado sem precisar listar cada item.</p>
    <div class="form">
      <div class="form-row">
        <div class="field"><label>Título / descrição</label>
          <input id="qfTitle" placeholder="Ex: Compra do mês" value="Feira ${dateBR(today())}">
        </div>
        <div class="field"><label>Data</label>
          <input id="qfDate" type="date" value="${today()}">
        </div>
      </div>
      <div class="form-row">
        <div class="field"><label>Tipo</label><select id="qfType">${typeOpts}</select></div>
        <div class="field"><label>Local principal</label>
          <input id="qfPlace" list="placesList" placeholder="Mercado">
        </div>
      </div>
      <div class="field"><label>💰 Valor total pago</label>
        <input id="qfTotal" inputmode="decimal" placeholder="0,00" style="font-size:22px;font-weight:800;text-align:center">
      </div>
      <div class="field"><label>Observações (opcional)</label>
        <textarea id="qfNotes" placeholder="Ex: pagamento com cartão, promoção..."></textarea>
      </div>
    </div>
    <div class="modal-sticky-bottom">
      <button class="btn green" id="confirmQuickFair">✅ Fechar Feira Sem Detalhar Itens</button>
      <button class="btn secondary" id="cancelQuickFair">Cancelar</button>
    </div>`);
  $('#cancelQuickFair').onclick = closeModal;
  $('#confirmQuickFair').onclick = () => {
    const total = num($('#qfTotal').value);
    if (!total) return toast('Informe o valor total.');
    const place = $('#qfPlace').value.trim() || 'Mercado';
    const s = createSession({
      title: $('#qfTitle').value.trim() || `Feira ${dateBR(today())}`,
      date: $('#qfDate').value || today(),
      type: $('#qfType').value,
      mainPlace: place,
      places: [place]
    });
    updateSession(s.id, {
      status: 'closed', realTotal: total,
      notes: $('#qfNotes').value.trim(),
      closedAt: new Date().toISOString(),
      quickMode: true
    });
    addPreset('places', place);
    closeModal(); renderAll(); toast(`Feira lançada: ${money(total)}`);
  };
}

// ─── Purchase Mode — redesenhado como checklist de mercado ────────────────────
function renderPurchaseMode() {
  const s = activeSession();
  if (!s) {
    $('#purchaseContent').innerHTML = '<div class="empty">Crie ou abra uma feira para usar o Modo Compra.</div>';
    return;
  }
  const totals = totalsBySession(s.id);
  const places = [...new Set(['Todos', ...(s.places || [])])];
  if (!places.includes(activePlace)) activePlace = 'Todos';

  // Cabeçalho com totais
  $('#purchaseTotalGeneral').textContent = money(totals.total);
  $('#purchaseTotalDone').textContent = money(totals.doneTotal);
  $('#purchaseTotalOpen').textContent = money(totals.openTotal);

  // Abas de local
  $('#purchasePlaces').innerHTML = places.map(p =>
    `<button class="location-tab ${activePlace === p ? 'active' : ''}" data-pp="${esc(p)}">
      ${esc(p)}${p !== 'Todos' ? ` <small>${money(totals.byPlace[p] || 0)}</small>` : ''}
    </button>`).join('');
  $$('[data-pp]').forEach(b => b.onclick = () => { activePlace = b.dataset.pp; renderPurchaseMode(); });

  // Lista filtrada por local, agrupada por categoria
  const list = sessionItems(s.id).filter(i => activePlace === 'Todos' || (i.place || 'Sem local') === activePlace);
  const groups = {};
  list.forEach(i => { const c = i.category || 'Outros'; (groups[c] = groups[c] || []).push(i); });

  const pOpen = openCategories;
  $('#purchaseContent').innerHTML = Object.entries(groups).map(([cat, items]) => {
    const catTotal = items.reduce((a, i) => a + itemSubtotal(i), 0);
    const doneCnt = items.filter(i => i.done).length;
    const isOpen = pOpen['pm_' + cat] !== false;
    return `<details class="cat-accordion purchase-accordion ${isOpen ? 'open' : ''}" data-pm-cat="${esc(cat)}" ${isOpen ? 'open' : ''}>
      <summary class="cat-summary">
        <span class="cat-arrow">▸</span>
        <span class="cat-name">${esc(cat)}</span>
        <span class="cat-meta">${doneCnt}/${items.length} • ${money(catTotal)}</span>
        ${doneCnt === items.length ? '<span class="pill" style="font-size:10px">✓ completo</span>' : ''}
      </summary>
      <div class="cat-items">
        ${items.sort((a, b) => Number(a.done) - Number(b.done)).map(i => renderPurchaseItem(i)).join('')}
      </div>
    </details>`;
  }).join('') || '<div class="empty">Sem itens. Adicione na aba Feira Atual.</div>';

  $$('[data-pm-cat]').forEach(det => det.addEventListener('toggle', () => { openCategories['pm_' + det.dataset.pmCat] = det.open; }));

  // Eventos
  $$('[data-pm-check]').forEach(el => el.onchange = () => { updateItem(el.dataset.pmCheck, { done: el.checked }); renderPurchaseMode(); });
  $$('[data-pm-price]').forEach(el => {
    el.onblur = () => { updateItem(el.dataset.pmPrice, { price: num(el.value) }); renderPurchaseMode(); };
    el.onkeydown = e => { if (e.key === 'Enter') el.blur(); };
  });
  $$('[data-pm-edit]').forEach(b => b.onclick = () => openItemEdit(b.dataset.pmEdit));
  $$('[data-pm-del]').forEach(b => b.onclick = () => { deleteItem(b.dataset.pmDel); renderPurchaseMode(); });

  // Botão fechar local
  const closeBtn = $('#purchaseCloseLocal');
  if (closeBtn) {
    closeBtn.classList.toggle('hidden', activePlace === 'Todos');
    closeBtn.onclick = () => openCloseLocalModal(activePlace);
  }
}

function renderPurchaseItem(i) {
  const last = lastSimilarItem(i.name, i.id);
  return `<div class="purchase-item ${i.done ? 'done' : ''}">
    <label class="pm-check-label">
      <input type="checkbox" class="pm-check-input" ${i.done ? 'checked' : ''} data-pm-check="${i.id}">
      <span class="pm-check-box">${i.done ? '✓' : ''}</span>
    </label>
    <div class="pm-info">
      <strong>${esc(i.name)}${i.brand ? ` <em class="brand-badge">${esc(i.brand)}</em>` : ''}</strong>
      <small>${esc(i.quantity)} ${esc(i.unit)} • ${esc(i.place || '')}</small>
      ${last && last.id !== i.id ? `<small class="price-hint">Último: ${money(last.price)}</small>` : ''}
    </div>
    <div class="pm-price-col">
      <small class="muted">subtotal</small>
      <strong>${money(itemSubtotal(i))}</strong>
      <input class="pm-price-input" inputmode="decimal" data-pm-price="${i.id}"
        value="${String(i.price || 0).replace('.', ',')}" placeholder="preço">
    </div>
    <div class="pm-actions">
      <button class="btn small secondary" data-pm-edit="${i.id}">✏️</button>
      <button class="btn small danger" data-pm-del="${i.id}">✕</button>
    </div>
  </div>`;
}

// ─── Histórico — hub completo ─────────────────────────────────────────────────
function renderHistory() {
  const panel = $('#historyPanel'); if (!panel) return;
  panel.querySelectorAll('details[data-hs]').forEach(det => { openHistoryCards[det.dataset.hs] = det.open; });

  // Filtros
  const search = ($('#historySearch')?.value || '').toLowerCase();
  const filterStatus = $('#historyStatus')?.value || 'all';
  let sessions = [...state.sessions];
  if (search) sessions = sessions.filter(s => s.title.toLowerCase().includes(search) || (s.places || []).some(p => p.toLowerCase().includes(search)));
  if (filterStatus !== 'all') sessions = sessions.filter(s => s.status === filterStatus);

  panel.innerHTML = sessions.map(s => {
    const t = totalsBySession(s.id);
    const items = sessionItems(s.id);
    const isOpen = openHistoryCards[s.id] === true;
    return `<details class="history-card card" data-hs="${s.id}" ${isOpen ? 'open' : ''}>
      <summary class="history-summary">
        <div class="history-main">
          <div class="item-title">${esc(s.title)} ${s.quickMode ? '<span class="pill" style="font-size:10px">lançamento rápido</span>' : ''}</div>
          <div class="item-meta">${dateBR(s.date)} • ${esc(s.type)} • ${(s.places || []).map(esc).join(', ')}
            <span class="status-badge ${s.status === 'closed' ? 'badge-closed' : 'badge-open'}" style="margin-left:6px">${s.status === 'closed' ? 'finalizada' : 'aberta'}</span>
          </div>
        </div>
        <div class="history-price">
          <strong>${money(s.realTotal ?? t.total)}</strong>
          ${s.difference != null ? `<small class="${s.difference > 0 ? 'muted' : 'green-text'}">dif. ${money(s.difference)}</small>` : ''}
        </div>
      </summary>
      <div class="history-detail">
        <div class="actions" style="margin-bottom:12px">
          <button class="btn small green" data-open-as-current="${s.id}">📂 Abrir como feira atual</button>
          <button class="btn small secondary" data-edit-session-h="${s.id}">✏️ Editar</button>
          <button class="btn small danger" data-del-session-h="${s.id}">🗑️ Excluir</button>
        </div>
        ${items.length
          ? `<table class="table"><thead><tr><th>Item</th><th>Qtd</th><th>Preço</th><th>Local</th></tr></thead><tbody>
              ${items.map(i => `<tr><td>${esc(i.name)}</td><td>${i.quantity} ${i.unit}</td><td>${money(i.price)}</td><td>${esc(i.place || '—')}</td></tr>`).join('')}
            </tbody></table>`
          : (s.quickMode ? `<p class="muted">Lançamento rápido • Total: <strong>${money(s.realTotal || 0)}</strong>${s.notes ? ` • ${esc(s.notes)}` : ''}</p>`
              : '<div class="empty">Sem itens detalhados.</div>')
        }
      </div>
    </details>`;
  }).join('') || '<div class="empty">Nenhuma feira encontrada.</div>';

  $$('[data-open-as-current]').forEach(btn => btn.onclick = () => {
    const src = state.sessions.find(x => x.id === btn.dataset.openAsCurrent); if (!src) return;
    if (!confirm(`Abrir "${src.title}" como feira atual? Uma nova sessão será criada com os itens desta.`)) return;
    const ns = createSession({ title: src.title + ' (cópia)', date: today(), type: src.type, mainPlace: src.mainPlace, places: [...(src.places || [])] });
    sessionItems(src.id).forEach(i => {
      const { id: _, createdAt: __, sessionId: ___, done: ____, ...copy } = i;
      addItem({ ...copy, sessionId: ns.id, done: false });
    });
    showSection('shopping'); toast('Feira aberta como atual com os itens copiados.');
  });
  $$('[data-edit-session-h]').forEach(btn => btn.onclick = () => {
    const s = state.sessions.find(x => x.id === btn.dataset.editSessionH); if (s) openSessionModal(s);
  });
  $$('[data-del-session-h]').forEach(btn => btn.onclick = () => {
    const s = state.sessions.find(x => x.id === btn.dataset.delSessionH); if (!s) return;
    if (confirm(`Excluir "${s.title}" e todos os seus itens?`)) { deleteSession(s.id); renderHistory(); toast('Feira excluída.'); }
  });
  $$('details[data-hs]').forEach(det => det.addEventListener('toggle', () => {
    openHistoryCards[det.dataset.hs] = det.open;
  }));
}

// ─── Templates ────────────────────────────────────────────────────────────────
function templateSources() {
  const custom = state.templates || [];
  const a = analyticsData();
  const recurring = Object.values(a.itemGroups).filter(g => g.count >= 2).sort((x, y) => y.count - x.count).slice(0, 40);
  const auto = recurring.length ? [{
    id: 'auto_recurring', name: '🤖 Sugestão inteligente (recorrentes)', type: 'Automática', place: '',
    items: recurring.map(g => ({ name: g.name, category: g.category, quantity: 1, unit: g.unit, price: Number((g.totalSpent / Math.max(g.count, 1)).toFixed(2)), place: activeSession()?.mainPlace || 'Mercado' }))
  }] : [];
  const lastSessions = state.sessions.slice(0, 3).map(s => ({
    id: `session_${s.id}`, name: `📋 Base: ${s.title}`, type: 'Histórico', place: s.mainPlace || '',
    items: sessionItems(s.id).map(i => ({ name: i.name, category: i.category, quantity: i.quantity, unit: i.unit, price: i.price, place: i.place, note: i.note }))
  }));
  return [...custom, ...auto, ...lastSessions];
}

function renderTemplates() {
  const panel = $('#templatesPanel'); if (!panel) return;
  const sources = templateSources();
  const custom = state.templates || [];

  panel.innerHTML = `
    <div class="actions" style="margin-bottom:14px">
      <button class="btn" id="buildListBtn">📋 Montar lista para feira atual</button>
      <button class="btn secondary" id="saveCurrentAsTemplateBtn">💾 Salvar feira atual como modelo</button>
      <button class="btn secondary" id="createBlankTemplateBtn">➕ Criar lista em branco</button>
    </div>
    <h3 style="margin:0 0 10px">Listas salvas</h3>
    ${custom.length ? custom.map(t => renderTemplateCard(t)).join('') : '<div class="empty" style="margin-bottom:16px">Nenhuma lista salva ainda.</div>'}
    ${sources.filter(t => !String(t.id).startsWith('tpl_')).length ? `<h3 style="margin:16px 0 10px">Sugeridas e do histórico</h3>
    ${sources.filter(t => !String(t.id).startsWith('tpl_')).map(t => renderTemplateCard(t, false)).join('')}` : ''}`;

  $('#buildListBtn').onclick = () => openListBuilderModal();
  $('#saveCurrentAsTemplateBtn').onclick = saveCurrentAsTemplate;
  $('#createBlankTemplateBtn').onclick = createBlankTemplate;

  $$('[data-use-tpl]').forEach(b => b.onclick = () => openListBuilderModal(b.dataset.useTpl));
  $$('[data-edit-tpl]').forEach(b => b.onclick = () => openTemplateEditModal(b.dataset.editTpl));
  $$('[data-del-tpl]').forEach(b => b.onclick = () => {
    if (confirm('Excluir este modelo?')) { deleteTemplate(b.dataset.delTpl); renderTemplates(); toast('Modelo excluído.'); }
  });
}

function renderTemplateCard(t, editable = true) {
  const byPlace = t.place ? `<span class="pill" style="font-size:10px">📍 ${esc(t.place)}</span>` : '';
  return `<div class="item" style="margin-bottom:8px">
    <div class="item-icon">📝</div>
    <div>
      <div class="item-title">${esc(t.name)} ${byPlace}</div>
      <div class="item-meta">${esc(t.type || 'Modelo')} • ${(t.items || []).length} itens</div>
    </div>
    <div class="actions">
      <button class="btn small secondary" data-use-tpl="${esc(t.id)}">Usar</button>
      ${editable ? `<button class="btn small secondary" data-edit-tpl="${esc(t.id)}">✏️</button>
      <button class="btn small danger" data-del-tpl="${esc(t.id)}">✕</button>` : ''}
    </div>
  </div>`;
}

function saveCurrentAsTemplate() {
  const s = activeSession(); if (!s) return toast('Crie uma feira antes.');
  const items = sessionItems(s.id); if (!items.length) return toast('Adicione itens antes.');
  const name = prompt('Nome do modelo:', s.title); if (!name) return;
  const place = prompt('Local associado (opcional, ex: Atacadão):', s.mainPlace || '') ?? '';
  createTemplate({ name, type: 'Manual', place, items: items.map(i => ({ name: i.name, category: i.category, quantity: i.quantity, unit: i.unit, price: i.price, place: i.place, note: i.note })) });
  toast('Modelo salvo.'); renderTemplates();
}

function createBlankTemplate() {
  const name = prompt('Nome da nova lista:'); if (!name) return;
  const place = prompt('Local associado (opcional, ex: Atacadão):', '') ?? '';
  createTemplate({ name, type: 'Manual', place, items: [] });
  toast('Lista criada.'); renderTemplates();
}

function openTemplateEditModal(id) {
  const t = state.templates?.find(x => x.id === id);
  if (!t) return toast('Modelo não encontrado.');
  modal(`<h3>✏️ Editar: ${esc(t.name)}</h3>
    <div class="form">
      <div class="form-row">
        <div class="field"><label>Nome</label><input id="tplName" value="${esc(t.name)}"></div>
        <div class="field"><label>Local associado</label><input id="tplPlace" list="placesList" value="${esc(t.place || '')}"></div>
      </div>
      <h4 style="margin:12px 0 8px">Itens (${t.items?.length || 0})</h4>
      <div id="tplItems">
        ${(t.items || []).map((it, idx) => `
          <div class="form-row" style="margin-bottom:6px">
            <div class="field"><input data-ti-name="${idx}" value="${esc(it.name)}" placeholder="Nome"></div>
            <div class="field"><input data-ti-cat="${idx}" value="${esc(it.category || '')}" list="categoriesList" placeholder="Categoria"></div>
            <div class="field"><input data-ti-qty="${idx}" value="${esc(it.quantity || 1)}" style="max-width:70px"></div>
            <div class="field"><input data-ti-unit="${idx}" value="${esc(it.unit || 'un')}" list="unitsList" style="max-width:70px"></div>
            <div class="field"><input data-ti-price="${idx}" inputmode="decimal" value="${esc(String(it.price || 0).replace('.', ','))}" style="max-width:90px"></div>
            <button class="btn small danger" data-ti-del="${idx}" style="align-self:end">✕</button>
          </div>`).join('')}
      </div>
      <button class="btn secondary" id="tplAddItem" style="margin-top:8px">＋ Adicionar item</button>
    </div>
    <div class="modal-sticky-bottom">
      <button class="btn green" id="saveTpl">💾 Salvar modelo</button>
      <button class="btn secondary" id="cancelTpl">Cancelar</button>
    </div>`);

  const getItems = () => [...$$('[data-ti-name]')].map((el, idx) => ({
    name: el.value, category: $(`[data-ti-cat="${idx}"]`)?.value || '', quantity: num($(`[data-ti-qty="${idx}"]`)?.value) || 1,
    unit: $(`[data-ti-unit="${idx}"]`)?.value || 'un', price: num($(`[data-ti-price="${idx}"]`)?.value) || 0
  }));

  $('#tplAddItem').onclick = () => {
    const row = document.createElement('div');
    const idx = $$('[data-ti-name]').length;
    row.className = 'form-row'; row.style.marginBottom = '6px';
    row.innerHTML = `<div class="field"><input data-ti-name="${idx}" placeholder="Nome"></div>
      <div class="field"><input data-ti-cat="${idx}" list="categoriesList" placeholder="Categoria"></div>
      <div class="field"><input data-ti-qty="${idx}" value="1" style="max-width:70px"></div>
      <div class="field"><input data-ti-unit="${idx}" value="un" list="unitsList" style="max-width:70px"></div>
      <div class="field"><input data-ti-price="${idx}" inputmode="decimal" value="0" style="max-width:90px"></div>
      <button class="btn small danger" data-ti-del="${idx}" style="align-self:end">✕</button>`;
    $('#tplItems').appendChild(row);
    row.querySelector('[data-ti-name]').focus();
  };
  $('#tplItems').addEventListener('click', e => {
    if (e.target?.dataset?.tiDel !== undefined) e.target.closest('.form-row')?.remove();
  });
  $('#cancelTpl').onclick = closeModal;
  $('#saveTpl').onclick = () => {
    updateTemplate(id, { name: $('#tplName').value, place: $('#tplPlace').value, items: getItems() });
    closeModal(); renderTemplates(); toast('Modelo atualizado.');
  };
}

function openListBuilderModal(preferredId = '') {
  const target = activeSession(); if (!target) return toast('Crie uma feira atual antes.');
  const sources = templateSources();
  const selected = sources.find(t => t.id === preferredId) || sources[0];
  if (!selected) return toast('Ainda não há listas disponíveis.');
  const opts = sources.map(t => `<option value="${esc(t.id)}" ${t.id === selected.id ? 'selected' : ''}>${esc(t.name)} (${(t.items || []).length})</option>`).join('');

  modal(`<div class="modal-sticky-top">
    <h3>📋 Montar lista para feira atual</h3>
    <p class="muted">Destino: <strong>${esc(target.title)}</strong></p>
    <div class="field"><label>Origem</label><select id="builderSource">${opts}</select></div>
    <div class="actions" style="margin-top:8px">
      <button class="btn green" id="applyBuilder">✅ Importar selecionados</button>
      <button class="btn secondary" id="selectAllBuilder">Selecionar todos</button>
      <button class="btn secondary" id="cancelBuilder">Cancelar</button>
    </div>
  </div>
  <div id="builderItems" style="margin-top:12px"></div>`);

  const paint = () => {
    const t = sources.find(x => x.id === $('#builderSource').value) || selected;
    const grouped = {};
    (t.items || []).forEach((it, idx) => { const c = it.category || 'Outros'; (grouped[c] = grouped[c] || []).push({ ...it, idx }); });
    const isOpen = pcat => openCategories['bl_' + pcat] !== false;
    $('#builderItems').innerHTML = Object.entries(grouped).map(([cat, items]) =>
      `<details class="cat-accordion" data-bl-cat="${esc(cat)}" ${isOpen(cat) ? 'open' : ''}>
        <summary class="cat-summary">
          <span class="cat-arrow">▸</span><span class="cat-name">${esc(cat)}</span>
          <span class="cat-meta">${items.length} itens</span>
        </summary>
        <div class="cat-items">
          ${items.map(it => `<label class="template-row">
            <input type="checkbox" data-bi="${it.idx}" checked>
            <span style="flex:1">${esc(it.name)}</span>
            <input data-bq="${it.idx}" value="${esc(it.quantity || 1)}" style="max-width:60px">
            <input data-bu="${it.idx}" value="${esc(it.unit || 'un')}" list="unitsList" style="max-width:60px">
            <input data-bp="${it.idx}" inputmode="decimal" value="${esc(String(it.price || 0).replace('.', ','))}" style="max-width:80px">
          </label>`).join('')}
        </div>
      </details>`).join('') || '<div class="empty">Sem itens.</div>';
    $$('[data-bl-cat]').forEach(det => det.addEventListener('toggle', () => { openCategories['bl_' + det.dataset.blCat] = det.open; }));
  };
  $('#builderSource').onchange = paint; paint();
  $('#selectAllBuilder').onclick = () => $$('[data-bi]').forEach(c => c.checked = true);
  $('#cancelBuilder').onclick = closeModal;
  $('#applyBuilder').onclick = () => {
    const t = sources.find(x => x.id === $('#builderSource').value) || selected;
    let count = 0;
    $$('[data-bi]').forEach(c => {
      if (!c.checked) return;
      const i = t.items[Number(c.dataset.bi)]; if (!i) return;
      const qty = num($(`[data-bq="${c.dataset.bi}"]`)?.value) || 1;
      const unit = $(`[data-bu="${c.dataset.bi}"]`)?.value || 'un';
      const price = num($(`[data-bp="${c.dataset.bi}"]`)?.value) || 0;
      addItem({ sessionId: target.id, name: i.name, category: i.category || guessCategory(i.name), quantity: qty, unit, price, place: i.place || target.mainPlace || 'Mercado', note: 'lista pronta' });
      count++;
    });
    closeModal(); showSection('shopping'); toast(`${count} item(ns) importados para "${target.title}".`);
  };
}

// ─── Família ──────────────────────────────────────────────────────────────────
async function renderFamily() {
  const panel = $('#familyPanel'); if (!panel) return;
  const user = currentUser();
  const h = activeHousehold();
  const houses = state.households || [];
  const activeHouseName = h?.name || 'Nenhuma casa ativa';
  const totalMembers = h?.members?.length || 0;
  const pendingMembers = (h?.members || []).filter(m => m.pending).length;

  panel.innerHTML = `
    <div class="family-layout">
      <div class="family-main">
        <div class="card-soft family-card">
          <div class="family-card-head">
            <div>
              <h3>🏠 Casas / Ambientes</h3>
              <p class="muted">Casa ativa: <strong>${esc(activeHouseName)}</strong></p>
            </div>
            <span class="pill">${houses.length} casa(s)</span>
          </div>
          <div id="housesList" class="family-list">
            ${houses.map(x => `<div class="family-house ${x.id === state.currentHouseholdId ? 'is-active' : ''}">
              <div class="family-house-body">
                <div class="item-title">${x.id === state.currentHouseholdId ? '▶ ' : ''}${esc(x.name || 'Casa sem nome')}</div>
                <div class="item-meta">${x.role === 'owner' ? '👑 Dono' : x.role === 'admin' ? '⚙️ Admin' : '✏️ Editor'}</div>
              </div>
              <div class="family-actions">
                <button class="btn small secondary" data-switch-house="${esc(x.id)}">Usar</button>
                <button class="btn small secondary" data-edit-house="${esc(x.id)}" title="Renomear">✏️</button>
                <button class="btn small secondary" data-clone-house="${esc(x.id)}" title="Clonar">⧉</button>
                ${x.role === 'owner' ? `<button class="btn small danger" data-del-house="${esc(x.id)}" title="Excluir">🗑️</button>` : ''}
              </div>
            </div>`).join('') || '<div class="empty">Nenhuma casa criada.</div>'}
          </div>
          <div class="form family-create-form">
            <div class="field"><label>Nome da nova casa</label><input id="newHouseName" placeholder="Casa da Família Silva"></div>
            <button class="btn" id="createHouseBtn" ${user ? '' : 'disabled title="Faça login primeiro"'}>＋ Criar casa</button>
          </div>
        </div>
      </div>
      <aside class="family-side">
        <div class="card-soft family-card">
          <div class="family-card-head">
            <div>
              <h3>👤 Adicionar membro</h3>
              <p class="muted">Convide por e-mail ou use o código da casa.</p>
            </div>
          </div>
          <div class="form">
            <div class="field"><label>E-mail do membro</label><input id="memberEmail" type="email" placeholder="pessoa@email.com"></div>
            <button class="btn secondary" id="addMemberByEmailBtn" ${user ? '' : 'disabled'}>Adicionar por e-mail</button>
          </div>
          <hr class="family-divider">
          <div class="form">
            <div class="field"><label>Código de convite</label><input id="joinCode" placeholder="CASA-ABC123"></div>
            <button class="btn secondary" id="joinHouseBtn" ${user ? '' : 'disabled'}>Entrar com código</button>
          </div>
          ${h?.inviteCode ? `<div class="copy-box"><small>Código desta casa</small><strong>${esc(h.inviteCode)}</strong><p class="muted">Compartilhe para convidar.</p></div>` : ''}
        </div>
      </aside>
    </div>
    <div class="card family-members-card">
      <div class="family-card-head">
        <div>
          <h3>👥 Membros da casa ativa</h3>
          <p class="muted">${esc(activeHouseName)}</p>
        </div>
        <div class="family-stats">
          <span><strong>${totalMembers}</strong> membro(s)</span>
          <span><strong>${pendingMembers}</strong> pendente(s)</span>
        </div>
      </div>
      <div id="membersPanel">${renderMembersHtml(h)}</div>
      <div id="requestsPanel"><div class="muted" style="font-size:13px">Carregando solicitações…</div></div>
    </div>`;

  $$('[data-switch-house]').forEach(b => b.onclick = async () => {
    setActiveHousehold(b.dataset.switchHouse);
    try { await pullCloud(); } catch {}
    renderFamily(); toast('Casa ativa alterada.');
  });
  $$('[data-edit-house]').forEach(b => b.onclick = () => {
    const house = state.households.find(x => x.id === b.dataset.editHouse); if (!house) return;
    const newName = prompt('Novo nome da casa:', house.name); if (!newName) return;
    upsertHousehold({ ...house, name: newName }); renderFamily(); toast('Casa renomeada.');
  });
  $$('[data-clone-house]').forEach(b => b.onclick = () => {
    const src = state.households.find(x => x.id === b.dataset.cloneHouse); if (!src) return;
    const newName = prompt('Nome da cópia:', src.name + ' (cópia)'); if (!newName) return;
    const newHouse = { ...src, id: `house_${uid()}`, name: newName, createdAt: new Date().toISOString() };
    upsertHousehold(newHouse); renderFamily(); toast('Casa clonada.');
  });
  $$('[data-del-house]').forEach(b => b.onclick = () => {
    const house = state.households.find(x => x.id === b.dataset.delHouse); if (!house) return;
    if (!confirm(`Excluir "${house.name}"? Esta ação não pode ser desfeita.`)) return;
    state.households = state.households.filter(x => x.id !== house.id);
    if (state.currentHouseholdId === house.id) state.currentHouseholdId = state.households[0]?.id || null;
    persist(); renderFamily(); toast('Casa excluída.');
  });
  $('#createHouseBtn')?.addEventListener('click', async () => {
    try {
      const name = $('#newHouseName').value.trim() || 'Minha casa';
      await createHousehold(name); renderFamily(); toast('Casa criada.');
    } catch (e) { toast(e.message || 'Erro ao criar casa.'); }
  });
  $('#addMemberByEmailBtn')?.addEventListener('click', () => {
    const email = $('#memberEmail').value.trim(); if (!email) return toast('Informe o e-mail.');
    if (!h) return toast('Selecione uma casa ativa primeiro.');
    const already = (h.members || []).some(m => m.email === email);
    if (already) return toast('Este e-mail já é membro.');
    upsertHousehold({ ...h, members: [...(h.members || []), { uid: `pending_${uid()}`, email, role: 'editor', pending: true }] });
    renderFamily(); toast(`Convite registrado para ${email}. Eles precisam entrar com o código.`);
  });
  $('#joinHouseBtn')?.addEventListener('click', async () => {
    try {
      const res = await joinHouseholdByCode($('#joinCode').value);
      renderFamily(); toast(res.status === 'joined' ? 'Entrou na casa.' : 'Solicitação enviada.');
    } catch (e) { toast(e.message || 'Código inválido.'); }
  });

  if (h && user) {
    try {
      const reqs = await listJoinRequests();
      $('#requestsPanel').innerHTML = reqs.length
        ? reqs.map(r => `<div class="item"><div><div class="item-title">${esc(r.email || r.uid)}</div><div class="item-meta">Solicitou acesso</div></div>
            <button class="btn small green" data-approve="${esc(r.uid)}">Aprovar</button></div>`).join('')
        : '<div class="muted" style="font-size:13px;margin-top:8px">Sem solicitações pendentes.</div>';
      $$('[data-approve]').forEach(b => b.onclick = async () => {
        try { await approveJoinRequest(b.dataset.approve, 'editor'); renderFamily(); toast('Acesso aprovado.'); }
        catch (e) { toast(e.message); }
      });
    } catch { $('#requestsPanel').innerHTML = '<div class="muted" style="font-size:13px">Sem permissão para ver solicitações.</div>'; }
  }
}

function renderMembersHtml(h) {
  if (!h?.members?.length) return '<div class="empty">Sem membros cadastrados.</div>';
  return `<table class="table"><thead><tr><th>Usuário</th><th>Papel</th><th>Status</th></tr></thead>
    <tbody>${h.members.map(m => `<tr>
      <td>${esc(m.email || m.uid)}</td>
      <td>${m.role === 'owner' ? '👑 Dono' : m.role === 'admin' ? '⚙️ Admin' : '✏️ Editor'}</td>
      <td>${m.pending ? '<span class="pill">pendente</span>' : '✅ ativo'}</td>
    </tr>`).join('')}</tbody></table>`;
}

// ─── Configurações ────────────────────────────────────────────────────────────
function renderSettings() {
  const panel = $('#settingsPanel'); if (!panel) return;
  // Só renderiza se o painel estiver vazio (evita apagar o que o usuário digitou)
  if (panel.querySelector('#setCats')) return;

  panel.innerHTML = `
    <div class="grid cols-2">
      <div class="form">
        <div class="field"><label>Categorias (uma por linha)</label>
          <textarea id="setCats" rows="6">${state.settings.categories.join('\n')}</textarea>
        </div>
        <div class="field"><label>Unidades</label>
          <textarea id="setUnits" rows="4">${state.settings.units.join('\n')}</textarea>
        </div>
        <div class="field"><label>Tipos de feira</label>
          <textarea id="setTypes" rows="4">${state.settings.shoppingTypes.join('\n')}</textarea>
        </div>
        <div class="field"><label>Locais sugeridos</label>
          <textarea id="setPlaces" rows="4">${state.settings.places.join('\n')}</textarea>
        </div>
        <div class="field"><label>Marcas sugeridas</label>
          <textarea id="setBrands" rows="3">${(state.settings.brands || []).join('\n')}</textarea>
        </div>
        <div class="actions">
          <button class="btn" id="saveSettings">💾 Salvar configurações</button>
        </div>
      </div>
      <div>
        <div class="card-soft" style="margin-bottom:16px">
          <h3>📤 Backup de dados</h3>
          <p class="muted">Exporte ou importe todos os seus dados.</p>
          <div class="actions">
            <button class="btn secondary" id="exportJsonBtn">📤 Exportar JSON</button>
            <label class="btn secondary" style="cursor:pointer">
              📥 Importar JSON
              <input type="file" id="importJsonFile" accept=".json" style="display:none">
            </label>
          </div>
        </div>
        <div class="card-soft">
          <h3>ℹ️ Sobre o app</h3>
          <div class="insight-list">
            <div class="insight"><strong>🔄 Sincronização</strong><p>Automática a cada alteração quando logado e online.</p></div>
            <div class="insight"><strong>📱 PWA / Offline</strong><p>O app funciona sem internet e sincroniza ao reconectar.</p></div>
          </div>
        </div>
      </div>
    </div>`;

  $('#saveSettings').onclick = () => {
    upsertSettings({
      categories: getLines('#setCats'), units: getLines('#setUnits'),
      shoppingTypes: getLines('#setTypes'), places: getLines('#setPlaces'),
      brands: getLines('#setBrands')
    });
    // Limpar para forçar re-render na próxima visita
    panel.innerHTML = '';
    renderSettings();
    toast('Configurações salvas.');
  };
  $('#exportJsonBtn').onclick = exportJsonBackup;
  $('#importJsonFile').onchange = importJsonBackup;
}

// ─── Analytics helpers ────────────────────────────────────────────────────────
function analyticsData() {
  const currentMonth = today().slice(0, 7);
  const prevMonth = (() => { const d = new Date(today()); d.setMonth(d.getMonth() - 1); return d.toISOString().slice(0, 7); })();
  const sessions = [...state.sessions].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const items = state.items || [];
  const byCategory = {}, byPlace = {}, byMonth = {}, itemGroups = {};

  sessions.forEach(s => {
    const k = String(s.date).slice(0, 7);
    const t = s.realTotal ?? sessionItems(s.id).reduce((a, i) => a + itemSubtotal(i), 0);
    byMonth[k] = (byMonth[k] || 0) + Number(t);
  });
  items.forEach(i => {
    const sub = itemSubtotal(i);
    byCategory[i.category || 'Sem categoria'] = (byCategory[i.category || 'Sem categoria'] || 0) + sub;
    byPlace[i.place || 'Sem local'] = (byPlace[i.place || 'Sem local'] || 0) + sub;
    const key = String(i.name || '').trim().toLowerCase(); if (!key) return;
    if (!itemGroups[key]) itemGroups[key] = { name: i.name, count: 0, totalQty: 0, totalSpent: 0, prices: [], dates: [], unit: i.unit || 'un', category: i.category || 'Outros' };
    itemGroups[key].count++;
    itemGroups[key].totalQty += Number(i.quantity) || 0;
    itemGroups[key].totalSpent += sub;
    if (Number(i.price) > 0) itemGroups[key].prices.push({ price: Number(i.price), date: state.sessions.find(s => s.id === i.sessionId)?.date || today() });
    itemGroups[key].dates.push(state.sessions.find(s => s.id === i.sessionId)?.date || today());
  });
  return { sessions, items, byCategory, byPlace, byMonth, itemGroups, currentMonth, prevMonth, monthTotalValue: byMonth[currentMonth] || 0, prevTotalValue: byMonth[prevMonth] || 0 };
}

function avgGapDays(dates) {
  const ds = [...new Set(dates.filter(Boolean))].sort().map(d => new Date(d + 'T00:00:00'));
  if (ds.length < 2) return null;
  const gaps = []; for (let i = 1; i < ds.length; i++) gaps.push(Math.round((ds[i] - ds[i - 1]) / 86400000));
  return Math.round(gaps.reduce((a, b) => a + b) / gaps.length);
}

function renderMiniBars(obj, empty = 'Sem dados.') {
  const entries = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).slice(0, 8);
  if (!entries.length) return `<div class="empty">${empty}</div>`;
  const max = Math.max(...entries.map(([, v]) => v), 1);
  return `<div class="bars">${entries.map(([k, v]) =>
    `<div class="bar-row">
      <div class="bar-head"><span>${esc(k)}</span><strong>${money(v)}</strong></div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.max(4, (v / max) * 100)}%"></div></div>
    </div>`).join('')}</div>`;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function lastSimilarItem(name, ignoreId) {
  const n = String(name || '').trim().toLowerCase();
  return n ? (state.items.find(i => i.id !== ignoreId && String(i.name || '').trim().toLowerCase() === n && Number(i.price) > 0) || null) : null;
}

function guessCategory(name) {
  const n = String(name || '').toLowerCase();
  const found = state.items.find(i => String(i.name || '').toLowerCase() === n && i.category);
  if (found) return found.category;
  const rules = [
    ['Carnes', ['carne', 'frango', 'peito', 'bife', 'acém', 'charque', 'costela', 'linguiça', 'coxinha']],
    ['Hortifruti', ['tomate', 'cebola', 'batata', 'banana', 'maçã', 'coentro', 'alface', 'laranja', 'limão', 'cenoura', 'alho']],
    ['Frios e laticínios', ['leite', 'queijo', 'iogurte', 'manteiga', 'nata', 'creme de leite', 'requeijão']],
    ['Limpeza', ['detergente', 'sabão', 'água sanitária', 'multiuso', 'desinfetante', 'esponja', 'palha', 'amaciante']],
    ['Higiene', ['sabonete', 'shampoo', 'papel higiênico', 'creme dental', 'desodorante', 'absorvente', 'fio dental']],
    ['Bebidas', ['refrigerante', 'suco', 'água', 'cerveja', 'vinho', 'energético', 'café', 'chá', 'achocolatado']],
    ['Mercearia', ['arroz', 'feijão', 'macarrão', 'aveia', 'biscoito', 'bolacha', 'molho', 'sal', 'açúcar', 'farinha', 'azeite', 'óleo']]
  ];
  return rules.find(([, words]) => words.some(w => n.includes(w)))?.[0] || 'Outros';
}

function parseQuickText(raw) {
  let text = String(raw || '').trim().replace(/\s+/g, ' ');
  let price = 0, quantity = 1, unit = 'un';
  const priceMatch = [...text.matchAll(/(?:r\$\s*)?(\d+[,.]\d{2})(?!\S)/gi)].pop();
  if (priceMatch) { price = num(priceMatch[1]); text = (text.slice(0, priceMatch.index) + text.slice(priceMatch.index + priceMatch[0].length)).trim(); }
  const units = (state.settings.units || []).join('|').replace(/\./g, '\\.');
  if (units) {
    const qtyMatch = text.match(new RegExp(`(?:^|\\s)(\\d+(?:[,.]\\d+)?)\\s*(${units})(?:\\s|$)`, 'i'));
    if (qtyMatch) { quantity = num(qtyMatch[1]); unit = qtyMatch[2]; text = text.replace(qtyMatch[0], ' ').trim(); }
  }
  const multiMatch = text.match(/(?:^|\s)(\d+)\s*x\s*/i);
  if (multiMatch && quantity === 1) { quantity = num(multiMatch[1]); unit = 'un'; text = text.replace(multiMatch[0], ' ').trim(); }
  return { name: text.trim() || raw, quantity, unit, price };
}

function rememberPresets(data) {
  addPreset('categories', data.category);
  addPreset('units', data.unit);
  addPreset('places', data.place);
  if (data.brand) addPreset('brands', data.brand);
}

function handleQuickAdd() {
  const s = activeSession(); if (!s) return toast('Crie uma feira primeiro.');
  const raw = $('#quickAddInput').value.trim(); if (!raw) return toast('Digite: nome qty preço');
  const parsed = parseQuickText(raw);
  const place = ($('#quickPlace')?.value?.trim() || s.mainPlace || 'Mercado');
  if (!s.places.includes(place)) { s.places.push(place); }
  const data = { sessionId: s.id, name: parsed.name, category: guessCategory(parsed.name), quantity: parsed.quantity, unit: parsed.unit, price: parsed.price, place, brand: '' };
  rememberPresets(data); addItem(data);
  $('#quickAddInput').value = ''; renderShopping(); $('#quickAddInput').focus();
}

function handleAddItem() {
  const s = activeSession(); if (!s) return toast('Crie uma feira primeiro.');
  const name = $('#itemName')?.value.trim(); if (!name) return toast('Informe o nome.');
  const place = $('#itemPlace')?.value.trim() || s.mainPlace || 'Mercado';
  if (!s.places.includes(place)) s.places.push(place);
  const data = {
    sessionId: s.id, name, category: $('#itemCategory')?.value.trim() || guessCategory(name),
    quantity: num($('#itemQty')?.value) || 1, unit: $('#itemUnit')?.value.trim() || 'un',
    price: num($('#itemPrice')?.value), place, brand: $('#itemBrand')?.value.trim() || '',
    note: $('#itemNote')?.value.trim() || ''
  };
  rememberPresets(data); addItem(data);
  ['#itemName','#itemPrice','#itemBrand','#itemNote'].forEach(id => { const el = $(id); if (el) el.value = ''; });
  const qEl = $('#itemQty'); if (qEl) qEl.value = '1';
  renderShopping(); $('#itemName')?.focus();
}

function addPlace() {
  const s = activeSession(); if (!s) return;
  const p = prompt('Nome do novo local de compra:');
  if (!p?.trim()) return;
  if (!s.places.includes(p.trim())) {
    s.places.push(p.trim()); addPreset('places', p.trim());
    activePlace = p.trim(); persist(); renderShopping();
  }
}

function deletePlace(place) {
  const s = activeSession(); if (!s || !place || place === 'Todos') return;
  const linked = sessionItems(s.id).filter(i => (i.place || 'Sem local') === place);
  if (!confirm(`Remover local "${place}"?${linked.length ? ` ${linked.length} item(ns) serão movidos para "Sem local".` : ''}`)) return;
  // Atualizar a sessão no state
  const idx = state.sessions.findIndex(x => x.id === s.id);
  if (idx >= 0) state.sessions[idx].places = (state.sessions[idx].places || []).filter(p => p !== place);
  linked.forEach(i => updateItem(i.id, { place: 'Sem local' }));
  if (activePlace === place) activePlace = 'Todos';
  persist(); renderShopping(); toast('Local removido.');
}

function repeatLastItems() {
  const target = activeSession();
  const previous = state.sessions.find(s => s.id !== target?.id);
  if (!target || !previous) return toast('Nenhuma feira anterior para repetir.');
  sessionItems(previous.id).forEach(i => {
    const { id: _, createdAt: __, done: ___, sessionId: ____, ...copy } = i;
    addItem({ ...copy, sessionId: target.id, done: false });
  });
  showSection('shopping'); toast('Itens copiados da feira anterior.');
}

// ─── Modais ───────────────────────────────────────────────────────────────────
function openSessionModal(existing = null) {
  const s = existing || {};
  const types = state.settings.shoppingTypes.map(x => `<option ${s.type === x ? 'selected' : ''}>${esc(x)}</option>`).join('');
  modal(`<h3>${existing ? '✏️ Editar' : '➕ Nova'} feira</h3>
    <div class="form">
      <div class="field"><label>Título</label>
        <input id="mTitle" value="${esc(s.title || `Feira ${dateBR(today())}`)}" placeholder="Ex: Feira semanal">
      </div>
      <div class="form-row">
        <div class="field"><label>Data</label><input id="mDate" type="date" value="${esc(s.date || today())}"></div>
        <div class="field"><label>Tipo</label><select id="mType">${types}</select></div>
        <div class="field"><label>Local principal</label><input id="mPlace" list="placesList" value="${esc(s.mainPlace || 'Mercado')}"></div>
        <div class="field"><label>Locais extras</label><input id="mPlaces" value="${esc((s.places || []).filter(p => p !== s.mainPlace).join(', '))}" placeholder="Açougue, Feira livre"></div>
      </div>
    </div>
    <div class="modal-sticky-bottom">
      <button class="btn green" id="saveSession">💾 Salvar</button>
      <button class="btn secondary" id="cancelSession">Cancelar</button>
    </div>`);
  $('#cancelSession').onclick = closeModal;
  $('#saveSession').onclick = () => {
    const main = $('#mPlace').value.trim() || 'Mercado';
    const extras = $('#mPlaces').value.split(',').map(x => x.trim()).filter(Boolean);
    const places = [...new Set([main, ...extras])];
    places.forEach(p => addPreset('places', p));
    addPreset('shoppingTypes', $('#mType').value);
    const payload = { title: $('#mTitle').value.trim() || 'Nova feira', type: $('#mType').value, date: $('#mDate').value || today(), mainPlace: main, places };
    if (existing) updateSession(existing.id, payload);
    else createSession(payload);
    closeModal(); showSection('shopping'); renderAll();
  };
}

function openItemEdit(id) {
  const i = state.items.find(x => x.id === id); if (!i) return;
  modal(`<h3>✏️ Editar item</h3>
    <div class="form">
      <div class="form-row">
        <div class="field"><label>Item</label><input id="eName" value="${esc(i.name)}"></div>
        <div class="field"><label>Categoria</label><input id="eCat" value="${esc(i.category || '')}" list="categoriesList"></div>
        <div class="field"><label>Qtd</label><input id="eQty" inputmode="decimal" value="${esc(i.quantity)}"></div>
        <div class="field"><label>Unidade</label><input id="eUnit" value="${esc(i.unit)}" list="unitsList"></div>
      </div>
      <div class="form-row">
        <div class="field"><label>Preço un.</label><input id="ePrice" inputmode="decimal" value="${esc(i.price)}"></div>
        <div class="field"><label>Local</label><input id="ePlace" value="${esc(i.place || '')}" list="placesList"></div>
        <div class="field"><label>Marca</label><input id="eBrand" value="${esc(i.brand || '')}" list="brandsList"></div>
        <div class="field"><label>Observação</label><input id="eNote" value="${esc(i.note || '')}"></div>
      </div>
    </div>
    <div class="modal-sticky-bottom">
      <button class="btn green" id="saveItem">💾 Salvar</button>
      <button class="btn secondary" id="cancelItem">Cancelar</button>
    </div>`);
  $('#cancelItem').onclick = closeModal;
  $('#saveItem').onclick = () => {
    const data = { name: $('#eName').value, category: $('#eCat').value, quantity: num($('#eQty').value) || 1, unit: $('#eUnit').value, price: num($('#ePrice').value), place: $('#ePlace').value, brand: $('#eBrand')?.value || '', note: $('#eNote')?.value || '' };
    rememberPresets(data); updateItem(id, data); closeModal(); renderShopping();
  };
}

// ─── Sync ─────────────────────────────────────────────────────────────────────
function scheduleCloudSync() {
  if (isPullingCloud || window.__GFD_APPLYING_CLOUD || !navigator.onLine || !isFirebaseReady() || !currentUser()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => pushCloud({ force: true }).then(() => renderShell()).catch(console.warn), 900);
}

async function syncNow() {
  if (!currentUser()) return toast('Entre na conta para sincronizar.');
  try {
    toast('Sincronizando…');
    await pushCloud({ force: true });
    isPullingCloud = true;
    await pullCloud();
    isPullingCloud = false;
    renderAll(); renderShell(); toast('Sincronizado com Firebase! ✅');
  } catch (e) {
    isPullingCloud = false;
    toast(e?.code === 'permission-denied' ? 'Firebase negou acesso. Verifique as regras do Firestore.' : `Erro ao sincronizar: ${e?.message || e}`);
  }
}

// ─── JSON backup ──────────────────────────────────────────────────────────────
function exportJsonBackup() {
  const payload = { exportedAt: new Date().toISOString(), user: currentUser() ? { uid: currentUser().uid, email: currentUser().email } : state.user, settings: state.settings, sessions: state.sessions, items: state.items, inventory: state.inventory, templates: state.templates };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `backup-minha-feira-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  toast('Backup exportado!');
}

function importJsonBackup(e) {
  const file = e.target.files?.[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    try {
      const data = JSON.parse(ev.target.result);
      if (!data.sessions && !data.items) return toast('Arquivo inválido ou não reconhecido.');
      const mode = confirm('Importar: OK = substituir tudo, Cancelar = mesclar com dados atuais.');
      if (mode) {
        // Substituir
        if (Array.isArray(data.sessions)) state.sessions = data.sessions;
        if (Array.isArray(data.items)) state.items = data.items;
        if (Array.isArray(data.templates)) state.templates = data.templates;
        if (data.settings) upsertSettings(data.settings);
      } else {
        // Mesclar
        const existIds = new Set(state.sessions.map(s => s.id));
        (data.sessions || []).forEach(s => { if (!existIds.has(s.id)) state.sessions.push(s); });
        const existItemIds = new Set(state.items.map(i => i.id));
        (data.items || []).forEach(i => { if (!existItemIds.has(i.id)) state.items.push(i); });
        const existTplIds = new Set((state.templates || []).map(t => t.id));
        (data.templates || []).forEach(t => { if (!existTplIds.has(t.id)) state.templates.push(t); });
      }
      persist(); renderAll(); toast(`JSON importado. ${data.sessions?.length || 0} feiras, ${data.items?.length || 0} itens.`);
    } catch { toast('Erro ao ler o arquivo. Verifique se é um JSON válido.'); }
  };
  reader.readAsText(file);
  e.target.value = ''; // reset para permitir reimportar
}

// ─── Utils ────────────────────────────────────────────────────────────────────
function getLines(sel) { return ($(sel)?.value || '').split('\n').map(x => x.trim()).filter(Boolean); }

function modal(content) {
  const root = $('#modalRoot');
  root.innerHTML = `<div class="modal"><div class="modal-card">
    <div class="modal-head"><div></div><button class="close" id="closeModalBtn">✕ Fechar</button></div>
    <div class="modal-body">${content}</div>
  </div></div>`;
  $('#closeModalBtn').onclick = closeModal;
  root.querySelector('.modal').onclick = e => { if (e.target === root.querySelector('.modal')) closeModal(); };
}
function closeModal() { $('#modalRoot').innerHTML = ''; }

// ─── Boot ─────────────────────────────────────────────────────────────────────
boot();
