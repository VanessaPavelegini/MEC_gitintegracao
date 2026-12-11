"use strict";

// Testes da orquestração do sync (syncPage) — premiumSync.js
//
// Todas as dependências externas (GitLab, Premium, mapping) são injetadas
// como fakes; o fluxo de decisão, escrita e contadores roda de verdade.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const premiumSync = require(path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumSync"));

const PLAN_ID = "c385351a-e450-4d54-87ed-d54c57794f7b";
const BUCKET_ID = "f704c207-84be-f111-a04d-7c1e520d9f67";

const issue = (iid, over = {}) => ({
  iid,
  title: `Issue ${iid}`,
  description: "desc",
  state: "opened",
  created_at: "2026-10-01T10:00:00.000Z",
  updated_at: "2026-10-20T10:00:00.000Z",
  due_date: null,
  labels: ["EM HOMOLOGAÇÃO"],
  web_url: `http://gitlab/${iid}`,
  ...over,
});

// Fakes -----------------------------------------------------------------------

function fakeGitLab(items, nextPage = null, participants = {}) {
  const calls = [];
  return {
    calls,
    listIssueParticipants: async (iid) => (participants[iid] || []).map((username) => ({ username })),
    listIssuesPage: async (filters) => {
      calls.push(filters);
      return { items, nextPage };
    },
  };
}

function fakeMapping(existing = []) {
  const saved = [];
  return {
    saved,
    // Depois de gravar, a releitura enxerga o que foi salvo nesta rodada.
    listMappingsForIids: async ({ iids }) => {
      const byIid = new Map(existing.map((m) => [m.pmo_gitlab_iid, m]));
      for (const sv of saved) byIid.set(sv.gitlabIid, { pmo_gitlab_iid: sv.gitlabIid, pmo_plannertaskid: sv.plannerTaskId });
      return [...byIid.values()].filter((m) => iids.includes(m.pmo_gitlab_iid));
    },
    listMappingsByPlan: async () => existing,
    saveMappingPremium: async (args) => {
      saved.push(args);
      return { pmo_mapeamentoplannerid: `m-${args.gitlabIid}` };
    },
    hasGitlabUpdatedAtColumn: async () => true,
  };
}

const bucketOfBind = (entity) => /\(([^)]+)\)/.exec(entity?.["msdyn_projectbucket@odata.bind"] || "")?.[1];

function fakePremium(taskIds = {}, existingSubjects = {}, { currentLabels = {}, labelResult = {}, taskBuckets = {}, planTasks, team, assignments = {} } = {}) {
  const calls = [];
  // Atribuições: taskId → Set(teamId); só existem depois do execute.
  const atribuicoes = new Map(Object.entries(assignments).map(([k, v]) => [k, new Set(v)]));
  const pendingAssign = [];
  let setSeq = 0;
  // Tasks "criadas" no set: só existem depois do execute (o Dataverse
  // aplica o operation set de forma assíncrona).
  const pending = new Map();
  const materializadas = new Map((planTasks || []).map((t) => [t.msdyn_projecttaskid, { ...t }]));
  // Bucket atual de cada task. Como no Project real: a criação grava o
  // bucket; o update COMPLETO (com assunto) não move; só o update que traz
  // apenas o bucket move. Task pré-existente sem bucket informado está no
  // bucket padrão.
  const buckets = new Map(Object.entries(taskBuckets));
  const kinds = new Map();

  return {
    calls,
    createOperationSet: async ({ description }) => {
      setSeq += 1;
      calls.push({ op: "createSet", description });
      return `set-${setSeq}`;
    },
    queueCreateTasks: async ({ operationSetId, entities }) => {
      calls.push({ op: "queueCreate", operationSetId, entities });
      for (const e of entities) { pending.set(e.msdyn_projecttaskid, e); kinds.set(e.msdyn_projecttaskid, "create"); }
    },
    queueUpdateTasks: async ({ operationSetId, entities }) => {
      calls.push({ op: "queueUpdate", operationSetId, entities });
      for (const e of entities) { pending.set(e.msdyn_projecttaskid, e); kinds.set(e.msdyn_projecttaskid, "update"); }
    },
    executeOperationSet: async ({ operationSetId }) => {
      calls.push({ op: "execute", operationSetId });
      for (const [id, entity] of pending) {
        const onlyBucket = Object.keys(entity).every((k) => ["@odata.type", "msdyn_projecttaskid", "msdyn_projectbucket@odata.bind"].includes(k));
        if (!onlyBucket) materializadas.set(id, { ...materializadas.get(id), ...entity });
        if (kinds.get(id) === "create" || onlyBucket) buckets.set(id, bucketOfBind(entity));
      }
      pending.clear();
      for (const a of pendingAssign.splice(0)) {
        const taskId = /\(([^)]+)\)/.exec(a["msdyn_taskid@odata.bind"])[1];
        const teamId = /\(([^)]+)\)/.exec(a["msdyn_projectteamid@odata.bind"])[1];
        if (!atribuicoes.has(taskId)) atribuicoes.set(taskId, new Set());
        atribuicoes.get(taskId).add(teamId);
      }
    },
    assignmentsOf: (taskId) => [...(atribuicoes.get(taskId) || [])].sort(),
    ...(team ? {
      listPlanTeam: async () => team,
      listTaskAssignmentsForTasks: async ({ taskIds }) =>
        new Map((taskIds || []).map((id) => [id, new Set(atribuicoes.get(id) || [])])),
      queueCreateAssignments: async ({ operationSetId, entities }) => {
        calls.push({ op: "queueAssign", operationSetId, entities });
        pendingAssign.push(...entities);
      },
    } : {}),
    bucketOf: (taskId) => buckets.get(taskId) ?? BUCKET_ID,
    taskOf: (taskId) => materializadas.get(taskId),
    ...(planTasks ? { listPlanTasks: async () => [...materializadas.values()] } : {}),
    abandonOperationSet: async ({ operationSetId }) => {
      calls.push({ op: "abandon", operationSetId });
    },
    discardOperationSet: async ({ operationSetId }) => {
      calls.push({ op: "discard", operationSetId });
    },
    getTaskById: async ({ taskId }) => {
      const e = materializadas.get(taskId);
      if (!e) return null;
      return {
        msdyn_projecttaskid: taskId,
        msdyn_subject: e.msdyn_subject,
        msdyn_progress: e.msdyn_progress,
        msdyn_description: e.msdyn_description,
        msdyn_start: e.msdyn_start,
        msdyn_finish: e.msdyn_finish,
        _msdyn_projectbucket_value: buckets.get(taskId) ?? BUCKET_ID,
      };
    },
    synchronizeTaskLabels: async (args) => {
      calls.push({ op: "syncLabels", ...args });
      return { applied: args.labels || [], missing: [], ...labelResult };
    },
    listTaskLabelAssociationsForTasks: async ({ taskIds }) => {
      const map = new Map();
      for (const id of taskIds || []) map.set(id, new Set(currentLabels[id] || []));
      return map;
    },
    listProjectLabels: async () => [
      { msdyn_projectlabelid: "l-doing", msdyn_projectlabeltext: "Em homologação" },
    ],
    // onlyExisting = consulta ANTES de criar (o que já existe no plano);
    // sem o flag = lookup depois de criar (id da task recém-criada).
    findTaskIdsBySubjects: async ({ subjects, onlyExisting }) => {
      const map = {};
      if (onlyExisting) {
        for (const s of subjects) if (existingSubjects[s]) map[s] = existingSubjects[s];
        return map;
      }
      for (const s of subjects) map[s] = taskIds[s] || `task-for-${s}`;
      return map;
    },
  };
}

