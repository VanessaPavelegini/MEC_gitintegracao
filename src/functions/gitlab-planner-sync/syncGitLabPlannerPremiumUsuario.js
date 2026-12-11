"use strict";

// Azure Function: syncGitLabPlannerPremiumUsuario
//
// Botão "Sincronizar com o Planner" do Kanban (spfx_mec-main / kanbanGit).
// Roda o sync incremental GitLab → Planner Premium com a identidade de quem
// clicou (on-behalf-of) — ver premiumUserSync.js.
//
// Endpoints (authLevel anonymous: a autenticação é o token do usuário):
//   GET  /api/gitlab-planner-premium-sync-usuario  → { allowed, user } — o botão aparece?
//   POST /api/gitlab-planner-premium-sync-usuario  → resultado do sync
//        body opcional: { planId, lookbackMinutes } — planId vem da propriedade
//        "Plano de destino" do web part (padrão: PREMIUM_HOMOLOGACAO_PLAN_ID);
//        lookbackMinutes padrão 24 h
//
// Variáveis de ambiente:
//   AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET  → app-pnld
//   PREMIUM_SYNC_USUARIOS_AUTORIZADOS  → e-mails separados por vírgula
//   DATAVERSE_URL_PREMIUM / DATAVERSE_URL / PREMIUM_HOMOLOGACAO_*_ID
//
// CORS: o Function App precisa aceitar https://mecbrasil.sharepoint.com.

const { app } = require("@azure/functions");

const gitlabService = require("./gitlabService");
const premiumDataverse = require("./premiumDataverse");
const premiumMapping = require("./premiumMapping");
const premiumSync = require("./premiumSync");
const { runPremiumChanges } = require("./premiumChangesHandler");
const { acquireLock, releaseLock } = require("./premiumSyncLock");
const tableStorage = require("./tableStorage");
const { runUserSync, checkUserSync, exchangeOnBehalfOf } = require("./premiumUserSync");

const ORG_URL = process.env.DATAVERSE_URL_PREMIUM || "https://orgcf194dda.crm.dynamics.com";
const PRD_URL = process.env.DATAVERSE_URL;
const DEFAULT_PLAN_ID = process.env.PREMIUM_HOMOLOGACAO_PLAN_ID || "b7c07b90-9ddc-4af3-8190-d52ca9281ab1";
const DEFAULT_BUCKET_ID = process.env.PREMIUM_HOMOLOGACAO_BUCKET_ID || "42f96e1e-95df-f111-84dc-7c1e520d9550";

const gitlab = {
  listIssuesPage: (filters) => gitlabService.listIssuesPage(filters),
};

const LOCK_BLOB_NAME = process.env.PREMIUM_SYNC_LOCK_BLOB || "premium-sync-lock.json";

function lockBlobClient() {
  if (!globalThis.crypto) globalThis.crypto = require("node:crypto").webcrypto;
  const { BlobServiceClient } = require("@azure/storage-blob");
  const connStr = process.env.AZURE_STORAGE_CONNECTION_STRING || process.env.AzureWebJobsStorage;
  if (!connStr) {
    throw new Error("AZURE_STORAGE_CONNECTION_STRING não configurada — sem trava, dois syncs podem rodar juntos.");
  }
  const container = process.env.PREMIUM_SYNC_BLOB_CONTAINER || "service-tokens";
  return BlobServiceClient.fromConnectionString(connStr)
    .getContainerClient(container)
    .getBlockBlobClient(LOCK_BLOB_NAME);
}

function userSyncDeps(lookbackMinutes) {
  return {
    tenantId: process.env.AZURE_TENANT_ID,
    clientId: process.env.AZURE_CLIENT_ID,
    allowedUsers: String(process.env.PREMIUM_SYNC_USUARIOS_AUTORIZADOS || "").split(",").filter(Boolean),
    exchangeOnBehalfOf: ({ assertion }) => exchangeOnBehalfOf({
      assertion,
      tenantId: process.env.AZURE_TENANT_ID,
      clientId: process.env.AZURE_CLIENT_ID,
      clientSecret: process.env.AZURE_CLIENT_SECRET,
      orgUrl: ORG_URL,
    }),
    // Tudo com o token DO USUÁRIO: listar buckets, escrever tasks e rótulos.
    runChanges: ({ getDelegatedToken, lockOwner, planId: planoDoBotao }) => {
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
              prdBaseUrl: PRD_URL,
            }), listProjectBuckets),
          getDelegatedToken,
          getPrdToken: () => tableStorage.getAccessToken(),
          listProjectBuckets,
          acquireLock: (args) => acquireLock({ blobClient: lockBlobClient(), ...args }),
          releaseLock: () => releaseLock({ blobClient: lockBlobClient() }),
          lockOwner,
        },
      });
    },
  };
}

app.http("syncGitLabPlannerPremiumUsuario", {
  methods: ["GET", "POST"],
  authLevel: "anonymous",
  route: "gitlab-planner-premium-sync-usuario",
  handler: async (request, context) => {
    const authorization = request.headers.get("authorization");
    if (request.method === "GET") {
      const res = await checkUserSync({ authorization, como: request.query?.get?.("como"), deps: userSyncDeps() });
      return { status: res.status, jsonBody: res.body };
    }
    const body = await request.json().catch(() => ({}));
    const res = await runUserSync({ authorization, body, deps: userSyncDeps(body?.lookbackMinutes) });
    const b = res.body || {};
    context.log(
      `[syncGitLabPlannerPremiumUsuario] user=${b.user} status=${res.status} criados=${b.created} ` +
      `atualizados=${b.updated} erros=${(b.errors || []).length} ${b.error || ""}`
    );
    return { status: res.status, jsonBody: res.body };
  },
});
