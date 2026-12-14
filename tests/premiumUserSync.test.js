"use strict";

// Sync disparado pelo botão do Kanban, com a identidade de quem clicou.
//
// O SPFx manda o token do usuário (aud = api://<app-pnld>); a Function troca
// esse token por um do Dataverse em nome dele (on-behalf-of) e roda o sync
// incremental. Só quem está na lista de autorizados passa.

const test = require("node:test");
const assert = require("node:assert/strict");

const { runUserSync, checkUserSync, exchangeOnBehalfOf } = require("../src/functions/gitlab-planner-sync/premiumUserSync");

const TENANT = "b8c25932-5e76-4b2b-9c53-d41745e9c92d";
const CLIENT = "18fb3c07-66df-40a0-86d6-5d2d84dea60f";

function jwt(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "RS256", typ: "JWT" })}.${enc(claims)}.assinatura`;
}

const agora = () => Math.floor(Date.now() / 1000);
const tokenDe = (upn, over = {}) => jwt({
  aud: `api://${CLIENT}`, tid: TENANT, upn, scp: "access_as_user", exp: agora() + 3600, ...over,
});

function deps(over = {}) {
  const calls = [];
  return {
    calls,
    tenantId: TENANT,
    clientId: CLIENT,
    allowedUsers: ["antoniopimenta@mec.gov.br"],
    exchangeOnBehalfOf: async ({ assertion }) => {
      calls.push({ op: "obo", assertion });
      return "dataverse-token-do-usuario";
    },
    // POST: a sincronização vai para a fila; devolve o número da execução.
    startJob: async (job) => {
      calls.push({ op: "start", ...job });
      return "job-123";
    },
    ...over,
  };
}

test("usuário autorizado: troca o token em nome dele e põe a sincronização na fila", async () => {
  const d = deps();
  const res = await runUserSync({ authorization: `Bearer ${tokenDe("AntonioPimenta@mec.gov.br")}`, deps: d });

  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { ok: true, jobId: "job-123", user: "antoniopimenta@mec.gov.br" });
  const start = d.calls.find((c) => c.op === "start");
  assert.equal(start.dataverseToken, "dataverse-token-do-usuario");
  assert.equal(start.user, "antoniopimenta@mec.gov.br");
});

test("sem token devolve 401 e não roda nada", async () => {
  const d = deps();
  const res = await runUserSync({ authorization: undefined, deps: d });
  assert.equal(res.status, 401);
  assert.equal(d.calls.length, 0);
});