// ─── Cursor ───────────────────────────────────────────────────────────────────

test("encodeCursor/decodeCursor fazem round-trip", () => {
  const cursor = premiumSync.encodeCursor(3);
  assert.equal(premiumSync.decodeCursor(cursor).page, 3);
  assert.equal(premiumSync.decodeCursor(null).page, 1);
  assert.throws(() => premiumSync.decodeCursor("lixo"), /cursor/i);
});

// ─── dry run ──────────────────────────────────────────────────────────────────

test("syncPage em dry run devolve o diff sem escrever nada", async () => {
  const gitlab = fakeGitLab([issue(1), issue(2)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID,
    bucketId: BUCKET_ID,
    page: 1,
    pageSize: 100,
    dryRun: true,
    gitlab,
    mapping,
    premium,
    token: "tok",
    prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com",
    prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.ok, true);
  assert.equal(result.processed, 2);
  assert.equal(result.created, 2);
  assert.equal(result.updated, 0);
  assert.equal(result.unchanged, 0);
  assert.equal(result.skipped, 0);
  assert.equal(result.nextCursor, null);
  assert.equal(premium.calls.length, 0);
  assert.equal(mapping.saved.length, 0);
});

// ─── criação ─────────────────────────────────────────────────────────────────

test("syncPage cria tasks para issues sem mapping e grava o mapping com o id da task", async () => {
  const gitlab = fakeGitLab([issue(1), issue(2)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium({ "[#1] Issue 1": "task-1", "[#2] Issue 2": "task-2" });

  const result = await premiumSync.syncPage({
    planId: PLAN_ID,
    bucketId: BUCKET_ID,
    page: 1,
    pageSize: 100,
    gitlab,
    mapping,
    premium,
    token: "tok",
    prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com",
    prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.created, 2);
  assert.equal(result.updated, 0);

  const sets = premium.calls.filter((c) => c.op === "createSet");
  assert.equal(sets.length, 1);
  const queued = premium.calls.find((c) => c.op === "queueCreate");
  assert.equal(queued.entities.length, 2);
  assert.equal(queued.entities[0].msdyn_subject, "[#1] Issue 1");
  assert.ok(premium.calls.some((c) => c.op === "execute"));
  assert.ok(premium.calls.some((c) => c.op === "discard"));

  assert.equal(mapping.saved.length, 2);
  assert.equal(mapping.saved[0].gitlabIid, 1);
  // O id gravado é o GUID enviado no PssCreateV2 (o Dataverse respeita o
  // id do cliente) — não o que a consulta por assunto devolve.
  assert.equal(mapping.saved[0].plannerTaskId, queued.entities[0].msdyn_projecttaskid);
  assert.equal(mapping.saved[0].gitlabUpdatedAt, "2026-10-20T10:00:00.000Z");
  assert.equal(mapping.saved[0].planId, PLAN_ID);
});

test("syncPage atualiza task existente quando a issue mudou", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.updated, 1);
  assert.equal(result.created, 0);
  const queued = premium.calls.find((c) => c.op === "queueUpdate");
  assert.equal(queued.entities[0].msdyn_projecttaskid, "task-1");
  assert.equal(mapping.saved[0].plannerTaskId, "task-1");
});

test("syncPage não reescreve a task cuja issue não mudou", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.unchanged, 1);
  // Nenhum operation set: o conteúdo da task está em dia.
  assert.equal(premium.calls.filter((c) => c.op === "createSet").length, 0);
  assert.equal(premium.calls.filter((c) => c.op === "queueUpdate").length, 0);
  assert.equal(mapping.saved.length, 0);
});

