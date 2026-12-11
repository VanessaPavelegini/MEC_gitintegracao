"use strict";

// Orquestração do sync GitLab → Planner Premium (plano "Homologação _NOVO
// SISTEC 2 - Cópia" na org Default).
//
// Este módulo tem duas camadas:
//   1. funções puras (decideAction, isSkippedByLabels, toDateOnly,
//      computeFinishDate) — testáveis sem rede;
//   2. o fluxo do sync (syncPage), que recebe as dependências por injeção
//      (fetcher do GitLab, cliente Premium, tableStorage) para poder ser
//      testado sem ambiente.
//
// O writing no Planner Premium acontece em operation sets (ver
// premiumDataverse.js); o mapping issue→task vive na tabela
// pmo_mapeamentoplanner do Aplicativos PRD.

const { normalizeLabel } = require("./gitlabService");
const { mapGitlabLabels, bucketForLabels } = require("./premiumLabelMap");
const legacyMatch = require("./premiumLegacyMatch");
const customColumns = require("./premiumCustomColumns");

// Títulos de TODAS as issues (abertas e fechadas), para desempatar duas
// issues com o mesmo código de HU. Cache curto por cliente do GitLab: uma
// rodada percorre várias páginas e não precisa recarregar a lista.
// Tarefa-resumo que recebe as tasks de HUs que ainda não existem no plano.
const NEW_TASKS_PARENT_SUBJECT = "Novas do GitLab";

const ISSUE_CATALOG_TTL_MS = 10 * 60 * 1000;
const _issueCatalogCache = new WeakMap();

async function loadIssueCatalog(gitlab) {
  const hit = _issueCatalogCache.get(gitlab);
  if (hit && Date.now() - hit.at < ISSUE_CATALOG_TTL_MS) return hit.items;
  const items = [];
  let page = 1;
  for (let guard = 0; page && guard < 50; guard += 1) {
    const res = await gitlab.listIssuesPage({ state: "all", per_page: 100, page, order_by: "created_at", sort: "asc" });
    items.push(...(res?.items || []).map((i) => ({ iid: i.iid, title: i.title })));
    page = res?.nextPage;
  }
  _issueCatalogCache.set(gitlab, { at: Date.now(), items });
  return items;
}

// ─── Labels que não geram task ────────────────────────────────────────────────
//
// Runding: o conjunto abaixo inclui "canceladas" (plural). No projeto GitLab
// 510 as labels de cancelamento são CANCELADAS (134 issues) e HU cancelada
// (32) — o SKIP_LABELS do handler antigo (syncGitLabPlannerPremium.js) só
// tinha a forma singular, então não pulava nada.

const DEFAULT_SKIP_LABELS = [
  "hu cancelada",
  "hu canceladas",
  "cancelada",
  "canceladas",
  "cancelado",
  "cancelados",
];

// ─── Helpers puros ────────────────────────────────────────────────────────────

/**
 * Extrai o texto de uma label, aceitando string ou objeto
 * ({ title } — formato do webhook do GitLab).
 */
function labelToString(label) {
  if (typeof label === "string") return label;
  if (label && typeof label === "object") return label.title || label.name || "";
  return "";
}

/**
 * True quando a issue tem alguma label de cancelamento.
 */
function isSkippedByLabels(labels, skipLabels = DEFAULT_SKIP_LABELS) {
  if (!Array.isArray(labels) || labels.length === 0) return false;
  const skipSet = new Set((skipLabels || []).map(normalizeLabel));
  return labels.some((label) => skipSet.has(normalizeLabel(labelToString(label))));
}

/**
 * "2026-10-08T17:30:55.485Z" → "2026-10-08" (campos DateOnly do Planner Premium).
 */
function toDateOnly(value) {
  if (!value) return null;
  const str = String(value);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(str);
  if (match) return match[1];
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
}

/**
 * Data de fim: due_date do GitLab ou start + 7 dias.
 */
function computeFinishDate(startDate, dueDate) {
  const due = toDateOnly(dueDate);
  if (due) return due;
  const start = startDate || toDateOnly(new Date().toISOString());
  const base = new Date(`${start}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + 7);
  return base.toISOString().slice(0, 10);
}

/**
 * Decide o que fazer com a issue frente ao mapping existente.
 *
 *   sem mapping (ou mapping sem task id) → create
 *   mapping sem pmo_gitlab_updatedat     → update (idempotente)
 *   issue.updated_at > último sync       → update
 *   caso contrário                        → unchanged
 */
/**
 * Decide o que fazer com a issue: criar task, atualizar ou não tocar.
 *
 * A referência de "última alteração vista" é o `updated_at` da issue gravado
 * no mapping (pmo_gitlab_updatedat). Se a coluna ainda não existir na tabela
 * (schema do PRD não foi alterado), o plano B é comparar com
 * pmo_dataultimasincronizacao — o instante do último sync.
 */
function decideAction(issue, mapping, { hasUpdatedAtColumn = true, forceUpdate = false } = {}) {
  if (!mapping || !mapping.pmo_plannertaskid) return "create";
  // Regravação completa (ex.: o formato da task mudou e precisa chegar às
  // tasks que já existem, mesmo sem mudança na issue).
  if (forceUpdate) return "update";

  const lastSync = hasUpdatedAtColumn
    ? mapping.pmo_gitlab_updatedat
    : (mapping.pmo_gitlab_updatedat || mapping.pmo_dataultimasincronizacao);
  if (!lastSync) return "update";

  // O Dataverse grava o DateTime com precisão de SEGUNDO, mas o GitLab manda
  // milissegundos ("2026-10-19T18:08:47.258Z"). Comparar no milissegundo
  // faria toda issue parecer alterada — logo, compara em segundos.
  const issueUpdated = Math.floor(new Date(issue?.updated_at || 0).getTime() / 1000);
  const lastSynced = Math.floor(new Date(lastSync).getTime() / 1000);
  if (Number.isNaN(issueUpdated) || Number.isNaN(lastSynced)) return "update";

  return issueUpdated > lastSynced ? "update" : "unchanged";
}

// ─── Cursor ───────────────────────────────────────────────────────────────────
//
// O cursor é opaco (base64url de { page, phase }) — o handler do Power Automate
// só precisa repassar o valor devolvido na chamada anterior.
//
// A fase distingue as duas passagens do sync:
//   - "opened": issues abertas (criam/atualizam tasks);
//   - "closed": issues fechadas — aqui NADA é criado, só as tasks que já
//     existem são completadas com 100% de progresso.

const PHASES = ["opened", "closed"];

function encodeCursor(page, phase = "opened") {
  return Buffer.from(JSON.stringify({ page: Number(page), phase }), "utf8").toString("base64url");
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === "") return { page: 1, phase: "opened" };
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
    const page = Number(parsed.page);
    if (!Number.isInteger(page) || page < 1) throw new Error("page inválida");
    const phase = parsed.phase || "opened";
    if (!PHASES.includes(phase)) throw new Error("phase inválida");
    return { page, phase };
  } catch {
    throw new Error(`Cursor inválido: "${cursor}"`);
  }
}

// ─── Orquestração ─────────────────────────────────────────────────────────────

const BATCH_SIZE = 100;

// Cache da checagem da coluna pmo_gitlab_updatedat (por org).
let _hasUpdatedAtColumnCache = new Map();

function chunk(list, size) {
  const chunks = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

/**
 * Impressão digital do texto da descrição.
 *
 * O Planner Premium não guarda a descrição como foi enviada: ele a trata
 * como HTML e a devolve reescrita (tags em minúsculas, `>` virando `&gt;`,
 * `"` virando `&quot;`, espaço duplo virando `&#160;` e o comentário HTML
 * inicial (`<!-- ... -->`) descartado). Comparar o texto exato daria falso
 * negativo em quase toda issue com descrição. A impressão digital neutraliza
 * essas transformações e olha só o começo do texto (o fim pode ser
 * truncado pelo próprio Planner).
 */
function descriptionFingerprint(value) {
  return String(value ?? "")
    // as entidades primeiro: o Planner devolve "&lt;ul&gt;" onde o texto tinha
    // "<ul>", e o texto "< Acessar o Sistec >" volta escapado — só depois de
    // desescapar dá para tratar tag e texto igual
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, "&")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/**
 * Uma data materializada pelo Planner é confirmada quando cai no mesmo dia
 * UTC da data pedida. O Project pode ajustar horário usando o calendário.
 */
function taskDateMatches(actual, expected) {
  if (!expected) return true;
  if (!actual) return false;
  return toDateOnly(actual) === toDateOnly(expected);
}

/** GUID do bucket em "msdyn_projectbucket@odata.bind": "/msdyn_projectbuckets(<id>)". */
function bucketIdOfBind(entity) {
  return /\(([^)]+)\)/.exec(entity?.["msdyn_projectbucket@odata.bind"] || "")?.[1];
}

