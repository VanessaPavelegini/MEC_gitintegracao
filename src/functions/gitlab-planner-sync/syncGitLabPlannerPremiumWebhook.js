"use strict";

// Azure Function: syncGitLabPlannerPremiumWebhook
//
// Webhook do GitLab (projeto doc-sis/documentacao-novosistec2, evento de
// issues) → sync incremental do Planner Premium de PRODUÇÃO, com a conta de
// serviço (portaldedemandas). Regras em premiumWebhook.js.
//
// Endpoint (authLevel function: o GitLab chama com ?code=<chave> na URL):
//   POST /api/gitlab-planner-premium-webhook → 202 na fila | 200 ignorado
//
// Fila PREMIUM_SYNC_WEBHOOK_QUEUE: o worker roda o mesmo sync do botão
// (runChanges, mesma trava) e guarda o início do último sync bem-sucedido no
// blob "webhook-ultimo.json" do container de progresso — é o que junta as
// rajadas de avisos.
//
// Variáveis de ambiente:
//   PREMIUM_WEBHOOK_PLAN_ID  → plano de destino (padrão: NOVO SISTEC 2, e32a9777)
//   GITLAB_PROJECT_ID        → path do projeto aceito
//   O token da conta de serviço vem de dataverseServiceAccountAuth (blob
//   service-tokens) — ele vence com a regra de 22 h do Acesso Condicional.

const { app, output } = require("@azure/functions");

const { handleGitLabWebhook, runWebhookSync } = require("./premiumWebhook");
const { runChanges, progressStore } = require("./syncGitLabPlannerPremiumUsuario");
const { getDataverseDelegatedToken } = require("../../shared/dataverseServiceAccountAuth");

const ORG_URL = process.env.DATAVERSE_URL_PREMIUM || "https://orgcf194dda.crm.dynamics.com";
const PLAN_ID = (process.env.PREMIUM_WEBHOOK_PLAN_ID || "e32a9777-075c-481f-8b2a-e5786504a24f").toLowerCase();
const PROJECT_PATH = process.env.GITLAB_PROJECT_ID || "doc-sis/documentacao-novosistec2";
const QUEUE_NAME = process.env.PREMIUM_SYNC_WEBHOOK_QUEUE || "premium-sync-webhook";
const LAST_SYNC_ID = "webhook-ultimo";

// Token da conta de serviço: dura ~1 h; o worker pode esperar a trava por
// vários minutos, então o cache é curto.
let _token = { value: null, expiresAt: 0 };
async function getServiceToken() {
  if (_token.value && Date.now() < _token.expiresAt) return _token.value;
  const value = await getDataverseDelegatedToken({ orgUrl: ORG_URL });
  _token = { value, expiresAt: Date.now() + 45 * 60 * 1000 };
  return value;
}

const filaWebhook = output.storageQueue({ queueName: QUEUE_NAME, connection: "AzureWebJobsStorage" });

app.http("syncGitLabPlannerPremiumWebhook", {
  methods: ["POST"],
  authLevel: "function",
  route: "gitlab-planner-premium-webhook",
  extraOutputs: [filaWebhook],
  handler: async (request, context) => {
    const body = await request.json().catch(() => ({}));
    const res = await handleGitLabWebhook({
      headers: request.headers,
      body,
      deps: {
        projectPath: PROJECT_PATH,
        planId: PLAN_ID,
        enqueue: async (msg) => context.extraOutputs.set(filaWebhook, msg),
      },
    });
    const b = res.body || {};
    context.log(`[syncGitLabPlannerPremiumWebhook] status=${res.status} iid=${b.iid || "-"} ${b.reason || ""}`);
    return { status: res.status, jsonBody: res.body };
  },
});

app.storageQueue("syncGitLabPlannerPremiumWebhookFila", {
  queueName: QUEUE_NAME,
  connection: "AzureWebJobsStorage",
  handler: async (message, context) => {
    const msg = typeof message === "string" ? JSON.parse(message) : message;
    const body = await runWebhookSync({
      message: msg,
      deps: {
        runChanges,
        getServiceToken,
        readLast: () => progressStore.read(LAST_SYNC_ID),
        saveLast: (s) => progressStore.save(LAST_SYNC_ID, s),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      },
    });
    context.log(
      `[syncGitLabPlannerPremiumWebhookFila] iid=${msg.iid} ok=${body.ok} criados=${body.created ?? "-"} ` +
      `atualizados=${body.updated ?? "-"} erros=${(body.errors || []).length} ${body.error || body.reason || ""}`
    );
  },
});