test("syncPage espelha os rótulos do GitLab mesmo sem mudar o conteúdo da task", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["EM HOMOLOGAÇÃO", "SPRINT 66"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const labelCalls = premium.calls.filter((c) => c.op === "syncLabels");
  assert.equal(labelCalls.length, 1);
  assert.equal(labelCalls[0].taskId, "task-1");
  assert.deepEqual(labelCalls[0].labels, ["Em homologação"]);
});

test("syncPage reporta o rótulo que não existe no plano e não reescreve a task", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Apontamentos"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.deepEqual(result.missingLabels, ["Apontamentos"]);
  assert.equal(premium.calls.filter((c) => c.op === "syncLabels").length, 0);
  assert.equal(mapping.saved.length, 0);
});

test("syncPage remove do Planner o rótulo que saiu do GitLab", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: [] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { currentLabels: { "task-1": ["l-doing"] } });

  await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const labelCalls = premium.calls.filter((c) => c.op === "syncLabels");
  assert.equal(labelCalls.length, 1, "o rótulo que sobrou no Planner tem de ser removido");
  assert.deepEqual(labelCalls[0].labels, []);
});

test("syncPage reporta o rótulo bloqueado por associação invisível antiga", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Entrega em homologação"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { labelResult: { applied: [], blocked: ["Em homologação"] } });

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.deepEqual(result.blockedLabels, ["#1 Em homologação"]);
});

test("syncPage pula issue com label de cancelamento", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["CANCELADAS"] }), issue(2)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.skipped, 1);
  assert.equal(result.created, 1);
  assert.equal(mapping.saved.length, 1);
  assert.equal(mapping.saved[0].gitlabIid, 2);
});

test("syncPage fatia a criação em lotes de 100 (operation sets)", async () => {
  const items = Array.from({ length: 150 }, (_, i) => issue(i + 1));
  const gitlab = fakeGitLab(items);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 200,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const sets = premium.calls.filter((c) => c.op === "createSet");
  assert.equal(sets.length, 2);
  const queued = premium.calls.filter((c) => c.op === "queueCreate");
  assert.equal(queued[0].entities.length, 100);
  assert.equal(queued[1].entities.length, 50);
  assert.equal(result.created, 150);
});

test("syncPage registra erro de uma issue sem derrubar o lote", async () => {
  const gitlab = fakeGitLab([issue(1), issue(2)]);
  const mapping = fakeMapping([]);
  mapping.saveMappingPremium = async (args) => {
    if (args.gitlabIid === 1) throw new Error("Dataverse fora do ar");
    return { pmo_mapeamentoplannerid: `m-${args.gitlabIid}` };
  };
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].iid, 1);
  assert.match(result.errors[0].message, /Dataverse fora do ar/);
  assert.equal(result.created, 2);
});

test("syncPage devolve nextCursor quando há próxima página no GitLab", async () => {
  const gitlab = fakeGitLab([issue(1)], 2);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.notEqual(result.nextCursor, null);
  assert.equal(premiumSync.decodeCursor(result.nextCursor).page, 2);
});

// ─── Fase de issues fechadas (task vai a 100%) ────────────────────────────────

test("encodeCursor/decodeCursor preservam a fase", () => {
  const cursor = premiumSync.encodeCursor(2, "closed");
  const decoded = premiumSync.decodeCursor(cursor);
  assert.equal(decoded.page, 2);
  assert.equal(decoded.phase, "closed");
  assert.equal(premiumSync.decodeCursor(null).phase, "opened");
});

test("syncPage na fase fechada atualiza a task existente com 100% de progresso", async () => {
  const gitlab = fakeGitLab([issue(1, { state: "closed", updated_at: "2026-10-26T09:00:00.000Z" })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-20T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100, phase: "closed",
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.updated, 1);
  assert.equal(result.created, 0);
  assert.equal(gitlab.calls[0].state, "closed");
  const queued = premium.calls.find((c) => c.op === "queueUpdate");
  // msdyn_progress é razão 0..1 nesta API (1 = 100%).
  assert.equal(queued.entities[0].msdyn_progress, 1);
  assert.equal(queued.entities[0].msdyn_projecttaskid, "task-1");
});

test("syncPage na fase fechada não cria task para issue sem mapping", async () => {
  const gitlab = fakeGitLab([issue(2, { state: "closed" })]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100, phase: "closed",
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.created, 0);
  assert.equal(result.updated, 0);
  assert.equal(result.skipped, 1);
  assert.equal(premium.calls.length, 0);
  assert.equal(mapping.saved.length, 0);
});

test("syncPage encerra a fase aberta e devolve o cursor da fase fechada", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100, includeClosed: true,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const decoded = premiumSync.decodeCursor(result.nextCursor);
  assert.equal(decoded.page, 1);
  assert.equal(decoded.phase, "closed");
});

test("syncPage na fase fechada devolve cursor da própria fase quando há próxima página", async () => {
  const gitlab = fakeGitLab([issue(1, { state: "closed" })], 2);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100, phase: "closed", includeClosed: true,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const decoded = premiumSync.decodeCursor(result.nextCursor);
  assert.equal(decoded.page, 2);
  assert.equal(decoded.phase, "closed");
});

