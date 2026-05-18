#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const inputPath = process.argv[2];

if (!inputPath) {
  console.error('Uso: node tools/diagnose-state.mjs caminho/backup-minha-feira.json');
  process.exit(1);
}

const absolutePath = path.resolve(process.cwd(), inputPath);
let data;

try {
  data = JSON.parse(fs.readFileSync(absolutePath, 'utf8'));
} catch (error) {
  console.error(`Nao foi possivel ler JSON: ${absolutePath}`);
  console.error(error.message);
  process.exit(1);
}

const arr = value => Array.isArray(value) ? value.filter(Boolean) : [];
const key = value => String(value || '').trim();
const lower = value => key(value).toLowerCase();

function uniqueById(items) {
  const map = new Map();
  arr(items).forEach((item, index) => {
    const id = key(item?.id) || `__missing_id_${index}`;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(item);
  });
  return map;
}

function countDuplicates(items, label) {
  const duplicates = [];
  uniqueById(items).forEach((group, id) => {
    if (group.length > 1) duplicates.push({ id, count: group.length, label });
  });
  return duplicates;
}

function roleOf(house) {
  return key(house?.role) || (house?.ownerUid ? 'owner?' : '');
}

function diagnoseState(raw) {
  const state = raw?.state && typeof raw.state === 'object' ? raw.state : raw;
  const sessions = arr(state.sessions);
  const items = arr(state.items);
  const households = arr(state.households);
  const templates = arr(state.templates);
  const inventory = arr(state.inventory);
  const members = households.flatMap(h => arr(h.members).map(m => ({ ...m, householdId: h.id, householdName: h.name })));

  const sessionIds = new Set(sessions.map(s => key(s.id)).filter(Boolean));
  const householdIds = new Set(households.map(h => key(h.id)).filter(Boolean));
  const inviteCodes = new Map();
  households.forEach(h => {
    const code = lower(h.inviteCode);
    if (!code) return;
    if (!inviteCodes.has(code)) inviteCodes.set(code, []);
    inviteCodes.get(code).push(h);
  });

  const activeSessionId = key(state.activeSessionId);
  const currentHouseholdId = key(state.currentHouseholdId);

  const problems = [];
  const warnings = [];
  const notes = [];

  if (!households.length) warnings.push('Nenhuma casa encontrada em state.households.');
  if (currentHouseholdId && !householdIds.has(currentHouseholdId)) problems.push(`currentHouseholdId aponta para casa inexistente: ${currentHouseholdId}`);
  if (activeSessionId && !sessionIds.has(activeSessionId)) problems.push(`activeSessionId aponta para sessao inexistente: ${activeSessionId}`);

  households.forEach(h => {
    const id = key(h.id) || '(sem id)';
    if (!key(h.id)) problems.push('Casa sem id.');
    if (!key(h.name)) warnings.push(`Casa ${id} sem nome.`);
    if (!key(h.ownerUid) && roleOf(h) === 'owner') problems.push(`Casa ${id} marcada como owner sem ownerUid.`);
    if (!key(h.ownerUid)) warnings.push(`Casa ${id} sem ownerUid.`);
    if (!key(h.inviteCode) && roleOf(h) === 'owner') warnings.push(`Casa ${id} de owner sem inviteCode.`);
    if (!arr(h.members).length) warnings.push(`Casa ${id} sem membros.`);
  });

  inviteCodes.forEach((group, code) => {
    if (group.length > 1) problems.push(`inviteCode duplicado: ${code} aparece em ${group.length} casas.`);
  });

  sessions.forEach(s => {
    const id = key(s.id) || '(sem id)';
    if (!key(s.id)) problems.push('Sessao sem id.');
    if (!key(s.householdId)) warnings.push(`Sessao ${id} sem householdId.`);
    if (key(s.householdId) && !householdIds.has(key(s.householdId))) problems.push(`Sessao ${id} aponta para householdId inexistente: ${s.householdId}`);
    if (!key(s.ownerUid)) warnings.push(`Sessao ${id} sem ownerUid.`);
    if (!key(s.createdBy)) notes.push(`Sessao ${id} sem createdBy.`);
  });

  items.forEach(i => {
    const id = key(i.id) || '(sem id)';
    const sid = key(i.sessionId);
    if (!key(i.id)) problems.push('Item sem id.');
    if (!sid) problems.push(`Item ${id} sem sessionId.`);
    if (sid && !sessionIds.has(sid)) problems.push(`Item ${id} aponta para sessao inexistente: ${sid}`);
    if (!key(i.householdId)) warnings.push(`Item ${id} sem householdId.`);
    if (key(i.householdId) && !householdIds.has(key(i.householdId))) problems.push(`Item ${id} aponta para householdId inexistente: ${i.householdId}`);
    if (!key(i.ownerUid)) warnings.push(`Item ${id} sem ownerUid.`);
  });

  members.forEach(m => {
    const label = key(m.email) || key(m.uid) || '(sem usuario)';
    if (!key(m.uid)) warnings.push(`Membro ${label} em ${m.householdName || m.householdId} sem uid.`);
    if (!key(m.role)) warnings.push(`Membro ${label} em ${m.householdName || m.householdId} sem role.`);
    if (m.pending && !key(m.email)) warnings.push(`Membro pendente em ${m.householdName || m.householdId} sem e-mail.`);
  });

  const duplicateSessions = countDuplicates(sessions, 'sessions');
  const duplicateItems = countDuplicates(items, 'items');
  const duplicateHouses = countDuplicates(households, 'households');
  duplicateSessions.forEach(d => problems.push(`ID duplicado em sessions: ${d.id} (${d.count}x).`));
  duplicateItems.forEach(d => problems.push(`ID duplicado em items: ${d.id} (${d.count}x).`));
  duplicateHouses.forEach(d => problems.push(`ID duplicado em households: ${d.id} (${d.count}x).`));

  const nativeHouses = households.filter(h => lower(h.name) === 'minha casa' || key(h.id).startsWith('house_'));
  if (nativeHouses.length > 1) warnings.push(`Possivel duplicidade de casa nativa/pessoal: ${nativeHouses.length} casas candidatas.`);

  const pendingMembers = members.filter(m => !!m.pending);
  if (pendingMembers.length) notes.push(`${pendingMembers.length} membro(s) pendente(s). Hoje isso ainda nao representa convite real no Firebase.`);

  return {
    source: absolutePath,
    exportedAt: raw.exportedAt || null,
    schemaVersion: state.schemaVersion || null,
    user: state.user || raw.user || null,
    counts: {
      households: households.length,
      members: members.length,
      pendingMembers: pendingMembers.length,
      sessions: sessions.length,
      items: items.length,
      templates: templates.length,
      inventory: inventory.length
    },
    references: {
      currentHouseholdId: currentHouseholdId || null,
      activeSessionId: activeSessionId || null
    },
    integrity: {
      problems,
      warnings,
      notes
    }
  };
}