/** Update que traz SÓ o bucket — o único que o Project aceita para mover a task. */
function buildBucketMoveEntity({ taskId, want }) {
  return {
    "@odata.type": "Microsoft.Dynamics.CRM.msdyn_projecttask",
    msdyn_projecttaskid: taskId,
    "msdyn_projectbucket@odata.bind": `/msdyn_projectbuckets(${want})`,
  };
}

/**
 * A task do plano já materializou com o conteúdo esperado?
 */
function taskMatches(row, expected) {
  if (!row || !expected) return false;
  // Só confere o que foi enviado: a task antiga recebe apenas o progresso.
  const has = (field) => field in expected;
  if (has("msdyn_subject") && row.msdyn_subject !== expected.msdyn_subject) return false;
  if (has("msdyn_description")
    && descriptionFingerprint(row.msdyn_description) !== descriptionFingerprint(expected.msdyn_description)) return false;
  if (has("msdyn_progress") && Number(row.msdyn_progress ?? 0) !== Number(expected.msdyn_progress ?? 0)) return false;
  if (has("msdyn_start") && !taskDateMatches(row.msdyn_start, expected.msdyn_start)) return false;
  if (has("msdyn_finish") && !taskDateMatches(row.msdyn_finish, expected.msdyn_finish)) return false;
  return true;
}

/**
 * Executa um lote (criação ou atualização) num operation set e grava os
 * mappings correspondentes.
 */