test("syncPage na fase fechada não aplica o filtro de label de cancelamento", async () => {
  const gitlab = fakeGitLab([issue(1, { state: "closed", labels: ["CANCELADAS"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-20T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100, phase: "closed",
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);
});

test("syncPage adota task existente com o mesmo assunto em vez de criar duplicata", async () => {
  const gitlab = fakeGitLab([issue(1), issue(2)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium({}, { "[#1] Issue 1": "task-orfa" });

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(result.created, 2);

  const created = premium.calls.filter((c) => c.op === "queueCreate");
  assert.equal(created.length, 1);
  assert.equal(created[0].entities.length, 1);
  assert.equal(created[0].entities[0].msdyn_subject, "[#2] Issue 2");

  const updated = premium.calls.find((c) => c.op === "queueUpdate");
  assert.ok(updated, "a task orfa deve ser atualizada com o conteudo atual");
  assert.equal(updated.entities[0].msdyn_projecttaskid, "task-orfa");

  assert.equal(mapping.saved.length, 2);
  const orfa = mapping.saved.find((s) => s.gitlabIid === 1);
  assert.equal(orfa.plannerTaskId, "task-orfa");
});

// ─── Ciclo de vida do operation set ───────────────────────────────────────────

test("o registro do operation set só é apagado depois que a task materializa", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  // O fake registra o getTaskById para conferir a ordem das operações.
  const getCalls = [];
  const original = premium.getTaskById;
  premium.getTaskById = async (args) => {
    getCalls.push(args.taskId);
    return original(args);
  };

  await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const ordem = premium.calls.map((c) => c.op);
  const iExecute = ordem.indexOf("execute");
  const iDiscard = ordem.indexOf("discard");
  assert.ok(iExecute >= 0 && iDiscard > iExecute, "o discard tem que vir depois do execute");
  assert.ok(getCalls.length > 0, "a task precisa ser conferida antes do discard");
  assert.equal(mapping.saved.length, 1);
  assert.equal(mapping.saved[0].plannerTaskId, getCalls[0]);
});

test("task que não materializa não grava mapping e vira erro no resultado", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();
  premium.getTaskById = async () => null; // nunca materializa

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
    materializeTimeoutMs: 50, materializeDelayMs: 1,
  });

  assert.equal(mapping.saved.length, 0, "mapping não pode apontar para task inexistente");
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].iid, 1);
});

test("update não confirmado não avança o mapping (a issue volta a ser alterada na próxima rodada)", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium();
  premium.getTaskById = async () => null; // nunca materializa

  const result = await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
    materializeTimeoutMs: 50, materializeDelayMs: 1,
  });

  assert.equal(result.errors.length, 1, "o update não confirmado precisa ser reportado");
  assert.equal(result.errors[0].iid, 1);
  assert.equal(result.updated, 0, "update não confirmado não conta como atualizado");
  // O pmo_gitlab_updatedat do mapping não pode avançar: se avançasse, o diff
  // da próxima rodada veria a issue como "unchanged" e o update perdido
  // nunca mais seria tentado — o erro viraria permanente e silencioso.
  assert.equal(mapping.saved.length, 0, "mapping não pode avançar quando o update não foi confirmado");
});

// ─── Janela incremental (varredura do que mudou) ─────────────────────────────

test("syncPage repassa a janela updated_after ao GitLab na fase aberta", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    updatedAfter: "2026-10-28T10:00:00.000Z",
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  assert.equal(gitlab.calls[0].updatedAfter, "2026-10-28T10:00:00.000Z");
});

test("syncPage na fase fechada varre todas as issues fechadas, sem janela", async () => {
  const gitlab = fakeGitLab([issue(1, { state: "closed" })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-20T00:00:00.000Z" },
  ]);
  const premium = fakePremium();

  await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100, phase: "closed",
    updatedAfter: "2026-10-28T10:00:00.000Z",
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  // A fase fechada é o que garante que uma issue fechada há semanas (fora da
  // janela) ainda chegue a 100%. Filtrá-la pela janela perderia esse caso.
  assert.equal(gitlab.calls[0].updatedAfter, undefined);
  assert.equal(gitlab.calls[0].state, "closed");
});

test("syncPage cria a task no bucket da etapa quando recebe bucketsByName", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Em desenvolvimento"] }), issue(2, { labels: ["SPRINT 66"] })]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();

  await premiumSync.syncPage({
    planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
    bucketsByName: new Map([["Em desenvolvimento", "b-dev"]]),
    gitlab, mapping, premium, token: "tok", prdToken: "prd-tok",
    orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
  });

  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  const bucketOf = (iid) => created.find((e) => e.msdyn_subject.startsWith(`[#${iid}]`))["msdyn_projectbucket@odata.bind"];
  assert.equal(bucketOf(1), "/msdyn_projectbuckets(b-dev)");
  assert.equal(bucketOf(2), `/msdyn_projectbuckets(${BUCKET_ID})`, "sem bucket da etapa, usa o padrão");
});

// ─── Mudança de etapa: mover a task de bucket ────────────────────────────────
//
// O update completo da task (assunto, datas, notas, bucket) NÃO move o
// bucket no Project — só um update com apenas o bucket move.

const SYNC_ARGS = {
  planId: PLAN_ID, bucketId: BUCKET_ID, page: 1, pageSize: 100,
  token: "tok", prdToken: "prd-tok",
  orgUrl: "https://org.crm.dynamics.com", prdBaseUrl: "https://prd.crm.dynamics.com",
};

