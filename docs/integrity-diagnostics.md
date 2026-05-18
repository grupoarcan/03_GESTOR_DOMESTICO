# Diagnostico Read-only de Integridade

Este diagnostico e a primeira ferramenta da Fase 1. Ele nao altera Firebase, nao altera localStorage, nao escreve no app e nao migra dados. Ele apenas le um arquivo JSON exportado e imprime inconsistencias.

## Como gerar o JSON

No app:

1. Abra `Configuracoes`.
2. Clique em `Exportar JSON`.
3. Salve o arquivo gerado, por exemplo:

```text
backup-minha-feira-2026-05-18.json
```

## Como executar

Na raiz do projeto:

```bash
node tools/diagnose-state.mjs caminho/para/backup-minha-feira-2026-05-18.json
```

Exemplo no Windows:

```powershell
node tools/diagnose-state.mjs .\backup-minha-feira-2026-05-18.json
```

## O que ele verifica

### Casas

- casa sem `id`
- casa sem `name`
- casa sem `ownerUid`
- casa de owner sem `inviteCode`
- casa sem membros
- `inviteCode` duplicado
- possivel duplicidade de casa nativa/pessoal

### Sessoes

- sessao sem `id`
- `activeSessionId` apontando para sessao inexistente
- sessao sem `householdId`
- sessao com `householdId` inexistente
- sessao sem `ownerUid`
- sessao sem `createdBy`
- ids duplicados

### Itens

- item sem `id`
- item sem `sessionId`
- item apontando para sessao inexistente
- item sem `householdId`
- item com `householdId` inexistente
- item sem `ownerUid`
- ids duplicados

### Membros

- membro sem `uid`
- membro sem `role`
- membro pendente sem e-mail
- contagem de membros pendentes

## Como interpretar

O relatorio separa tres grupos:

```text
Problemas
Alertas
Notas
```

### Problemas

Indicam risco real de dado quebrado ou referencia invalida. Exemplos:

- item aponta para sessao inexistente
- `currentHouseholdId` aponta para casa inexistente
- ids duplicados

Antes de migrar qualquer coisa, os problemas devem ser compreendidos.

### Alertas

Indicam incompatibilidade com o modelo multiusuario alvo, mas podem ser esperados no legado atual. Exemplos:

- sessao sem `householdId`
- item sem `ownerUid`
- casa sem `ownerUid`

Esses alertas ajudam a dimensionar a migracao.

### Notas

Informacoes complementares. Exemplo:

- membros pendentes ainda nao representam convite real no Firebase atual

## Saida esperada

Exemplo:

```text
# Diagnostico read-only do estado

Arquivo: D:\...\backup-minha-feira-2026-05-18.json
Usuario: pessoa@email.com

## Contagens
- households: 2
- members: 2
- pendingMembers: 1
- sessions: 14
- items: 120

## Problemas
- Nenhum item encontrado.

## Alertas
- Sessao abc sem householdId.
- Item xyz sem ownerUid.

Resultado: ATENCAO
```

## Limitacoes

- O diagnostico nao consulta Firebase diretamente.
- Ele analisa o que estiver no JSON exportado.
- Ele nao resolve convites reais porque esse fluxo ainda nao existe como entidade global.
- Ele nao corrige dados automaticamente.

## Proximo passo depois do diagnostico

Com o relatorio em maos:

1. Registrar contagens.
2. Separar problemas criticos de alertas esperados.
3. Definir uma normalizacao minima para casa nativa duplicada.
4. So depois planejar migracao idempotente.
