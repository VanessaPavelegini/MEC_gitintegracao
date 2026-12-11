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
    runChanges: async ({ getDelegatedToken, lockOwner }) => {
      calls.push({ op: "changes", token: await getDelegatedToken(), lockOwner });
      return { status: 200, body: { ok: true, created: 1, updated: 2, errors: [] } };
    },
    ...over,
  };
}

test("usuário autorizado: troca o token em nome dele e roda o sync com esse token", async () => {
  const d = deps();
  const res = await runUserSync({ authorization: `Bearer ${tokenDe("AntonioPimenta@mec.gov.br")}`, deps: d });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.updated, 2);
  assert.equal(res.body.user, "antoniopimenta@mec.gov.br");
  const changes = d.calls.find((c) => c.op === "changes");
  assert.equal(changes.token, "dataverse-token-do-usuario");
  assert.equal(changes.lockOwner, "usuario:antoniopimenta@mec.gov.br");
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
  assert.equal(d.calls.filter((c) => c.op === "changes").length, 0);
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

// ─── Plano de destino vindo do botão (propriedade do web part) ───────────────

test("runUserSync repassa ao sync o plano enviado pelo botão", async () => {
  const d = deps();
  let recebido;
  d.runChanges = async (args) => { recebido = args; return { status: 200, body: { ok: true } }; };
  const plano = "E32A9777-075C-481F-8B2A-E5786504A24F";
  const res = await runUserSync({
    authorization: `Bearer ${tokenDe("antoniopimenta@mec.gov.br")}`,
    body: { planId: plano },
    deps: d,
  });
  assert.equal(res.status, 200);
  assert.equal(recebido.planId, plano.toLowerCase());
});

test("runUserSync sem plano no corpo usa o padrão da Function (planId undefined)", async () => {
  const d = deps();
  let recebido;
  d.runChanges = async (args) => { recebido = args; return { status: 200, body: { ok: true } }; };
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