test("syncPage move a task existente para o bucket da nova etapa", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Em desenvolvimento"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { taskBuckets: { "task-1": "b-backlog" } });

  const result = await premiumSync.syncPage({
    ...SYNC_ARGS, gitlab, mapping, premium,
    bucketsByName: new Map([["Em desenvolvimento", "b-dev"], ["Backlog", "b-backlog"]]),
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.updated, 1);
  assert.equal(premium.bucketOf("task-1"), "b-dev");
  const bucketOnly = premium.calls
    .filter((c) => c.op === "queueUpdate")
    .flatMap((c) => c.entities)
    .find((e) => e.msdyn_subject === undefined);
  assert.deepEqual(Object.keys(bucketOnly).sort(), ["@odata.type", "msdyn_projectbucket@odata.bind", "msdyn_projecttaskid"]);
  assert.equal(mapping.saved[0].plannerBucketId, "b-dev");
});

test("syncPage não envia o update de bucket quando a task já está na etapa certa", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Em desenvolvimento"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { taskBuckets: { "task-1": "b-dev" } });

  await premiumSync.syncPage({
    ...SYNC_ARGS, gitlab, mapping, premium,
    bucketsByName: new Map([["Em desenvolvimento", "b-dev"]]),
  });

  assert.equal(premium.calls.filter((c) => c.op === "createSet").length, 1, "só o set do update completo");
});

test("o set da mudança de bucket só é descartado depois que a task muda de bucket", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Em desenvolvimento"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { taskBuckets: { "task-1": "b-backlog" } });
  const original = premium.getTaskById;
  premium.getTaskById = async (args) => {
    premium.calls.push({ op: "get", bucket: premium.bucketOf(args.taskId) });
    return original(args);
  };

  await premiumSync.syncPage({
    ...SYNC_ARGS, gitlab, mapping, premium,
    bucketsByName: new Map([["Em desenvolvimento", "b-dev"]]),
  });

  const ops = premium.calls.map((c) => c.op);
  const lastDiscard = ops.lastIndexOf("discard");
  const movedSeen = premium.calls.findIndex((c) => c.op === "get" && c.bucket === "b-dev");
  assert.ok(movedSeen >= 0 && movedSeen < lastDiscard, ops.join(","));
});

test("bucket que não muda no prazo vira erro e não avança o mapping", async () => {
  const gitlab = fakeGitLab([issue(1, { labels: ["Em desenvolvimento"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { taskBuckets: { "task-1": "b-backlog" } });
  const original = premium.getTaskById;
  premium.getTaskById = async (args) => ({ ...(await original(args)), _msdyn_projectbucket_value: "b-backlog" });

  const result = await premiumSync.syncPage({
    ...SYNC_ARGS, gitlab, mapping, premium, materializeTimeoutMs: 50, materializeDelayMs: 5,
    bucketsByName: new Map([["Em desenvolvimento", "b-dev"]]),
  });

  assert.equal(result.updated, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].message, /bucket/);
  assert.equal(mapping.saved.length, 0);
});

// ─── withStageBuckets: o sync automático usa os buckets por etapa ────────────

test("withStageBuckets passa ao syncPage o mapa nome → id dos buckets do plano", async () => {
  const seen = [];
  const listed = [];
  const wrapped = premiumSync.withStageBuckets(
    async (args) => { seen.push(args); return { ok: true }; },
    async ({ projectId }) => {
      listed.push(projectId);
      return [{ id: "b-dev", name: "Em desenvolvimento" }, { id: "b-back", name: "Backlog" }];
    },
  );

  await wrapped({ planId: PLAN_ID, page: 1 });

  assert.deepEqual(listed, [PLAN_ID]);
  assert.equal(seen[0].page, 1);
  assert.equal(seen[0].bucketsByName.get("Em desenvolvimento"), "b-dev");
  assert.equal(seen[0].bucketsByName.get("Backlog"), "b-back");
});

test("withStageBuckets segue sem o mapa quando não consegue listar os buckets", async () => {
  const seen = [];
  const wrapped = premiumSync.withStageBuckets(
    async (args) => { seen.push(args); return { ok: true }; },
    async () => { throw new Error("sem token"); },
  );

  await wrapped({ planId: PLAN_ID, dryRun: true });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].bucketsByName, undefined);
});

// ─── Eventos de progresso (popup do Kanban) ───────────────────────────────────

test("syncPage avisa o resultado de cada issue: nova, atualizada, igual, pulada", async () => {
  const gitlab = fakeGitLab([
    issue(1),
    issue(2),
    issue(3),
    issue(4, { labels: ["CANCELADAS"] }),
  ]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 2, pmo_plannertaskid: "task-2", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
    { pmo_gitlab_iid: 3, pmo_plannertaskid: "task-3", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { currentLabels: { "task-3": ["l-doing"] } });
  const eventos = [];

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium, onEvent: (e) => eventos.push(e) });

  const acao = (iid) => eventos.find((e) => e.tipo === "item" && e.iid === iid)?.acao;
  assert.equal(acao(1), "nova");
  assert.equal(acao(2), "atualizada");
  assert.equal(acao(3), "igual");
  assert.equal(acao(4), "pulada");
  const item1 = eventos.find((e) => e.tipo === "item" && e.iid === 1);
  assert.equal(item1.titulo, "Issue 1");
  assert.equal(item1.url, "http://gitlab/1");
  assert.ok(eventos.some((e) => e.tipo === "etapa"), "avisa a etapa em andamento");
});