function printReport(report) {
  console.log('# Diagnostico read-only do estado\n');
  console.log(`Arquivo: ${report.source}`);
  if (report.exportedAt) console.log(`Exportado em: ${report.exportedAt}`);
  if (report.schemaVersion) console.log(`Schema: ${report.schemaVersion}`);
  if (report.user?.email) console.log(`Usuario: ${report.user.email}`);
  console.log('\n## Contagens');
  Object.entries(report.counts).forEach(([name, value]) => console.log(`- ${name}: ${value}`));
  console.log('\n## Referencias ativas');
  Object.entries(report.references).forEach(([name, value]) => console.log(`- ${name}: ${value || '(vazio)'}`));

  const sections = [
    ['Problemas', report.integrity.problems],
    ['Alertas', report.integrity.warnings],
    ['Notas', report.integrity.notes]
  ];

  sections.forEach(([title, list]) => {
    console.log(`\n## ${title}`);
    if (!list.length) {
      console.log('- Nenhum item encontrado.');
      return;
    }
    list.forEach(item => console.log(`- ${item}`));
  });

  const score = report.integrity.problems.length ? 'CRITICO'
    : report.integrity.warnings.length ? 'ATENCAO'
      : 'OK';
  console.log(`\nResultado: ${score}`);
}

printReport(diagnoseState(data));
