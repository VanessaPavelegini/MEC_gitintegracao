"use strict";

// Azure Function: syncGitLabPlannerPremiumUsuario
//
// Botão "Sincronizar com o Planner" do Kanban (spfx_mec-main / kanbanGit).
// Roda o sync incremental GitLab → Planner Premium com a identidade de quem
// clicou (on-behalf-of) — ver premiumUserSync.js.
//
// Endpoints (authLevel anonymous: a autenticação é o token do usuário):
//   GET  /api/gitlab-planner-premium-sync-usuario           → { allowed, user } — o botão aparece?
//                                                             ?como=<email> no "Ver como" do Portal
//   POST /api/gitlab-planner-premium-sync-usuario           → 202 { jobId } — põe o sync na fila
//        body opcional: { planId } — planId vem da propriedade
//        "Plano de destino" do web part (padrão: PREMIUM_HOMOLOGACAO_PLAN_ID);
//        janela fixa de 3 dias (BUTTON_LOOKBACK_MINUTES em premiumUserSync.js)
//   GET  /api/gitlab-planner-premium-sync-usuario/progresso/{jobId}
//                                                           → progresso (premiumSyncProgress) — só do dono
//
// Fila: a sincronização pode levar minutos (mais que os ~230 s de uma resposta
// HTTP). O POST troca o token (OBO) e põe a mensagem na fila
// PREMIUM_SYNC_USUARIO_QUEUE; o worker roda o sync e grava o progresso em
// blob (container PREMIUM_SYNC_PROGRESS_CONTAINER). A mensagem leva o token
// do Dataverse do usuário (vale ~1 h) — fica na mesma Storage Account que já
// guarda o refresh token da conta de serviço.
//
// Variáveis de ambiente:
//   AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET  → app-pnld
//   PREMIUM_SYNC_USUARIOS_AUTORIZADOS  → e-mails separados por vírgula
//   AzureWebJobsStorage                → fila e blobs de progresso
//   DATAVERSE_URL_PREMIUM / DATAVERSE_URL / PREMIUM_HOMOLOGACAO_*_ID
//
// CORS: o Function App precisa aceitar https://mecbrasil.sharepoint.com.

const crypto = require("node:crypto");
const { app, output } = require("@azure/functions");

const gitlabService = require("./gitlabService");
const premiumDataverse = require("./premiumDataverse");
const premiumMapping = require("./premiumMapping");
const premiumSync = require("./premiumSync");
const premiumPss = require("./premiumPss");
const { runPremiumChanges } = require("./premiumChangesHandler");
const { acquireLock, releaseLock } = require("./premiumSyncLock");
const tableStorage = require("./tableStorage");
const { createProgress } = require("./premiumSyncProgress");
const {
  runUserSync, checkUserSync, runQueuedSync, getUserSyncProgress, exchangeOnBehalfOf,
} = require("./premiumUserSync");

const ORG_URL = process.env.DATAVERSE_URL_PREMIUM || "https://orgcf194dda.crm.dynamics.com";
const PRD_URL = process.env.DATAVERSE_URL;
const DEFAULT_PLAN_ID = process.env.PREMIUM_HOMOLOGACAO_PLAN_ID || "b7c07b90-9ddc-4af3-8190-d52ca9281ab1";
const DEFAULT_BUCKET_ID = process.env.PREMIUM_HOMOLOGACAO_BUCKET_ID || "42f96e1e-95df-f111-84dc-7c1e520d9550";

const QUEUE_NAME = process.env.PREMIUM_SYNC_USUARIO_QUEUE || "premium-sync-usuario";
const PROGRESS_CONTAINER = process.env.PREMIUM_SYNC_PROGRESS_CONTAINER || "premium-sync-progresso";

const gitlab = {
  listIssuesPage: (filters) => gitlabService.listIssuesPage(filters),
  listIssueParticipants: (iid) => gitlabService.listIssueParticipants(iid),
};

// ─── Storage ──────────────────────────────────────────────────────────────────

function blobService() {
  if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;
  const { BlobServiceClient } = require("@azure/storage-blob");
  const connStr = process.env.AZURE_STORAGE_CONNECTION_STRING || process.env.AzureWebJobsStorage;
  if (!connStr) {
    throw new Error("AZURE_STORAGE_CONNECTION_STRING não configurada — sem trava e sem progresso.");
  }
  return BlobServiceClient.fromConnectionString(connStr);
}

const LOCK_BLOB_NAME = process.env.PREMIUM_SYNC_LOCK_BLOB || "premium-sync-lock.json";

function lockBlobClient() {
  const container = process.env.PREMIUM_SYNC_BLOB_CONTAINER || "service-tokens";
  return blobService().getContainerClient(container).getBlockBlobClient(LOCK_BLOB_NAME);
}

let _progressContainerReady = null;
async function progressContainer() {
  const container = blobService().getContainerClient(PROGRESS_CONTAINER);
  if (!_progressContainerReady) _progressContainerReady = container.createIfNotExists().catch(() => null);
  await _progressContainerReady;
  return container;
}

const progressStore = {
  async save(jobId, data) {
    const json = JSON.stringify(data);
    const blob = (await progressContainer()).getBlockBlobClient(`${jobId}.json`);
    await blob.upload(json, Buffer.byteLength(json), { blobHTTPHeaders: { blobContentType: "application/json" } });
  },
  async read(jobId) {
    try {
      const blob = (await progressContainer()).getBlockBlobClient(`${jobId}.json`);
      const buf = await blob.downloadToBuffer();
      return JSON.parse(buf.toString("utf8"));
    } catch (e) {
      if (e?.statusCode === 404) return null;
      throw e;
    }
  },
};