test("syncPage avisa o erro da issue cuja task não confirmou, com o motivo", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([]);
  const premium = fakePremium();
  premium.getTaskById = async () => null;
  const eventos = [];

  await premiumSync.syncPage({
    ...SYNC_ARGS, gitlab, mapping, premium, materializeTimeoutMs: 20, materializeDelayMs: 5,
    onEvent: (e) => eventos.push(e),
  });

  const ev = eventos.find((e) => e.tipo === "item" && e.iid === 1);
  assert.equal(ev.acao, "erro");
  assert.match(ev.mensagem, /não apareceu/);
});

test("syncPage avisa 'rotulos' quando só os rótulos da task mudaram", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-25T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { currentLabels: { "task-1": [] } });
  const eventos = [];

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium, onEvent: (e) => eventos.push(e) });

  assert.equal(eventos.find((e) => e.tipo === "item" && e.iid === 1)?.acao, "rotulos");
});

test("issue atualizada que também acerta rótulos é avisada uma vez só", async () => {
  const gitlab = fakeGitLab([issue(1)]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { currentLabels: { "task-1": [] } });
  const eventos = [];

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium, onEvent: (e) => eventos.push(e) });

  const itens = eventos.filter((e) => e.tipo === "item" && e.iid === 1).map((e) => e.acao);
  assert.deepEqual(itens, ["atualizada"]);
});


// ─── Tasks antigas do plano (cadastradas à mão, sem "[#iid]") ────────────────
//
// O plano de produção alimenta um Power BI: o sync reconhece a task antiga
// pelo código da HU e só a leva a 100% quando a issue fecha.

const legacyTask = (id, subject, over = {}) => ({
  msdyn_projecttaskid: id, msdyn_subject: subject, msdyn_summary: false,
  createdon: "2025-01-01T00:00:00Z", msdyn_progress: 0.4, ...over,
});

test("issue aberta sem vínculo adota a task antiga da HU sem escrever nela", async () => {
  const gitlab = fakeGitLab([issue(723, { title: "HU0541 - [Curso] Editar Curso do Catálogo" })]);
  const mapping = fakeMapping([]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - [Curso] Editar Curso do Catálogo")] });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium });

  assert.deepEqual(result.errors, []);
  assert.equal(result.created, 0);
  assert.equal(premium.calls.filter((c) => c.op === "createSet").length, 0, "nada é gravado no Planner");
  assert.equal(premium.calls.filter((c) => c.op === "syncLabels").length, 0, "rótulos não são tocados");
  assert.equal(mapping.saved.length, 1);
  assert.equal(mapping.saved[0].plannerTaskId, "antiga");
  assert.equal(premium.taskOf("antiga").msdyn_progress, 0.4, "progresso manual preservado");
});

test("issue fechada leva a task antiga a 100% e só o progresso é enviado", async () => {
  const gitlab = fakeGitLab([issue(723, { title: "HU0541 - Editar Curso", state: "closed" })]);
  const mapping = fakeMapping([]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - Editar Curso")] });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, phase: "closed", gitlab, mapping, premium });

  assert.deepEqual(result.errors, []);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);
  const sent = premium.calls.filter((c) => c.op === "queueUpdate").flatMap((c) => c.entities);
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["@odata.type", "msdyn_progress", "msdyn_projecttaskid"]);
  assert.equal(premium.taskOf("antiga").msdyn_progress, 1);
  assert.equal(premium.taskOf("antiga").msdyn_subject, "HU0541 - Editar Curso", "título intacto");
  assert.equal(mapping.saved[0].plannerTaskId, "antiga");
});