async function applyBatch({
  items,
  mode,
  premium,
  mapping,
  token,
  prdToken,
  orgUrl,
  prdBaseUrl,
  fetchImpl,
  planId,
  bucketId,
  bucketFor,
  hasUpdatedAtColumn,
  result,
  materializeTimeoutMs,
  materializeDelayMs,
  currentLabelsByTask,
  emit = () => {},
  gitlab,
  teamByEmail,
}) {
  const itemEv = (issue, acao, mensagem) => emit({
    tipo: "item", iid: issue.iid, titulo: issue.title, url: issue.web_url, acao, ...(mensagem ? { mensagem } : {}),
  });
  // ─── Operation sets ─────────────────────────────────────────────────────────
  //
  // O Dataverse aplica o operation set de forma ASSÍNCRONA: a task só vira
  // consultável alguns segundos depois do execute. E apagar o registro do set
  // (msdyn_operationsets) antes disso CANCELA a criação pendente — a task
  // nunca chega a existir (foi exatamente o que aconteceu na primeira
  // execução real: 588 tasks "criadas" que não existiam no plano).
  //
  // Ordem correta: execute → espera as tasks materializarem → só então apaga
  // o registro do set (é o DELETE que libera a cota de 10 sets vivos).
  // Medido em 26/10/2026: o lote materializa inteiro de uma vez —
  // 20 tasks em ~18 s e 100 tasks em ~30 s depois do execute. A janela
  // padrão de 120 s cobre o lote com folga mesmo com a org carregada.
  const MATERIALIZE_TIMEOUT_MS = materializeTimeoutMs ?? 120000;
  const MATERIALIZE_PROBE_DELAY_MS = 2000;
  const MATERIALIZE_DELAY_MS = materializeDelayMs ?? 2000;
  const MATERIALIZE_CONCURRENCY = 8;

  // Sincroniza as associações de rótulo apenas após a task refletir os campos
  // do GitLab. Rótulo que não existe no plano é reportado em missingLabels —
  // não dá para criá-lo por API (o Project recusa o Create).
  async function syncLabelsFor(allItems, currentByTask) {
    // Task antiga (cadastrada à mão): rótulos são dos usuários, não do sync.
    const setItems = allItems.filter((item) => !item.legacy);
    for (const [i, item] of setItems.entries()) {
      const taskId = item.entity.msdyn_projecttaskid;
      emit({ tipo: "etapa", texto: `Gravando rótulos #${item.issue.iid} (${i + 1}/${setItems.length})` });
      try {
        const { missing, stale, blocked } = await premium.synchronizeTaskLabels({
          taskId,
          projectId: planId,
          labels: mapGitlabLabels(item.issue.labels),
          token,
          baseUrl: orgUrl,
          fetchImpl,
          currentLabelIds: currentByTask?.get(taskId),
        });
        for (const name of missing) result.missingLabels.add(name);
        for (const name of stale || []) result.staleLabels.add(name);
        for (const name of blocked || []) result.blockedLabels.add(`#${item.issue.iid} ${name}`);
      } catch (error) {
        semTask.add(item.issue.iid);
        result.errors.push({ iid: item.issue.iid, message: error.message });
      }
    }
  }

  // Atribuições = participantes da issue no GitLab que são membros da equipe
  // do plano. Só ACRESCENTA: atribuição feita à mão no Planner fica. Task
  // antiga (cadastrada à mão) não recebe atribuição do sync.
  async function syncAssignmentsFor(allItems) {
    if (!teamByEmail || teamByEmail.size === 0 || typeof gitlab?.listIssueParticipants !== "function") return;
    const alvo = allItems.filter((item) => !item.legacy);
    if (alvo.length === 0) return;
    const taskIdOf = (item) => item.existingTaskId || item.entity.msdyn_projecttaskid;
    const current = await premium.listTaskAssignmentsForTasks({
      taskIds: alvo.map(taskIdOf), token, baseUrl: orgUrl, fetchImpl,
    });
    const novas = [];
    for (const item of alvo) {
      const taskId = taskIdOf(item);
      let participants;
      try {
        participants = await gitlab.listIssueParticipants(item.issue.iid);
      } catch (e) {
        result.errors.push({ iid: item.issue.iid, message: `participantes do GitLab não lidos: ${e.message}` });
        continue;
      }
      const have = current.get(taskId) || new Set();
      const want = new Map();
      for (const p of participants || []) {
        const teamId = teamByEmail.get(`${p.username}@mec.gov.br`.toLowerCase());
        if (teamId && !have.has(teamId)) want.set(teamId, p.username);
      }
      for (const [teamId, username] of want) novas.push({ item, taskId, teamId, username });
    }
    if (novas.length === 0) return;

    emit({ tipo: "etapa", texto: `Atribuindo ${novas.length} participante(s) no Planner` });
    const setId = await premium.createOperationSet({
      projectId: planId, description: `Sync GitLab → Planner Premium (atribuições) — plano ${planId}`,
      token, baseUrl: orgUrl, fetchImpl,
    });
    try {
      await premium.queueCreateAssignments({
        operationSetId: setId,
        entities: novas.map((n) => ({
          "@odata.type": "Microsoft.Dynamics.CRM.msdyn_resourceassignment",
          msdyn_resourceassignmentid: require("node:crypto").randomUUID(),
          msdyn_name: n.username,
          "msdyn_taskid@odata.bind": `/msdyn_projecttasks(${n.taskId})`,
          "msdyn_projectteamid@odata.bind": `/msdyn_projectteams(${n.teamId})`,
          "msdyn_projectid@odata.bind": `/msdyn_projects(${planId})`,
        })),
        token, baseUrl: orgUrl, fetchImpl,
      });
      await premium.executeOperationSet({ operationSetId: setId, token, baseUrl: orgUrl, fetchImpl });
    } catch (e) {
      try { await premium.abandonOperationSet({ operationSetId: setId, token, baseUrl: orgUrl, fetchImpl }); } catch { /* best effort */ }
      for (const n of novas) result.errors.push({ iid: n.item.issue.iid, message: `atribuição não enviada: ${e.message}` });
      return;
    }

    // Descartar o set antes de materializar cancela a escrita.
    let pendentes = novas;
    const deadline = Date.now() + MATERIALIZE_TIMEOUT_MS;
    while (pendentes.length > 0 && Date.now() < deadline) {
      const agora = await premium.listTaskAssignmentsForTasks({
        taskIds: [...new Set(pendentes.map((n) => n.taskId))], token, baseUrl: orgUrl, fetchImpl,
      });
      pendentes = pendentes.filter((n) => !agora.get(n.taskId)?.has(n.teamId));
      if (pendentes.length > 0) await new Promise((resolve) => setTimeout(resolve, MATERIALIZE_DELAY_MS));
    }
    await discardSet(setId);
    for (const n of pendentes) {
      result.errors.push({ iid: n.item.issue.iid, message: `atribuição de ${n.username} não confirmada no Planner` });
    }
  }

  async function runSet(setItems, setMode) {
    const verbo = { create: "Criando", update: "Atualizando", bucket: "Movendo de coluna" }[setMode] || "Gravando";
    emit({ tipo: "etapa", texto: `${verbo} ${setItems.length} tarefa(s) no Planner` });
    const description = `Sync GitLab → Planner Premium (${setMode}) — ${setItems.length} task(s) — plano ${planId}`;
    const setId = await premium.createOperationSet({
      projectId: planId,
      description,
      token,
      baseUrl: orgUrl,
      fetchImpl,
    });

    try {
      const entities = setItems.map((item) => item.entity);
      if (setMode === "create") {
        await premium.queueCreateTasks({ operationSetId: setId, entities, token, baseUrl: orgUrl, fetchImpl });
      } else {
        await premium.queueUpdateTasks({ operationSetId: setId, entities, token, baseUrl: orgUrl, fetchImpl });
      }
      await premium.executeOperationSet({ operationSetId: setId, token, baseUrl: orgUrl, fetchImpl });
    } catch (e) {
      // Set com pendências: o abandon cancela o que ficou na fila, mas o
      // registro NÃO é apagado — pode haver criação em background, e a task
      // órfã é adotada na próxima rodada (por assunto).
      try {
        await premium.abandonOperationSet({ operationSetId: setId, token, baseUrl: orgUrl, fetchImpl });
      } catch { /* best effort */ }
      throw e;
    }

    return setId;
  }

  /**
   * Espera as tasks do set aparecerem no plano com o conteúdo esperado.
   * Devolve o conjunto de ids que NÃO materializaram no prazo.
   *
   * O Dataverse materializa o lote INTEIRO de uma vez (medido: 20 tasks em
   * ~18 s, 100 tasks em ~30 s depois do execute). Por isso a espera é em duas
   * fases: primeiro uma sonda barata (1 GET por vez) até o lote começar a
   * aparecer, e só então a confirmação de todas as tasks — consultar as 100
   * tasks a cada 2 s custaria ~100 requests por tentativa e atrasaria tudo.
   */
  async function waitForMaterialization(setItems) {
    const expected = new Map();
    for (const item of setItems) {
      const id = item.entity.msdyn_projecttaskid;
      if (id) expected.set(id, item.entity);
    }
    const pending = new Set(expected.keys());
    if (pending.size === 0) return pending;
    emit({ tipo: "etapa", texto: `Aguardando o Planner confirmar ${pending.size} tarefa(s)` });

    const busca = async (id) =>
      premium.getTaskById({
        taskId: id,
        token,
        baseUrl: orgUrl,
        fetchImpl,
        select: "msdyn_subject,msdyn_progress,msdyn_description,msdyn_start,msdyn_finish,_msdyn_projectbucket_value",
      }).then((row) => {
        if (row) lastRows.set(id, row);
        return row;
      }).catch(() => null);

    const deadline = Date.now() + MATERIALIZE_TIMEOUT_MS;

    // Fase 1 — sonda: espera o lote começar a aparecer.
    while (pending.size > 0 && Date.now() < deadline) {
      const row = await busca([...pending][0]);
      if (row) break;
      await new Promise((resolve) => setTimeout(resolve, MATERIALIZE_PROBE_DELAY_MS));
    }

    // Fase 2 — confirmação: confere todas as tasks a cada rodada.
    while (pending.size > 0 && Date.now() < deadline) {
      const ids = [...pending];
      for (const lote of chunk(ids, MATERIALIZE_CONCURRENCY)) {
        const rows = await Promise.all(lote.map((id) => busca(id)));
        lote.forEach((id, i) => {
          if (taskMatches(rows[i], expected.get(id))) pending.delete(id);
        });
      }
      if (pending.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, MATERIALIZE_DELAY_MS));
      }
    }

    return pending;
  }

  async function discardSet(setId) {
    try {
      await premium.discardOperationSet({ operationSetId: setId, token, baseUrl: orgUrl, fetchImpl });
    } catch { /* best effort */ }
  }

  // ─── Mudança de etapa ──────────────────────────────────────────────────────
  //
  // O Project ignora o bucket num update completo da task (assunto, datas,
  // notas e bucket juntos): a resposta é sucesso e a task fica onde estava.
  // Só um update que traz APENAS o bucket move a task. Por isso, depois do
  // update completo, as tasks que ficaram no bucket errado recebem um
  // segundo set só com o bucket — e o set só é descartado depois que a
  // mudança aparece na leitura (descartar antes cancela a escrita).
  async function moveBuckets(setItems) {
    const moves = [];
    for (const item of setItems) {
      const taskId = item.entity.msdyn_projecttaskid;
      const want = bucketIdOfBind(item.entity);
      const row = lastRows.get(taskId);
      if (want && row && row._msdyn_projectbucket_value !== want) moves.push({ item, taskId, want });
    }
    if (moves.length === 0) return;

    const falhou = (move, message) => {
      semTask.add(move.item.issue.iid);
      result.errors.push({ iid: move.item.issue.iid, message });
    };

    let setId;
    try {
      setId = await runSet(moves.map((m) => ({ entity: buildBucketMoveEntity(m) })), "bucket");
    } catch (e) {
      for (const move of moves) falhou(move, `mudança de bucket não enviada: ${e.message}`);
      return;
    }

    const pending = new Map(moves.map((m) => [m.taskId, m]));
    const deadline = Date.now() + MATERIALIZE_TIMEOUT_MS;
    while (pending.size > 0 && Date.now() < deadline) {
      for (const lote of chunk([...pending.keys()], MATERIALIZE_CONCURRENCY)) {
        const rows = await Promise.all(lote.map((id) =>
          premium.getTaskById({
            taskId: id, token, baseUrl: orgUrl, fetchImpl, select: "_msdyn_projectbucket_value",
          }).catch(() => null)));
        lote.forEach((id, i) => {
          if (rows[i]?._msdyn_projectbucket_value === pending.get(id).want) pending.delete(id);
        });
      }
      if (pending.size > 0) await new Promise((resolve) => setTimeout(resolve, MATERIALIZE_DELAY_MS));
    }
    await discardSet(setId);

    for (const move of pending.values()) {
      falhou(move, "a task não mudou para o bucket da etapa no Planner Premium (mudança não confirmada)");
    }
  }

  // Na criação, primeiro pergunta o que JÁ existe no plano. Uma task órfã
  // (criada numa rodada que morreu antes de gravar o mapping) é adotada em
  // vez de virada duplicata — e seu conteúdo é atualizado com o da issue.
  let toCreate = [];
  const adopted = [];
  if (mode === "create") {
    const subjects = items.map((item) => item.entity.msdyn_subject);
    const alreadyThere = await premium.findTaskIdsBySubjects({
      projectId: planId, subjects, token, baseUrl: orgUrl, fetchImpl, onlyExisting: true,
    });
    toCreate = [];
    for (const item of items) {
      const found = alreadyThere?.[item.entity.msdyn_subject];
      if (found) {
        adopted.push({
          issue: item.issue,
          entity: require("./premiumDataverse").buildUpdateEntity({
            issue: item.issue,
            projectId: planId,
            bucketId: bucketFor ? bucketFor(item.issue) : bucketId,
            taskId: found,
          }),
          existingTaskId: found,
        });
      } else {
        toCreate.push(item);
      }
    }
  }

  let taskIds = {};
  // Issues cujo id de task não ficou confirmado no plano (não materializou):
  // o erro já foi registrado no bloco do set — aqui só não repetimos.
  const semTask = new Set();
  // Última leitura de cada task (inclui o bucket atual).
  const lastRows = new Map();

  // 1) Modo "update" (rodada de atualização): o lote inteiro vai num set.
  if (mode !== "create") {
    const setId = await runSet(items, "update");
    const faltando = await waitForMaterialization(items);
    await discardSet(setId);
    const confirmed = items.filter((item) => !faltando.has(item.entity.msdyn_projecttaskid));
    await moveBuckets(confirmed);
    await syncLabelsFor(confirmed, currentLabelsByTask);
    await syncAssignmentsFor(confirmed);
    for (const item of items) {
      const id = item.entity.msdyn_projecttaskid;
      if (!faltando.has(id) && !semTask.has(item.issue.iid)) {
        taskIds[item.entity.msdyn_subject] = id;
        result.updated += 1;
      } else if (faltando.has(id)) {
        semTask.add(item.issue.iid);
        result.errors.push({
          iid: item.issue.iid,
          message: "a task não refletiu o conteúdo esperado no Planner Premium (atualização não confirmada)",
        });
      }
    }
  }

  // 2) Criações. O id da task criada é o GUID enviado no PssCreateV2 (o
  // Dataverse respeita o id do cliente nesse action).
  if (toCreate.length > 0) {
    const setId = await runSet(toCreate, "create");
    const faltando = await waitForMaterialization(toCreate);
    await discardSet(setId);
    const criadas = toCreate.filter((item) => !faltando.has(item.entity.msdyn_projecttaskid));
    await syncLabelsFor(criadas, currentLabelsByTask);
    await syncAssignmentsFor(criadas);
    for (const item of toCreate) {
      const id = item.entity.msdyn_projecttaskid;
      if (!faltando.has(id) && !semTask.has(item.issue.iid)) {
        taskIds[item.entity.msdyn_subject] = id;
        result.created += 1;
      } else if (faltando.has(id)) {
        semTask.add(item.issue.iid);
        result.errors.push({
          iid: item.issue.iid,
          message: "task criada mas não apareceu no Planner Premium — mapping não gravado (pode recriar na próxima rodada)",
        });
      }
    }
  }

  // 3) Adotas (task órfã): o conteúdo é atualizado com o da issue.
  if (adopted.length > 0) {
    const setId = await runSet(adopted, "update");
    const faltando = await waitForMaterialization(adopted);
    await discardSet(setId);
    const confirmedAdopted = adopted.filter((item) => !faltando.has(item.existingTaskId));
    await moveBuckets(confirmedAdopted);
    await syncLabelsFor(confirmedAdopted, currentLabelsByTask);
    await syncAssignmentsFor(confirmedAdopted);
    for (const item of adopted) {
      if (!faltando.has(item.existingTaskId) && !semTask.has(item.issue.iid)) {
        taskIds[item.entity.msdyn_subject] = item.existingTaskId;
        result.created += 1;
      } else if (faltando.has(item.existingTaskId)) {
        semTask.add(item.issue.iid);
        result.errors.push({
          iid: item.issue.iid,
          message: "task órfã não refletiu o conteúdo esperado no Planner Premium — mapping não gravado",
        });
      }
    }
  }

  const toSave = mode === "create" ? [...toCreate, ...adopted] : items;
  for (const { issue, entity, existingTaskId, legacy } of toSave) {
    // Task que não refletiu o conteúdo esperado: o erro já foi registrado no
    // bloco do set. O mapping NÃO pode ser gravado aqui — o pmo_gitlab_updatedat
    // é o que o diff da próxima rodada lê para saber se a issue mudou. Se
    // avançasse, a issue voltaria como "unchanged" e o update perdido nunca
    // mais seria tentado: a falha viraria permanente e silenciosa.
    if (semTask.has(issue.iid)) {
      const ultimo = [...result.errors].reverse().find((e) => e.iid === issue.iid);
      itemEv(issue, "erro", ultimo?.message || "a task não foi confirmada no Planner");
      continue;
    }
    const taskId = existingTaskId || taskIds[entity.msdyn_subject];
    if (!taskId) {
      const message = "task criada mas o id não foi localizado no Planner — mapping não gravado (pode recriar na próxima rodada)";
      result.errors.push({ iid: issue.iid, message });
      itemEv(issue, "erro", message);
      continue;
    }

    try {
      await mapping.saveMappingPremium({
        baseUrl: prdBaseUrl,
        token: prdToken,
        fetchImpl,
        planId,
        gitlabIid: issue.iid,
        plannerTaskId: taskId,
        // Task antiga fica na coluna em que os usuários a puseram.
        plannerBucketId: legacy
          ? lastRows.get(taskId)?._msdyn_projectbucket_value || null
          : (bucketFor ? bucketFor(issue) : bucketId),
        gitlabUpdatedAt: issue.updated_at,
        hasUpdatedAtColumn,
        issueData: issue,
      });
      itemEv(issue, mode === "create" ? "nova" : "atualizada");
    } catch (e) {
      result.errors.push({ iid: issue.iid, message: e.message });
      itemEv(issue, "erro", e.message);
    }
  }
}