// ─── Dependências ─────────────────────────────────────────────────────────────

function identityDeps() {
  return {
    tenantId: process.env.AZURE_TENANT_ID,
    clientId: process.env.AZURE_CLIENT_ID,
    allowedUsers: String(process.env.PREMIUM_SYNC_USUARIOS_AUTORIZADOS || "").split(",").filter(Boolean),
  };
}

/** Sync incremental com o token DO USUÁRIO: buckets, tasks e rótulos. */
function runChanges({ getDelegatedToken, lockOwner, planId: planoDoBotao, lookbackMinutes, onEvent }) {
  const listProjectBuckets = async ({ projectId }) =>
    premiumDataverse.listProjectBuckets({ projectId, token: await getDelegatedToken(), baseUrl: ORG_URL });
  // Plano escolhido na propriedade do web part: o bucket padrão é o
  // "Backlog" desse plano (as demais etapas vêm de withStageBuckets).
  const planId = planoDoBotao || DEFAULT_PLAN_ID;
  const outroPlano = planId !== DEFAULT_PLAN_ID;
  return runPremiumChanges({
    request: { body: { planId, lookbackMinutes }, query: {} },
    deps: {
      planId,
      bucketId: outroPlano ? undefined : DEFAULT_BUCKET_ID,
      bucketName: "Backlog",
      syncPage: premiumSync.withStageBuckets((args) =>
        premiumSync.syncPage({
          ...args,
          gitlab,
          mapping: premiumMapping,
          premium: premiumDataverse,
          orgUrl: ORG_URL,
          openPss: ({ planId }) => premiumPss.openPlanPss({ planId, orgUrl: ORG_URL }),
          prdBaseUrl: PRD_URL,
          onEvent,
        }), listProjectBuckets),
      getDelegatedToken,
      getPrdToken: () => tableStorage.getAccessToken(),
      listProjectBuckets,
      acquireLock: (args) => acquireLock({ blobClient: lockBlobClient(), ...args }),
      releaseLock: () => releaseLock({ blobClient: lockBlobClient() }),
      lockOwner,
    },
  });
}

// ─── Rotas ────────────────────────────────────────────────────────────────────

const filaSync = output.storageQueue({ queueName: QUEUE_NAME, connection: "AzureWebJobsStorage" });

app.http("syncGitLabPlannerPremiumUsuario", {
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  route: "gitlab-planner-premium-sync-usuario",
  extraOutputs: [filaSync],
  handler: async (request, context) => {
    const authorization = request.headers.get("authorization");
    if (request.method === "GET") {
      const res = await checkUserSync({ authorization, como: request.query?.get?.("como"), deps: identityDeps() });
      return { status: res.status, jsonBody: res.body };
    }

    const body = await request.json().catch(() => ({}));
    const res = await runUserSync({
      authorization,
      body,
      deps: {
        ...identityDeps(),
        exchangeOnBehalfOf: ({ assertion }) => exchangeOnBehalfOf({
          assertion,
          tenantId: process.env.AZURE_TENANT_ID,
          clientId: process.env.AZURE_CLIENT_ID,
          clientSecret: process.env.AZURE_CLIENT_SECRET,
          orgUrl: ORG_URL,
        }),
        startJob: async ({ dataverseToken, user, planId, lookbackMinutes }) => {
          const jobId = crypto.randomUUID();
          // Progresso "na fila" antes da mensagem: o popup já encontra a execução.
          const naFila = createProgress({ jobId, user, planId: planId || DEFAULT_PLAN_ID }).snapshot();
          await progressStore.save(jobId, { ...naFila, etapa: "Na fila" }).catch(() => {});
          context.extraOutputs.set(filaSync, { jobId, user, planId, lookbackMinutes, dataverseToken });
          return jobId;
        },
      },
    });
    const b = res.body || {};
    context.log(`[syncGitLabPlannerPremiumUsuario] user=${b.user} status=${res.status} job=${b.jobId || "-"} ${b.error || ""}`);
    return { status: res.status, jsonBody: res.body };
  },
});

app.http("syncGitLabPlannerPremiumUsuarioProgresso", {
  methods: ["GET"],
  authLevel: "anonymous",
  route: "gitlab-planner-premium-sync-usuario/progresso/{jobId}",
  handler: async (request) => {
    const res = await getUserSyncProgress({
      authorization: request.headers.get("authorization"),
      jobId: request.params.jobId,
      deps: { ...identityDeps(), readProgress: (id) => progressStore.read(id) },
    });
    return { status: res.status, jsonBody: res.body };
  },
});

app.storageQueue("syncGitLabPlannerPremiumUsuarioFila", {
  queueName: QUEUE_NAME,
  connection: "AzureWebJobsStorage",
  handler: async (message, context) => {
    const msg = typeof message === "string" ? JSON.parse(message) : message;
    context.log(`[syncGitLabPlannerPremiumUsuarioFila] job=${msg.jobId} user=${msg.user} plano=${msg.planId || "padrão"}`);
    const body = await runQueuedSync({
      message: msg,
      deps: {
        createProgress: ({ jobId, user, planId }) =>
          createProgress({ jobId, user, planId: planId || DEFAULT_PLAN_ID, store: progressStore }),
        runChanges,
      },
    });
    context.log(
      `[syncGitLabPlannerPremiumUsuarioFila] job=${msg.jobId} ok=${body.ok} criados=${body.created} ` +
      `atualizados=${body.updated} erros=${(body.errors || []).length} ${body.error || body.reason || ""}`
    );
  },
});

// O webhook do GitLab (syncGitLabPlannerPremiumWebhook.js) roda o mesmo sync,
// com a mesma trava, só que com a conta de serviço.
module.exports = { runChanges, progressStore };