test("task antiga já vinculada: issue aberta alterada não escreve nada e não mexe em rótulo", async () => {
  const gitlab = fakeGitLab([issue(723, { title: "HU0541 - Editar Curso", labels: ["Em homologação"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 723, pmo_plannertaskid: "antiga", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - Editar Curso")] });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium });

  assert.deepEqual(result.errors, []);
  assert.equal(premium.calls.filter((c) => c.op === "createSet").length, 0);
  assert.equal(premium.calls.filter((c) => c.op === "syncLabels").length, 0);
  assert.equal(mapping.saved.length, 1, "o vínculo avança o updated_at para não reprocessar");
});

test("task antiga já em 100% não é reescrita quando a issue fecha", async () => {
  const gitlab = fakeGitLab([issue(723, { title: "HU0541 - Editar Curso", state: "closed" })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 723, pmo_plannertaskid: "antiga", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - Editar Curso", { msdyn_progress: 1 })] });

  await premiumSync.syncPage({ ...SYNC_ARGS, phase: "closed", gitlab, mapping, premium });

  assert.equal(premium.calls.filter((c) => c.op === "createSet").length, 0);
});

test("task antiga já vinculada a outra issue não é adotada: a issue ganha task nova com [#iid]", async () => {
  const gitlab = fakeGitLab([issue(714, { title: "HU0481 - Cadastrar Ato Autorizativo" })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 664, pmo_plannertaskid: "antiga", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0481 - Cadastrar Ato Autorizativo")] });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium });

  assert.equal(result.created, 1);
  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  assert.match(created[0].msdyn_subject, /^\[#714\] /);
});

test("task criada pelo sync ([#iid]) continua com o espelho completo", async () => {
  const gitlab = fakeGitLab([issue(1, { title: "HU0001 - Teste" })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("task-1", "[#1] HU0001 - Teste")] });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium });

  assert.equal(result.updated, 1);
  const sent = premium.calls.filter((c) => c.op === "queueUpdate").flatMap((c) => c.entities);
  assert.equal(sent[0].msdyn_subject, "[#1] HU0001 - Teste");
});

test("dry run lista as tasks antigas que seriam adotadas, sem escrever", async () => {
  const gitlab = fakeGitLab([
    issue(723, { title: "HU0541 - Editar Curso" }),
    issue(800, { title: "HU0900 - Sem task antiga" }),
  ]);
  const mapping = fakeMapping([]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - Editar Curso")] });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, dryRun: true, gitlab, mapping, premium });

  assert.equal(result.created, 1);
  assert.equal(mapping.saved.length, 0);
  assert.equal(premium.calls.filter((c) => c.op === "createSet").length, 0);
  assert.deepEqual(result.legacy.map((l) => [l.iid, l.taskId, l.acao]), [[723, "antiga", "vincular"]]);
});

// ─── Posição na árvore do plano ──────────────────────────────────────────────
//
// Sem a tarefa-pai, a task nova cai no nível 1, fora da hierarquia.

test("task nova de HU que já existe no plano entra ao lado da task da HU", async () => {
  const gitlab = fakeGitLab([issue(867, { title: "Apontamentos - HU0311 - Excluir Unidade Vinculada" })]);
  const premium = fakePremium({}, {}, { planTasks: [
    legacyTask("hu0311", "HU0311 - [Instituição] Excluir/Inativar Unidades Vinculadas", { _msdyn_parenttask_value: "manter-unidade" }),
    legacyTask("novas", "Novas do GitLab", { msdyn_summary: true, _msdyn_parenttask_value: "raiz" }),
  ] });

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium });

  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  assert.equal(created[0]["msdyn_parenttask@odata.bind"], "/msdyn_projecttasks(manter-unidade)");
});

test("task nova de HU que não existe no plano entra em Novas do GitLab", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "HU0900 - Funcionalidade nova" })]);
  const premium = fakePremium({}, {}, { planTasks: [
    legacyTask("novas", "Novas do GitLab", { msdyn_summary: true, _msdyn_parenttask_value: "raiz" }),
  ] });

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium });

  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  assert.equal(created[0]["msdyn_parenttask@odata.bind"], "/msdyn_projecttasks(novas)");
});

test("sem Novas do GitLab no plano a task nova não recebe tarefa-pai", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "Sem código" })]);
  const premium = fakePremium({}, {}, { planTasks: [] });

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium });

  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  assert.equal("msdyn_parenttask@odata.bind" in created[0], false);
});


// ─── Atribuições = participantes da issue no GitLab ──────────────────────────

const TEAM = [
  { teamId: "tm-luis", email: "luispinho@mec.gov.br" },
  { teamId: "tm-pimenta", email: "antoniopimenta@mec.gov.br" },
];

test("task nova recebe como atribuídos os participantes que são da equipe do plano", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "HU0900 - Nova" })], null, { 900: ["luispinho", "antoniopimenta", "fulano"] });
  const premium = fakePremium({}, {}, { planTasks: [], team: TEAM });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium });

  assert.deepEqual(result.errors, []);
  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  assert.deepEqual(premium.assignmentsOf(created[0].msdyn_projecttaskid), ["tm-luis", "tm-pimenta"]);
});

test("task do sync atualizada só ganha as atribuições que faltam", async () => {
  const gitlab = fakeGitLab([issue(1, { title: "HU0001 - Teste" })], null, { 1: ["luispinho", "antoniopimenta"] });
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-10T00:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, {
    planTasks: [legacyTask("task-1", "[#1] HU0001 - Teste")], team: TEAM, assignments: { "task-1": ["tm-luis", "tm-manual"] },
  });

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium });

  const sent = premium.calls.filter((c) => c.op === "queueAssign").flatMap((c) => c.entities);
  assert.equal(sent.length, 1);
  assert.deepEqual(premium.assignmentsOf("task-1"), ["tm-luis", "tm-manual", "tm-pimenta"], "atribuição manual preservada");
});

test("task antiga não recebe atribuições do GitLab", async () => {
  const gitlab = fakeGitLab([issue(723, { title: "HU0541 - Editar Curso", state: "closed" })], null, { 723: ["luispinho"] });
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - Editar Curso")], team: TEAM });

  await premiumSync.syncPage({ ...SYNC_ARGS, phase: "closed", gitlab, mapping: fakeMapping([]), premium });

  assert.equal(premium.calls.filter((c) => c.op === "queueAssign").length, 0);
});

// ─── Colunas personalizadas (TIME, KANBAN, Estágio da HU, Rótulos2, Rótulo3) ──
//
// Gravadas pela API do Project (PSS) a partir dos rótulos do GitLab; só em
// task do sync ([#iid]); sem rótulo correspondente a coluna não é tocada.

const PSS_FIELDS = [
  { id: "F-TIME", name: "TIME", custom: true, values: [
    { id: "O-CHILLI", value: "TIME CHILLI", order: 1 }, { id: "O-PEPPER", value: "TIME PEPPER", order: 2 },
  ] },
  { id: "F-KANBAN", name: "KANBAN", custom: true, values: [
    { id: "O-DEV", value: "Desenvolvimento", order: 4 }, { id: "O-HOMOLOG", value: "Em homologação", order: 7 },
  ] },
];