/**
 * Sincroniza UMA página de issues do GitLab no plano Premium.
 *
 * @param {object}   args
 * @param {string}   args.planId    GUID do msdyn_project (plano Premium)
 * @param {string}   args.bucketId  GUID do msdyn_projectbucket destino
 * @param {number}   args.page      página do GitLab (1-based)
 * @param {number}   args.pageSize  issues por página
 * @param {boolean}  args.dryRun    quando true, só devolve o diff
 * @param {object}   args.gitlab    { listIssuesPage }
 * @param {object}   args.mapping   premiumMapping
 * @param {object}   args.premium   premiumDataverse
 */
async function syncPage({
  planId,
  bucketId,
  page = 1,
  pageSize = 100,
  state = "opened",
  phase = "opened",
  includeClosed = false,
  labels,
  updatedAfter,
  dryRun = false,
  skipLabels = DEFAULT_SKIP_LABELS,
  gitlab,
  mapping,
  premium,
  token,
  prdToken,
  orgUrl,
  prdBaseUrl,
  fetchImpl,
  batchSize = BATCH_SIZE,
  materializeTimeoutMs,
  materializeDelayMs,
  forceUpdate = false,
  bucketsByName,
  onEvent,
  openPss,
}) {
  const startedAt = Date.now();
  // Progresso ao vivo (popup do Kanban). Falha de quem escuta não derruba o sync.
  const emit = (ev) => { try { onEvent?.(ev); } catch { /* informativo */ } };
  const itemEv = (issue, acao, mensagem) => emit({
    tipo: "item", iid: issue.iid, titulo: issue.title, url: issue.web_url, acao, ...(mensagem ? { mensagem } : {}),
  });
  emit({ tipo: "pagina", fase: phase, pagina: page });
  // Bucket da etapa da sprint (premiumLabelMap.bucketForLabels); sem o mapa
  // de buckets do plano, ou sem o bucket da etapa, vai para o bucket padrão.
  const bucketFor = (issue) => bucketsByName?.get(bucketForLabels(issue?.labels)) || bucketId;

  const isClosedPhase = phase === "closed";

  const result = {
    ok: true,
    planId,
    page,
    phase,
    state: isClosedPhase ? "closed" : state,
    processed: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    errors: [],
    missingLabels: new Set(),
    staleLabels: new Set(),
    blockedLabels: new Set(),
    nextCursor: null,
    durationMs: 0,
  };

  const { items, nextPage } = await gitlab.listIssuesPage({
    state: isClosedPhase ? "closed" : state,
    per_page: pageSize,
    page,
    order_by: "created_at",
    sort: "asc",
    labels,
    // Janela incremental: só na fase aberta. A fase fechada varre TODAS as
    // issues fechadas — é ela que leva a task a 100% mesmo quando o
    // fechamento aconteceu fora da janela.
    updatedAfter: isClosedPhase ? undefined : updatedAfter,
  });

  result.processed = items.length;

  // Na fase "closed" o filtro de cancelamento NÃO se aplica: se a task já
  // existe, ela precisa ser completada (100%) mesmo que a issue tenha
  // recebido a label depois. O que decide ali é a existência do mapping.
  const eligible = [];
  for (const issue of items) {
    if (!isClosedPhase && isSkippedByLabels(issue.labels, skipLabels)) {
      result.skipped += 1;
      itemEv(issue, "pulada");
      continue;
    }
    eligible.push(issue);
  }

  const mappings = await mapping.listMappingsForIids({
    baseUrl: prdBaseUrl,
    token: prdToken,
    fetchImpl,
    planId,
    iids: eligible.map((i) => Number(i.iid)),
  });
  const mappingByIid = new Map((mappings || []).map((m) => [Number(m.pmo_gitlab_iid), m]));

  // A coluna pmo_gitlab_updatedat pode não existir no schema do PRD — nesse
  // caso o diff usa pmo_dataultimasincronizacao (plano B).
  let hasUpdatedAtColumn = false;
  if (_hasUpdatedAtColumnCache.has(prdBaseUrl)) {
    hasUpdatedAtColumn = _hasUpdatedAtColumnCache.get(prdBaseUrl);
  } else {
    hasUpdatedAtColumn = await mapping.hasGitlabUpdatedAtColumn({
      baseUrl: prdBaseUrl,
      token: prdToken,
      fetchImpl,
    });
    _hasUpdatedAtColumnCache.set(prdBaseUrl, hasUpdatedAtColumn);
  }

  // ─── Tasks antigas do plano ─────────────────────────────────────────────────
  //
  // Tasks cadastradas à mão (sem "[#iid]") alimentam relatórios (Power BI):
  // o sync as reconhece pelo código da HU e só leva a task a 100% quando a
  // issue fecha — título, datas, notas, coluna, rótulos e o progresso parcial
  // continuam sendo dos usuários.
  let planTaskById = new Map();
  let legacyIndex = null;
  if (token && typeof premium.listPlanTasks === "function") {
    const planTasks = await premium.listPlanTasks({ projectId: planId, token, baseUrl: orgUrl, fetchImpl });
    planTaskById = new Map((planTasks || []).map((t) => [t.msdyn_projecttaskid, t]));
    legacyIndex = legacyMatch.buildLegacyIndex(planTasks);
  }
  const legacyTaskOf = (taskId) => {
    const t = planTaskById.get(taskId);
    return t && !legacyMatch.isSyncSubject(t.msdyn_subject) ? t : null;
  };
  let taken = null;
  let competitors = null;
  const findLegacy = async (issue) => {
    if (!legacyIndex || legacyIndex.size === 0) return null;
    if (!legacyMatch.huCode(issue.title) || legacyMatch.isApontamento(issue.title)) return null;
    if (!taken) {
      const all = await mapping.listMappingsByPlan({ baseUrl: prdBaseUrl, token: prdToken, fetchImpl, planId });
      taken = new Set((all || []).map((m) => m.pmo_plannertaskid).filter(Boolean));
    }
    if (!competitors) competitors = legacyMatch.buildCompetitorIndex(await loadIssueCatalog(gitlab));
    const found = legacyMatch.findLegacyTask(issue, legacyIndex, { taken, competitors });
    if (found) taken.add(found.msdyn_projecttaskid);
    return found;
  };
  // Equipe do plano por e-mail (atribuições = participantes do GitLab).
  let teamByEmail = null;
  if (!dryRun && token && typeof premium.listPlanTeam === "function" && typeof gitlab.listIssueParticipants === "function") {
    const team = await premium.listPlanTeam({ projectId: planId, token, baseUrl: orgUrl, fetchImpl });
    teamByEmail = new Map((team || []).filter((t) => t.email).map((t) => [t.email, t.teamId]));
  }
  const legacyItem = (issue, task) => ({
    issue,
    legacy: true,
    existingTaskId: task.msdyn_projecttaskid,
    entity: {
      "@odata.type": "Microsoft.Dynamics.CRM.msdyn_projecttask",
      msdyn_projecttaskid: task.msdyn_projecttaskid,
      msdyn_progress: 1,
    },
  });
  // Onde a task nova entra na árvore: ao lado da task da mesma HU (ex.:
  // Apontamentos da HU0311 junto da HU0311) ou, sem HU no plano, dentro da
  // tarefa-resumo "Novas do GitLab". Nunca como filha da HU — isso a
  // transformaria em tarefa-resumo e mudaria datas e progresso dela.
  const novasDoGitlab = [...planTaskById.values()].find((t) => t.msdyn_subject === NEW_TASKS_PARENT_SUBJECT);
  const parentFor = (issue) => {
    if (!legacyIndex) return undefined;
    const sameHu = legacyIndex.get(legacyMatch.huCode(issue.title)) || [];
    const sibling = sameHu.find((t) => t._msdyn_parenttask_value);
    return sibling?._msdyn_parenttask_value || novasDoGitlab?.msdyn_projecttaskid;
  };
  const precisaConcluir = (issue, task) => issue.state === "closed" && Number(task.msdyn_progress ?? 0) < 1;
  // Vínculo sem escrita na task (issue aberta, ou task já em 100%).
  const legacyLinks = [];
  // Task antiga levada a 100%.
  const legacyUpdates = [];
  result.legacy = [];

  const creates = [];
  const updates = [];
  const iguais = [];

  for (const issue of eligible) {
    const existing = mappingByIid.get(Number(issue.iid));
    const action = decideAction(issue, existing, { hasUpdatedAtColumn, forceUpdate });

    if (action === "unchanged") {
      result.unchanged += 1;
      iguais.push(issue);
      continue;
    }

    // Já vinculada a uma task antiga: modo conservador.
    const linkedLegacy = action === "update" ? legacyTaskOf(existing.pmo_plannertaskid) : null;
    // Sem vínculo: procura a task antiga da HU antes de criar outra.
    const adopted = action === "create" ? await findLegacy(issue) : null;
    const legacyTask = linkedLegacy || adopted;
    if (legacyTask) {
      const concluir = precisaConcluir(issue, legacyTask);
      if (adopted) {
        result.legacy.push({
          iid: issue.iid, taskId: legacyTask.msdyn_projecttaskid, task: legacyTask.msdyn_subject,
          titulo: issue.title, acao: concluir ? "concluir" : "vincular",
        });
      }
      if (concluir) legacyUpdates.push(legacyItem(issue, legacyTask));
      else legacyLinks.push({ issue, task: legacyTask });
      continue;
    }

    // Fase "closed": issue sem task não gera task (só completa o que existe).
    if (action === "create" && isClosedPhase) {
      result.skipped += 1;
      itemEv(issue, "pulada");
      continue;
    }

    if (action === "update") {
      updates.push({
        issue,
        existingTaskId: existing.pmo_plannertaskid,
        entity: require("./premiumDataverse").buildUpdateEntity({
          issue,
          projectId: planId,
          bucketId: bucketFor(issue),
          taskId: existing.pmo_plannertaskid,
        }),
      });
    } else {
      creates.push({
        issue,
        entity: require("./premiumDataverse").buildTaskEntity({
          issue, projectId: planId, bucketId: bucketFor(issue), parentTaskId: parentFor(issue),
        }),
      });
    }
  }

  // ─── Rótulos ────────────────────────────────────────────────────────────────
  //
  // O Planner Premium guarda os rótulos como rótulos do PLANO associados à
  // task. O GitLab tem ~150 labels em uso e o plano só tem as que alguém já
  // criou pela interface (não dá para criar por API — o Project recusa o
  // Create).
  //
  // A task é espelhada a partir do GitLab: os rótulos do GitLab que existem no
  // plano são aplicados, e rótulo que existe no Planner e não existe no
  // GitLab é removido. Quando falta rótulo do GitLab no plano, a task não é
  // tocada (ficaria sempre divergente e o sync reescreveria a task a cada
  // rodada) e o nome é reportado em missingLabels.
  const applyLabelSync = async (items, currentByTask) => {
    for (const [i, item] of items.entries()) {
      const taskId = item.entity.msdyn_projecttaskid;
      emit({ tipo: "etapa", texto: `Gravando rótulos #${item.issue.iid} (${i + 1}/${items.length})` });
      try {
        const { missing, stale, blocked } = await premium.synchronizeTaskLabels({
          taskId,
          projectId: planId,
          labels: mapGitlabLabels(item.issue.labels),
          token,
          baseUrl: orgUrl,
          fetchImpl,
          currentLabelIds: currentByTask?.get(taskId),
        });
        for (const name of missing) result.missingLabels.add(name);
        for (const name of stale || []) result.staleLabels.add(name);
        for (const name of blocked || []) result.blockedLabels.add(`#${item.issue.iid} ${name}`);
        // Issue que também foi criada/atualizada já teve o resultado avisado.
        if (!escritas.has(item.issue.iid)) itemEv(item.issue, "rotulos");
      } catch (error) {
        result.errors.push({ iid: item.issue.iid, message: error.message });
        if (!escritas.has(item.issue.iid)) itemEv(item.issue, "erro", error.message);
      }
    }
  };

  let currentLabelsByTask = new Map();
  const labelSync = [];
  if (!dryRun && token) {
    const existingTaskIds = eligible
      .map((issue) => mappingByIid.get(Number(issue.iid)))
      .filter((mapping) => mapping?.pmo_plannertaskid)
      .map((mapping) => mapping.pmo_plannertaskid);
    currentLabelsByTask = await premium.listTaskLabelAssociationsForTasks({
      taskIds: existingTaskIds,
      token,
      baseUrl: orgUrl,
      fetchImpl,
    });
    const planLabels = await premium.listProjectLabels({ projectId: planId, token, baseUrl: orgUrl, fetchImpl });
    const planLabelNames = new Set(planLabels.map((label) => String(label.msdyn_projectlabeltext || "").toLocaleLowerCase()));
    const planLabelIds = new Map(planLabels.map((label) => [String(label.msdyn_projectlabeltext || "").toLocaleLowerCase(), label.msdyn_projectlabelid]));

    for (const issue of eligible) {
      const mapping = mappingByIid.get(Number(issue.iid));
      if (!mapping?.pmo_plannertaskid) continue;
      if (legacyTaskOf(mapping.pmo_plannertaskid)) continue;
      // Os rótulos do GitLab chegam traduzidos para as 25 vagas do plano
      // (premiumLabelMap); os sem destino ficam só nas Notas da task.
      const wanted = mapGitlabLabels(issue.labels);
      const missing = wanted.filter((name) => !planLabelNames.has(name.toLocaleLowerCase()));
      for (const name of missing) result.missingLabels.add(name);
      // O que o plano consegue expressor: os rótulos do GitLab que existem
      // como rótulos do plano. Os que faltam no plano são reportados.
      const wantedIds = new Set(wanted.filter((name) => planLabelNames.has(name.toLocaleLowerCase())).map((name) => planLabelIds.get(name.toLocaleLowerCase())));
      // `current` = rótulos VISÍVEIS da task. Falta rótulo do GitLab, ou
      // sobra rótulo visível que saiu do GitLab → a task entra no espelhamento
      // (que grava e remove pelo operation set).
      const current = currentLabelsByTask.get(mapping.pmo_plannertaskid) || new Set();
      const faltando = [...wantedIds].some((id) => !current.has(id));
      const sobrando = [...current].some((id) => !wantedIds.has(id));
      if (!faltando && !sobrando) continue;
      labelSync.push({
        issue,
        entity: { msdyn_projecttaskid: mapping.pmo_plannertaskid },
      });
    }
  }

  result.created = creates.length;
  result.updated = updates.length + legacyUpdates.length;
  result.unchanged += legacyLinks.length;

  const comRotulos = new Set(labelSync.map((item) => item.issue.iid));
  const escritas = new Set([...creates, ...updates, ...legacyUpdates].map((item) => item.issue.iid));
  for (const issue of iguais) if (!comRotulos.has(issue.iid)) itemEv(issue, "igual");

  if (nextPage) {
    result.nextCursor = encodeCursor(nextPage, phase);
  } else if (!isClosedPhase && includeClosed) {
    // A fase "opened" acabou: a próxima chamada entra na fase "closed".
    result.nextCursor = encodeCursor(1, "closed");
  } else {
    result.nextCursor = null;
  }

  if (dryRun) {
    result.missingLabels = [];
    result.staleLabels = [];
    result.blockedLabels = [];
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  // A partir daqui os contadores são recontados pelo que foi CONFIRMADO no
  // plano (a task materializou), não pelo que foi enfileirado no set.
  result.created = 0;
  result.updated = 0;

  for (const batch of chunk(creates, batchSize)) {
    await applyBatch({
      items: batch,
      mode: "create",
      premium, mapping, token, prdToken, orgUrl, prdBaseUrl, fetchImpl,
      planId, bucketId, bucketFor, hasUpdatedAtColumn, result,
      materializeTimeoutMs, materializeDelayMs,
      currentLabelsByTask,
      emit,
      gitlab,
      teamByEmail,
    });
  }

  for (const batch of chunk(updates, batchSize)) {
    await applyBatch({
      items: batch,
      mode: "update",
      premium, mapping, token, prdToken, orgUrl, prdBaseUrl, fetchImpl,
      planId, bucketId, bucketFor, hasUpdatedAtColumn, result,
      materializeTimeoutMs, materializeDelayMs,
      currentLabelsByTask,
      emit,
      gitlab,
      teamByEmail,
    });
  }

  for (const batch of chunk(legacyUpdates, batchSize)) {
    await applyBatch({
      items: batch,
      mode: "update",
      premium, mapping, token, prdToken, orgUrl, prdBaseUrl, fetchImpl,
      planId, bucketId, bucketFor, hasUpdatedAtColumn, result,
      materializeTimeoutMs, materializeDelayMs,
      currentLabelsByTask,
      emit,
      gitlab,
      teamByEmail,
    });
  }

  // Vínculo com a task antiga, sem escrever nela: só o mapping (que guarda o
  // updated_at da issue, para a próxima rodada não reprocessar).
  for (const { issue, task } of legacyLinks) {
    try {
      await mapping.saveMappingPremium({
        baseUrl: prdBaseUrl,
        token: prdToken,
        fetchImpl,
        planId,
        gitlabIid: issue.iid,
        plannerTaskId: task.msdyn_projecttaskid,
        plannerBucketId: task._msdyn_projectbucket_value || null,
        gitlabUpdatedAt: issue.updated_at,
        hasUpdatedAtColumn,
        issueData: issue,
      });
      itemEv(issue, "igual");
    } catch (e) {
      result.errors.push({ iid: issue.iid, message: e.message });
      itemEv(issue, "erro", e.message);
    }
  }

  // Rótulos de tasks cujo conteúdo já estava em dia: o espelhamento dos
  // rótulos não depende de reescrever a task.
  await applyLabelSync(labelSync, currentLabelsByTask);

  await syncCustomColumns({
    eligible, planId, openPss, emit, result, legacyTaskOf,
    readMappings: () => mapping.listMappingsForIids({
      baseUrl: prdBaseUrl, token: prdToken, fetchImpl, planId, iids: eligible.map((i) => Number(i.iid)),
    }),
  });

  result.missingLabels = [...result.missingLabels];
  result.staleLabels = [...result.staleLabels];
  result.blockedLabels = [...result.blockedLabels];
  result.durationMs = Date.now() - startedAt;
  return result;
}

/**
 * Colunas personalizadas do plano (TIME, KANBAN, Estágio da HU, Rótulos2,
 * Rótulo3), gravadas pela API do Project (PSS) a partir dos rótulos do GitLab.
 *
 * - Só em task do sync ([#iid]): task antiga é dos usuários (Power BI).
 * - Sem rótulo correspondente a coluna não é tocada (nunca limpa).
 * - Toda task do sync da página é conferida (não só as alteradas): só o que
 *   difere do valor atual é gravado. Isso também preenche as tasks antigas do
 *   sync na primeira rodada.
 * - Roda depois das escritas no Dataverse e relê os mappings: só task
 *   confirmada no plano recebe colunas. Falha aqui não desfaz nada do resto —
 *   abrir o PSS que falha vai para result.columns.error; falha de uma task
 *   vira erro da issue.
 */
async function syncCustomColumns({ eligible, planId, openPss, emit, result, legacyTaskOf, readMappings }) {
  result.columns = { updated: 0 };
  if (typeof openPss !== "function" || eligible.length === 0) return;

  // Antes de abrir o PSS: alguma issue tem rótulo de coluna?
  const comRotulo = eligible.filter((issue) => customColumns.hasColumnLabel(issue.labels));
  if (comRotulo.length === 0) return;

  try {
    const mappings = await readMappings();
    const taskByIid = new Map((mappings || []).filter((m) => m.pmo_plannertaskid).map((m) => [Number(m.pmo_gitlab_iid), m.pmo_plannertaskid]));
    const alvo = comRotulo
      .map((issue) => ({ issue, taskId: taskByIid.get(Number(issue.iid)) }))
      .filter((a) => a.taskId && !legacyTaskOf(a.taskId));
    if (alvo.length === 0) return;

    emit({ tipo: "etapa", texto: `Conferindo as colunas TIME/KANBAN de ${alvo.length} tarefa(s)` });
    const pss = await openPss({ planId });
    const plan = customColumns.buildColumnPlan(await pss.listFields());
    const fieldIds = Object.values(plan).map((c) => c.fieldId);
    if (fieldIds.length === 0) return;
    const current = await pss.listTaskValues(fieldIds);

    for (const { issue, taskId } of alvo) {
      const desired = customColumns.desiredColumnValues(issue.labels, plan);
      const diff = customColumns.diffColumnValues(desired, current.get(String(taskId).toLowerCase()) || {});
      if (Object.keys(diff).length === 0) continue;
      try {
        await pss.patchTask(taskId, diff);
        result.columns.updated += 1;
      } catch (e) {
        result.errors.push({ iid: issue.iid, message: `colunas personalizadas não gravadas: ${e.message}` });
      }
    }
  } catch (e) {
    result.columns.error = e.message;
    emit({ tipo: "etapa", texto: `Colunas TIME/KANBAN não conferidas: ${e.message}` });
  }
}

/**
 * Envolve o syncPage para que cada página use os buckets por etapa do plano
 * (Backlog, Em desenvolvimento, ...): lista os buckets e passa o mapa
 * nome → id em bucketsByName. Se a listagem falhar (ex.: dry run sem token
 * delegado), segue sem o mapa — tudo cai no bucket padrão.
 *
 * @param {function} syncPageFn          (args) => Promise<pageResult>
 * @param {function} listProjectBuckets  ({ projectId }) => Promise<[{ id, name }]>
 */
function withStageBuckets(syncPageFn, listProjectBuckets) {
  return async (args) => {
    let bucketsByName;
    try {
      const buckets = await listProjectBuckets({ projectId: args.planId });
      bucketsByName = new Map((buckets || []).map((b) => [b.name, b.id]));
    } catch { /* segue com o bucket padrão */ }
    return syncPageFn(bucketsByName ? { ...args, bucketsByName } : args);
  };
}

module.exports = {
  withStageBuckets,
  DEFAULT_SKIP_LABELS,
  descriptionFingerprint,
  labelToString,
  isSkippedByLabels,
  toDateOnly,
  computeFinishDate,
  decideAction,
  encodeCursor,
  decodeCursor,
  taskMatches,
  syncPage,
};