test("token de outro app ou de outro tenant devolve 401", async () => {
  for (const over of [{ aud: "api://outro-app" }, { tid: "outro-tenant" }, { exp: agora() - 10 }]) {
    const d = deps();
    const res = await runUserSync({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br", over)}`, deps: d });
    assert.equal(res.status, 401, JSON.stringify(over));
    assert.equal(d.calls.length, 0);
  }
});

test("usuário fora da lista de autorizados devolve 403 e não roda o sync", async () => {
  const d = deps();
  const res = await runUserSync({ authorization: `Bearer ${tokenDe("outra.pessoa@mec.gov.br")}`, deps: d });
  assert.equal(res.status, 403);
  assert.equal(d.calls.filter((c) => c.op === "start").length, 0);
});

test("a troca on-behalf-of recusada pelo Entra devolve 401 (token forjado ou vencido)", async () => {
  const d = deps({ exchangeOnBehalfOf: async () => { throw new Error("AADSTS50013: assinatura inválida"); } });
  const res = await runUserSync({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, deps: d });
  assert.equal(res.status, 401);
  assert.match(res.body.error, /AADSTS50013/);
});

test("checkUserSync diz se o botão aparece para quem está logado", async () => {
  const d = deps();
  const sim = await checkUserSync({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, deps: d });
  const nao = await checkUserSync({ authorization: `Bearer ${tokenDe("outra.pessoa@mec.gov.br")}`, deps: d });
  assert.deepEqual(sim.body, { allowed: true, user: "antoniopimenta@mec.gov.br" });
  assert.equal(nao.body.allowed, false);
  assert.equal(d.calls.length, 0, "conferir permissão não troca token nem roda sync");
});

test("exchangeOnBehalfOf pede ao Entra o token do Dataverse em nome do usuário", async () => {
  let req;
  const fetchImpl = async (url, init) => {
    req = { url, body: new URLSearchParams(init.body) };
    return { status: 200, text: async () => JSON.stringify({ access_token: "dv" }) };
  };
  const token = await exchangeOnBehalfOf({
    assertion: "user-token", tenantId: TENANT, clientId: CLIENT, clientSecret: "s",
    orgUrl: "https://orgcf194dda.crm.dynamics.com", fetchImpl,
  });
  assert.equal(token, "dv");
  assert.equal(req.url, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
  assert.equal(req.body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  assert.equal(req.body.get("requested_token_use"), "on_behalf_of");
  assert.equal(req.body.get("assertion"), "user-token");
  assert.equal(req.body.get("scope"), "https://orgcf194dda.crm.dynamics.com/user_impersonation");
});

test("exchangeOnBehalfOf propaga o erro do Entra", async () => {
  const fetchImpl = async () => ({ status: 400, text: async () => JSON.stringify({ error_description: "AADSTS65001: sem consentimento" }) });
  await assert.rejects(
    exchangeOnBehalfOf({ assertion: "x", tenantId: TENANT, clientId: CLIENT, clientSecret: "s", orgUrl: "https://o", fetchImpl }),
    /AADSTS65001/,
  );
});

// ─── Janela do botão: sempre os últimos 3 dias ───────────────────────────────

test("o botão sincroniza sempre as issues alteradas nos últimos 3 dias", async () => {
  const d = deps();
  let recebido;
  d.startJob = async (args) => { recebido = args; return "job-1"; };
  await runUserSync({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, deps: d });
  assert.equal(recebido.lookbackMinutes, 3 * 24 * 60);
});

test("a janela do botão não muda com o que vier no corpo do pedido", async () => {
  const d = deps();
  let recebido;
  d.startJob = async (args) => { recebido = args; return "job-1"; };
  await runUserSync({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, body: { lookbackMinutes: 60 }, deps: d });
  assert.equal(recebido.lookbackMinutes, 3 * 24 * 60);
});

// ─── Plano de destino vindo do botão (propriedade do web part) ───────────────

test("runUserSync repassa ao sync o plano enviado pelo botão", async () => {
  const d = deps();
  let recebido;
  d.startJob = async (args) => { recebido = args; return "job-1"; };
  const plano = "E32A9777-075C-481F-8B2A-E5786504A24F";
  const res = await runUserSync({
    authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`,
    body: { planId: plano },
    deps: d,
  });
  assert.equal(res.status, 202);
  assert.equal(recebido.planId, plano.toLowerCase());
});

test("runUserSync sem plano no corpo usa o padrão da Function (planId undefined)", async () => {
  const d = deps();
  let recebido;
  d.startJob = async (args) => { recebido = args; return "job-1"; };
  await runUserSync({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, deps: d });
  assert.equal(recebido.planId, undefined);
});

test("runUserSync recusa plano que não é um GUID (400) sem trocar token", async () => {
  const d = deps();
  const res = await runUserSync({
    authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`,
    body: { planId: "não-é-guid" },
    deps: d,
  });
  assert.equal(res.status, 400);
  assert.equal(d.calls.length, 0);
});

// ─── "Ver como" do Portal: o botão aparece como apareceria para a pessoa simulada ──

test("checkUserSync com 'como' responde pela pessoa simulada, sem mudar quem chamou", async () => {
  const d = deps();
  const res = await checkUserSync({
    authorization: `Bearer ${tokenDe("antoniobjunior@mec.gov.br")}`,
    como: "AntonioPimenta@mec.gov.br",
    deps: d,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { allowed: false, user: "antoniobjunior@mec.gov.br", allowedComo: true, como: "antoniopimenta@mec.gov.br" });
});

test("checkUserSync com 'como' ainda exige token válido", async () => {
  const res = await checkUserSync({ authorization: undefined, como: "antoniopimenta@mec.gov.br", deps: deps() });
  assert.equal(res.status, 401);
  assert.equal(res.body.allowedComo, undefined);
});

// ─── Fila: o worker roda o sync e grava o progresso ───────────────────────────

const { runQueuedSync, getUserSyncProgress } = require("../src/functions/gitlab-planner-sync/premiumUserSync");

function fakeProgress() {
  const log = [];
  return {
    log,
    start: async () => log.push("start"),
    event: async (e) => log.push(e),
    finish: async (body) => log.push({ fim: body }),
  };
}

test("runQueuedSync roda o sync com o token da mensagem e repassa os eventos ao progresso", async () => {
  const progress = fakeProgress();
  let args;
  await runQueuedSync({
    message: { jobId: "job-1", user: "antoniopimenta@mec.gov.br", planId: "p1", lookbackMinutes: 60, dataverseToken: "dv" },
    deps: {
      createProgress: () => progress,
      runChanges: async (a) => {
        args = { ...a, token: await a.getDelegatedToken() };
        a.onEvent({ tipo: "item", iid: 7, acao: "nova" });
        return { status: 200, body: { ok: true, created: 1 } };
      },
    },
  });
  assert.equal(args.token, "dv");
  assert.equal(args.planId, "p1");
  assert.equal(args.lookbackMinutes, 60);
  assert.equal(args.lockOwner, "usuario:antoniopimenta@mec.gov.br");
  assert.equal(progress.log[0], "start");
  assert.deepEqual(progress.log[1], { tipo: "item", iid: 7, acao: "nova" });
  assert.deepEqual(progress.log.at(-1), { fim: { ok: true, created: 1 } });
});

test("runQueuedSync registra a falha no progresso quando o sync lança erro", async () => {
  const progress = fakeProgress();
  await runQueuedSync({
    message: { jobId: "j", user: "u", dataverseToken: "dv" },
    deps: { createProgress: () => progress, runChanges: async () => { throw new Error("Dataverse fora"); } },
  });
  assert.deepEqual(progress.log.at(-1), { fim: { ok: false, error: "Dataverse fora" } });
});

test("getUserSyncProgress devolve o progresso só para quem iniciou a execução", async () => {
  const salvo = { jobId: "job-1", user: "antoniopimenta@mec.gov.br", status: "rodando" };
  const d = { ...deps(), readProgress: async (id) => (id === "job-1" ? salvo : null) };

  const dono = await getUserSyncProgress({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, jobId: "job-1", deps: d });
  assert.equal(dono.status, 200);
  assert.equal(dono.body.status, "rodando");

  const outro = await getUserSyncProgress({ authorization: `Bearer ${tokenDe("outra@mec.gov.br")}`, jobId: "job-1", deps: d });
  assert.equal(outro.status, 404);

  const inexistente = await getUserSyncProgress({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, jobId: "nada", deps: d });
  assert.equal(inexistente.status, 404);

  const semToken = await getUserSyncProgress({ authorization: undefined, jobId: "job-1", deps: d });
  assert.equal(semToken.status, 401);
});

test("getUserSyncProgress recusa jobId com caracteres de caminho", async () => {
  const d = { ...deps(), readProgress: async () => { throw new Error("não devia ler"); } };
  const res = await getUserSyncProgress({ authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`, jobId: "../x", deps: d });
  assert.equal(res.status, 400);
});