function fakePss({ values = {}, failOpen = false, failPatch = {} } = {}) {
  const patches = [];
  const opened = [];
  const openPss = async ({ planId }) => {
    opened.push(planId);
    if (failOpen) throw new Error("PSS openproject falhou (401)");
    return {
      listFields: async () => PSS_FIELDS,
      listTaskValues: async () => new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v])),
      patchTask: async (taskId, body) => {
        if (failPatch[taskId]) throw new Error(failPatch[taskId]);
        patches.push({ taskId, body });
      },
    };
  };
  return { openPss, patches, opened };
}

test("task nova recebe TIME e KANBAN pelos rótulos do GitLab", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "HU0900 - Nova", labels: ["Time PEPPER", "EM HOMOLOGAÇÃO"] })]);
  const premium = fakePremium({}, {}, { planTasks: [] });
  const pss = fakePss();

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium, openPss: pss.openPss });

  assert.deepEqual(result.errors, []);
  const created = premium.calls.filter((c) => c.op === "queueCreate").flatMap((c) => c.entities);
  assert.deepEqual(pss.patches, [{ taskId: created[0].msdyn_projecttaskid, body: { "F-TIME": "O-PEPPER", "F-KANBAN": "O-HOMOLOG" } }]);
  assert.equal(result.columns.updated, 1);
});

test("task do sync só recebe as colunas que diferem do valor atual", async () => {
  const gitlab = fakeGitLab([issue(1, { title: "HU0001 - Teste", labels: ["Time PEPPER", "Em desenvolvimento"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-20T10:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("task-1", "[#1] HU0001 - Teste")] });
  const pss = fakePss({ values: { "TASK-1": { "F-TIME": "o-pepper", "F-KANBAN": "O-HOMOLOG" } } });

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium, openPss: pss.openPss });

  assert.deepEqual(pss.patches, [{ taskId: "task-1", body: { "F-KANBAN": "O-DEV" } }], "issue igual também é conferida; TIME já certo");
});

test("coluna já igual ao GitLab não gera escrita", async () => {
  const gitlab = fakeGitLab([issue(1, { title: "HU0001 - Teste", labels: ["Time CHILLI"] })]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-20T10:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("task-1", "[#1] HU0001 - Teste")] });
  const pss = fakePss({ values: { "task-1": { "F-TIME": "O-CHILLI" } } });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium, openPss: pss.openPss });

  assert.deepEqual(pss.patches, []);
  assert.equal(result.columns.updated, 0);
});

test("task antiga não tem colunas gravadas pelo sync", async () => {
  const gitlab = fakeGitLab([issue(723, { title: "HU0541 - Editar Curso", labels: ["Time PEPPER"] })]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("antiga", "HU0541 - Editar Curso")] });
  const pss = fakePss();

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium, openPss: pss.openPss });

  assert.deepEqual(pss.patches, []);
});

test("sem rótulo correspondente nenhuma coluna é tocada (nem o PSS é aberto)", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "HU0900 - Nova", labels: ["Instituição"] })]);
  const premium = fakePremium({}, {}, { planTasks: [] });
  const pss = fakePss();

  await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium, openPss: pss.openPss });

  assert.deepEqual(pss.patches, []);
  assert.deepEqual(pss.opened, []);
});

test("falha ao abrir o PSS não derruba o sync: as tasks são gravadas e o motivo é informado", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "HU0900 - Nova", labels: ["Time PEPPER"] })]);
  const premium = fakePremium({}, {}, { planTasks: [] });
  const pss = fakePss({ failOpen: true });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping: fakeMapping([]), premium, openPss: pss.openPss });

  assert.equal(result.created, 1);
  assert.deepEqual(result.errors, []);
  assert.match(result.columns.error, /openproject.*401/);
});

test("falha ao gravar a coluna de uma task vira erro da issue, sem parar as outras", async () => {
  const gitlab = fakeGitLab([
    issue(1, { title: "HU0001 - A", labels: ["Time PEPPER"] }),
    issue(2, { title: "HU0002 - B", labels: ["Time CHILLI"] }),
  ]);
  const mapping = fakeMapping([
    { pmo_gitlab_iid: 1, pmo_plannertaskid: "task-1", pmo_gitlab_updatedat: "2026-10-20T10:00:00.000Z" },
    { pmo_gitlab_iid: 2, pmo_plannertaskid: "task-2", pmo_gitlab_updatedat: "2026-10-20T10:00:00.000Z" },
  ]);
  const premium = fakePremium({}, {}, { planTasks: [legacyTask("task-1", "[#1] A"), legacyTask("task-2", "[#2] B")] });
  const pss = fakePss({ failPatch: { "task-1": "PSS PATCH falhou (404)" } });

  const result = await premiumSync.syncPage({ ...SYNC_ARGS, gitlab, mapping, premium, openPss: pss.openPss });

  assert.deepEqual(pss.patches.map((p) => p.taskId), ["task-2"]);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].iid, 1);
  assert.match(result.errors[0].message, /colunas.*404/);
});

test("dry run não abre o PSS", async () => {
  const gitlab = fakeGitLab([issue(900, { title: "HU0900 - Nova", labels: ["Time PEPPER"] })]);
  const pss = fakePss();

  await premiumSync.syncPage({ ...SYNC_ARGS, dryRun: true, gitlab, mapping: fakeMapping([]), premium: fakePremium({}, {}, { planTasks: [] }), openPss: pss.openPss });

  assert.deepEqual(pss.opened, []);
});
