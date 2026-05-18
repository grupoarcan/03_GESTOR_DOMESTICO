# Auditoria Estrutural - Gestor Domestico

Data: 2026-05-18
Escopo: Firebase, estado local, sessoes, autenticacao, casas e convites.
Regra de trabalho: documentar antes de refatorar; preservar app funcional; evitar reescrita total.

## 1. Resumo Executivo

O app esta em uma transicao importante: nasceu como um app de feira com sincronizacao por usuario, mas a UI e o fluxo de Familia ja apontam para um sistema multiusuario real.

Hoje, o Firebase ainda esta modelado como dados privados por usuario. A camada de casas e convites existe principalmente no estado local/cloud do proprio usuario, sem entidade compartilhada central, sem resolucao real de convite entre contas e sem permissao server-side por casa.

Conclusao: nao devemos reorganizar Firebase agora. O caminho seguro e primeiro mapear, depois introduzir entidades novas de forma paralela e compativel com o legado.

## 2. Estrutura Atual do Firebase

### Projeto

- Project ID: `gestao-de-feira-e-domestica`
- Auth domain: `gestao-de-feira-e-domestica.firebaseapp.com`
- Config local: `firebase-config.js`

### Firestore Rules Atuais

Arquivo: `firestore.rules`

```js
match /users/{userId}/{document=**} {
  allow read, write: if request.auth != null && request.auth.uid == userId;
}
```

Efeito pratico:

- Cada usuario so acessa sua propria arvore `users/{uid}`.
- Nao existe permissao real para acessar uma casa compartilhada por outro usuario.
- O modelo atual impede, corretamente, vazamento entre usuarios, mas tambem impede colaboracao real entre contas.

### Paths Usados Hoje

Path canonico atual:

```text
users/{uid}/state/main
```

Path legado:

```text
users/{uid}/appData/main
```

Paths auxiliares de backup/migracao:

```text
users/{uid}/backups/{backupId}
```

Nao existem hoje colecoes reais para:

- `households`
- `members`
- `invites`
- `sessions`
- `items`

Essas entidades existem como arrays dentro do documento unico `users/{uid}/state/main`.

## 3. Estado Atual da Aplicacao

Arquivo central: `assets/js/core/state.js`

O estado principal tem este formato conceitual:

```js
{
  user,
  activeSessionId,
  settings,
  sessions,
  items,
  inventory,
  templates,
  lastSync,
  currentHouseholdId,
  households,
  forceLocalMode,
  schemaVersion,
  clientId,
  syncMeta
}
```

Persistencia local:

```text
localStorage["gestao-feira-domestica-v1"]
```

Sincronizacao cloud:

- `pushCloud()` grava o estado inteiro em `users/{uid}/state/main`.
- `pullCloud()` le o documento canonico e tenta mesclar legado de `appData/main`.
- `onSnapshot()` escuta somente o documento do usuario atual.

## 4. Fluxo de Autenticacao

Arquivo: `assets/js/services/firebaseService.js`

Fluxo:

1. `initFirebase()` carrega Firebase App, Auth e Firestore via CDN.
2. `onAuthStateChanged()` observa login/logout.
3. Usuario logado chama `_promoteUser(user)`.
4. `_promoteUser()` faz:
   - `setUser({ uid, email })`
   - `ensurePersonalHousehold({ uid, email })`
   - `pullCloud({ bootstrap: true, migrateLegacy: true })`
   - `startRealtimeSync()`

Operacoes expostas:

- `login(email, password)`
- `register(email, password)`
- `resetPassword(email)`
- `logout()`

Observacao importante:

`setUser()` chama `persist()`, que pode marcar escrita pendente antes do pull completo. Isso funciona hoje, mas e acoplado e pode gerar estados intermediarios em cenarios multiusuario.

## 5. Fluxo de Sessoes e Itens

Entidades atuais:

### Session

Criada em `createSession(payload)`.

Campos principais:

- `id`
- `type`
- `title`
- `date`
- `mainPlace`
- `status`
- `places`
- `estimatedTotal`
- `realTotal`
- `difference`
- `differenceReason`
- `notes`
- `createdAt`
- `closedAt`

Ausencias importantes:

- Sem `householdId`
- Sem `ownerUid`
- Sem `createdBy`
- Sem `updatedBy`
- Sem controle de versao por entidade

### Item

Criado em `addItem(item)`.

Campos principais:

- `id`
- `sessionId`
- `name`
- `category`
- `quantity`
- `unit`
- `price`
- `place`
- `done`
- `brand`
- `createdAt`

Ausencias importantes:

- Sem `householdId`
- Sem `ownerUid`
- Sem `createdBy`
- Sem `updatedBy`
- Sem `deletedAt`

Hoje, a relacao item/sessao depende apenas de `item.sessionId`.

## 6. Fluxo de Casas

Entidade atual:

```js
household = {
  id,
  name,
  ownerUid,
  inviteCode,
  role,
  members,
  createdAt
}
```

Operacoes atuais:

- `ensurePersonalHousehold(user)`
- `createHousehold(name)`
- `setActiveHousehold(id)`
- `upsertHousehold(h)`
- `activeHousehold()`

Problema estrutural:

Casa nao e uma entidade global no Firestore. Ela vive dentro do documento do usuario. Dois usuarios podem ter objetos diferentes com o mesmo significado, sem fonte unica da verdade.

Sintoma visto no print:

- Duas casas aparecendo para o mesmo usuario.
- Uma delas pode ser a casa pessoal antiga/renomeada, outra a casa nativa criada pelo bootstrap.
- Nao ha camada de reconciliacao entre casa pessoal, casa compartilhada e casa legada.

## 7. Fluxo de Convites

Estado atual:

- `inviteCode` e gerado dentro da casa.
- `joinHouseholdByCode(code)` nao consulta Firebase por uma casa real.
- Ele cria localmente uma casa chamada `Casa compartilhada` com `inviteCode = code`.
- `listJoinRequests()` retorna `[]`.
- `approveJoinRequest()` retorna `true`.

Conclusao:

O fluxo atual simula a experiencia de convite, mas ainda nao realiza associacao real entre usuarios no banco.

Para convite real, precisa existir pelo menos:

```text
invites/{inviteCode}
households/{householdId}
households/{householdId}/members/{uid}
```

## 8. Acoplamentos Identificados

### Estado global unico

`state` e importado diretamente em varios modulos. Isso facilita velocidade, mas acopla UI, persistencia, sync e regras de negocio.

Risco:

- Qualquer persistencia local pode disparar sync.
- Qualquer sync pode redesenhar UI.
- Fica dificil isolar operacoes por casa.

### Persistencia e evento global

`persist()`:

- normaliza estado
- incrementa pendencias de sync
- salva localStorage
- dispara `local-persist`

Risco:

- Nao existe separacao entre alteracao de UI, alteracao local, aplicacao de cloud e migracao.

### Sync por documento inteiro

`pushCloud()` usa `setDoc(..., { merge: false })`.

Risco:

- Colaboracao real sofreria sobrescrita.
- Dois dispositivos podem disputar o documento inteiro.
- Nao ha merge por entidade com conflito controlado.

### Casas acopladas ao usuario

`households` fica dentro do state privado do usuario.

Risco:

- Role nao e confiavel.
- Membro pendente nao e pedido real.
- Convite nao e verificavel por regra.

## 9. Inconsistencias e Estados Orfaos

### Entidades sem owner

Atuais candidatos:

- `sessions` sem `ownerUid`
- `sessions` sem `householdId`
- `items` sem `ownerUid`
- `items` sem `householdId`
- `templates` sem `ownerUid` ou `householdId`
- `inventory` sem `ownerUid` ou `householdId`

### Estados orfaos

Possiveis:

- `activeSessionId` apontando para sessao inexistente.
- `currentHouseholdId` apontando para casa inexistente.
- `items` com `sessionId` inexistente.
- `sessions` que deveriam pertencer a uma casa, mas hoje pertencem ao usuario inteiro.
- `members` pendentes que nunca viram convite real.
- casas duplicadas por bootstrap + cloud + rename.

### Campos legados

Compatibilidade atual ja considera:

- `sessions`
- `shoppingSessions`
- `shoppingHistory`
- `purchaseSessions`
- `feiras`
- `fairs`
- `history`
- `items`
- `shoppingItems`
- `purchaseItems`
- `itens`
- `fairItems`

Isso e bom para resgate, mas ainda precisa de uma migracao formal para nao ficar eternamente dependendo de nomes legados.

## 10. Modelo Alvo Proposto

Sem aplicar agora. Apenas alvo arquitetural.

### Users

```text
users/{uid}
```

Campos:

```js
{
  uid,
  email,
  displayName,
  defaultHouseholdId,
  createdAt,
  updatedAt
}
```

### Households

```text
households/{householdId}
```

Campos:

```js
{
  id,
  name,
  ownerUid,
  inviteCode,
  status,
  schemaVersion,
  createdAt,
  updatedAt
}
```

### Members

```text
households/{householdId}/members/{uid}
```

Campos:

```js
{
  uid,
  email,
  role, // owner | admin | editor | viewer
  status, // active | pending | removed
  joinedAt,
  invitedBy,
  updatedAt
}
```

### Invites

```text
invites/{inviteCode}
```

Campos:

```js
{
  code,
  householdId,
  createdBy,
  status, // active | revoked | expired
  expiresAt,
  createdAt
}
```

### Sessions

```text
households/{householdId}/sessions/{sessionId}
```

Campos adicionais obrigatorios:

```js
{
  householdId,
  ownerUid,
  createdBy,
  updatedBy,
  schemaVersion,
  deletedAt
}
```

### Items

```text
households/{householdId}/items/{itemId}
```

Campos adicionais obrigatorios:

```js
{
  householdId,
  sessionId,
  ownerUid,
  createdBy,
  updatedBy,
  schemaVersion,
  deletedAt
}
```

## 11. Regras de Seguranca Alvo

Conceito:

- Usuario pode ler `households/{id}` se for membro ativo.
- Usuario pode escrever sessoes/itens se for `owner`, `admin` ou `editor`.
- Usuario pode ver convites ativos apenas por codigo valido ou fluxo controlado.

Pseudo-regra:

```js
function isMember(householdId) {
  return exists(/databases/$(database)/documents/households/$(householdId)/members/$(request.auth.uid));
}

function role(householdId) {
  return get(/databases/$(database)/documents/households/$(householdId)/members/$(request.auth.uid)).data.role;
}
```

Nao aplicar ainda sem testes.

## 12. Plano Progressivo

### Fase 1 - Auditoria Estrutural

Objetivo:

- Entender e congelar o mapa atual.
- Criar diagnosticos de integridade sem alterar comportamento.

Entregas:

- Este documento.
- Script/read-only de diagnostico local.
- Lista de entidades orfas.
- Contagem antes/depois para futuras migracoes.

### Fase 2 - Modelagem Correta

Objetivo:

- Definir contrato das entidades novas.
- Definir regras de seguranca.
- Definir camada de repositorio sem substituir UI ainda.

Entregas:

- `docs/data-model-v2.md`
- `docs/firestore-rules-plan.md`
- interfaces/normalizadores internos.

### Fase 3 - Compatibilidade Legado

Objetivo:

- Ler modelo antigo e novo ao mesmo tempo.
- Garantir fallback total.
- Adicionar `householdId` virtual para dados antigos.

Entregas:

- Adaptador legado.
- Validadores de estado.
- Marcadores de origem: `legacySource`, `migratedAt`.

### Fase 4 - Migracao Segura

Objetivo:

- Migrar sem apagar e sem sobrescrever.
- Criar backup antes de escrever.
- Rodar de forma idempotente.

Entregas:

- Backup em `users/{uid}/backups`.
- Escrita paralela em `households/{id}`.
- Relatorio de migracao com contagens.

### Fase 5 - Consolidacao

Objetivo:

- UI passa a operar por casa real.
- Sync passa a ser por entidade.
- Convite vira fluxo real.
- Documento antigo vira fallback/exportacao.

Entregas:

- Leitura preferencial do modelo novo.
- Regras Firestore novas.
- Remocao gradual de stubs.

## 13. Ordem Recomendada de Implementacao

1. Criar diagnostico read-only de integridade local.
2. Corrigir duplicidade de casa pessoal por normalizacao, sem apagar dados.
3. Adicionar `householdId` virtual em sessoes e itens antigos.
4. Criar documento `data-model-v2.md`.
5. Criar repositorio de leitura que suporte legado + v2.
6. Criar migracao idempotente para uma unica conta de teste.
7. Validar contagens, totais e historico.
8. Somente depois ativar escrita no modelo novo.

## 14. Nao Fazer Agora

- Nao reescrever o app.
- Nao trocar Vue/bootstrap.
- Nao mudar rules em producao sem simulacao.
- Nao mover dados reais sem backup.
- Nao apagar `users/{uid}/state/main`.
- Nao remover compatibilidade legado.
- Nao criar automacao agressiva de migracao em massa.

## 15. Decisao Arquitetural Atual

Manter o app funcional como esta, com melhorias pontuais defensivas.

O proximo passo seguro e um diagnostico read-only que responda:

- Quantas casas existem?
- Quantas casas nao tem owner?
- Quantas casas nao tem inviteCode?
- Quantas sessoes nao tem householdId?
- Quantos itens apontam para sessoes inexistentes?
- Quantos membros pendentes existem sem convite real?
- Existe duplicidade de casa nativa?

Depois disso, a gente decide a primeira migracao com numeros na mesa.
