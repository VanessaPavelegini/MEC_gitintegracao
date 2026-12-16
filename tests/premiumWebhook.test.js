"use strict";

// Webhook do GitLab → sync do Planner Premium de produção.
//
// O GitLab espera ~10 s pela resposta e desliga o webhook depois de falhas
// seguidas; o sync leva minutos. Por isso a rota só confere o aviso e põe na
// fila (202). O worker roda o sync com a conta de serviço, junta rajadas de
// avisos e espera a vez quando outro sync (o botão) está com a trava.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  handleGitLabWebhook, runWebhookSync, WEBHOOK_LOOKBACK_MINUTES,
} = require("../src/functions/gitlab-planner-sync/premiumWebhook");

const PROJETO = "doc-sis/documentacao-novosistec2";
const PLANO = "e32a9777-075c-481f-8b2a-e5786504a24f";

const headers = (h) => ({ get: (k) => h[k.toLowerCase()] ?? null });
const issueHook = (over = {}) => ({
  object_kind: "issue",
  project: { path_with_namespace: PROJETO },
  object_attributes: { iid: 873, action: "update" },
  ...over,
});

function webhookDeps(over = {}) {
  const fila = [];
  return {
    fila,
    projectPath: PROJETO,
    planId: PLANO,
    enqueue: async (msg) => fila.push(msg),
    now: () => 1000,
    ...over,
  };
}

test("aviso de issue do projeto vai para a fila com o plano de produção e responde 202", async () => {
  const d = webhookDeps();
  const res = await handleGitLabWebhook({ headers: headers({ "x-gitlab-event": "Issue Hook" }), body: issueHook(), deps: d });
  assert.equal(res.status, 202);
  assert.equal(res.body.ok, true);
  assert.deepEqual(d.fila, [{ planId: PLANO, iid: 873, receivedAt: 1000 }]);
});

test("issue confidencial também entra na fila", async () => {
  const d = webhookDeps();
  const res = await handleGitLabWebhook({ headers: headers({ "x-gitlab-event": "Confidential Issue Hook" }), body: issueHook(), deps: d });
  assert.equal(res.status, 202);
  assert.equal(d.fila.length, 1);
});

test("evento que não é de issue é ignorado com 200, sem fila", async () => {
  const d = webhookDeps();
  const res = await handleGitLabWebhook({ headers: headers({ "x-gitlab-event": "Push Hook" }), body: { object_kind: "push" }, deps: d });
  assert.equal(res.status, 200);
  assert.equal(res.body.ignored, true);
  assert.equal(d.fila.length, 0);
});

test("aviso de outro projeto é ignorado", async () => {
  const d = webhookDeps();
  const res = await handleGitLabWebhook({
    headers: headers({ "x-gitlab-event": "Issue Hook" }),
    body: issueHook({ project: { path_with_namespace: "outro/projeto" } }),
    deps: d,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ignored, true);
  assert.equal(d.fila.length, 0);
});

test("o nome do projeto é comparado sem diferenciar maiúsculas", async () => {
  const d = webhookDeps();
  const res = await handleGitLabWebhook({
    headers: headers({ "x-gitlab-event": "Issue Hook" }),
    body: issueHook({ project: { path_with_namespace: "Doc-Sis/Documentacao-NovoSistec2" } }),
    deps: d,
  });
  assert.equal(res.status, 202);
});

test("aviso sem número da issue é ignorado", async () => {
  const d = webhookDeps();
  const res = await handleGitLabWebhook({
    headers: headers({ "x-gitlab-event": "Issue Hook" }),
    body: issueHook({ object_attributes: {} }),
    deps: d,
  });
  assert.equal(res.status, 200);
  assert.equal(d.fila.length, 0);
});

// ─── Worker ───────────────────────────────────────────────────────────────────

function workerDeps(over = {}) {
  const calls = [];
  const salvos = [];
  let t = 5000;
  return {
    calls,
    salvos,
    getServiceToken: async () => "token-servico",
    runChanges: async (a) => {
      calls.push({ ...a, token: await a.getDelegatedToken() });
      return { status: 200, body: { ok: true, created: 0, updated: 1 } };
    },
    readLast: async () => null,
    saveLast: async (s) => salvos.push(s),
    sleep: async () => {},
    now: () => (t += 10),
    busyRetries: 3,
    ...over,
  };
}

test("o worker sincroniza o plano da mensagem com a conta de serviço e a janela de 3 dias", async () => {
  const d = workerDeps();
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1000 }, deps: d });
  assert.equal(body.ok, true);
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].token, "token-servico");
  assert.equal(d.calls[0].planId, PLANO);
  assert.equal(d.calls[0].lookbackMinutes, WEBHOOK_LOOKBACK_MINUTES);
  assert.equal(WEBHOOK_LOOKBACK_MINUTES, 3 * 24 * 60);
  assert.equal(d.calls[0].lockOwner, "webhook-gitlab");
  assert.equal(d.salvos.length, 1);
  assert.equal(d.salvos[0].ok, true);
  assert.ok(d.salvos[0].startedAt > 1000);
});

test("aviso já coberto por um sync que começou depois dele não roda de novo", async () => {
  const d = workerDeps({ readLast: async () => ({ ok: true, startedAt: 2000 }) });
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1500 }, deps: d });
  assert.equal(body.skipped, true);
  assert.equal(d.calls.length, 0);
});

test("aviso que chegou depois do último sync roda", async () => {
  const d = workerDeps({ readLast: async () => ({ ok: true, startedAt: 2000 }) });
  await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 2500 }, deps: d });
  assert.equal(d.calls.length, 1);
});

test("sync anterior que falhou não cobre o aviso", async () => {
  const d = workerDeps({ readLast: async () => ({ ok: false, startedAt: 9000 }) });
  await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1500 }, deps: d });
  assert.equal(d.calls.length, 1);
});

test("com a trava ocupada (botão rodando), espera e tenta de novo", async () => {
  let n = 0;
  const esperas = [];
  const d = workerDeps({
    sleep: async (ms) => esperas.push(ms),
    busyDelayMs: 30000,
    runChanges: async () => (++n < 3
      ? { status: 409, body: { ok: false, skipped: true, reason: "outro sync em andamento" } }
      : { status: 200, body: { ok: true, updated: 2 } }),
  });
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1000 }, deps: d });
  assert.equal(n, 3);
  assert.deepEqual(esperas, [30000, 30000]);
  assert.equal(body.ok, true);
  assert.equal(d.salvos.length, 1);
});

test("trava ocupada o tempo todo: desiste sem marcar sync feito", async () => {
  let n = 0;
  const d = workerDeps({
    busyRetries: 3,
    runChanges: async () => { n++; return { status: 409, body: { ok: false, skipped: true, reason: "outro sync em andamento" } }; },
  });
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1000 }, deps: d });
  assert.equal(n, 3);
  assert.equal(body.ok, false);
  assert.equal(body.skipped, true);
  assert.equal(d.salvos.length, 0);
});

test("enquanto espera a trava, se outro aviso já foi coberto, para de tentar", async () => {
  let ultimo = null;
  let n = 0;
  const d = workerDeps({
    readLast: async () => ultimo,
    sleep: async () => { ultimo = { ok: true, startedAt: 3000 }; },
    runChanges: async () => { n++; return { status: 409, body: { ok: false, skipped: true } }; },
  });
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1000 }, deps: d });
  assert.equal(n, 1);
  assert.equal(body.skipped, true);
  assert.equal(body.ok, true);
});

test("sync que termina com erro não é marcado como feito", async () => {
  const d = workerDeps({ runChanges: async () => ({ status: 500, body: { ok: false, error: "AADSTS70043" } }) });
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1000 }, deps: d });
  assert.equal(body.ok, false);
  assert.equal(body.error, "AADSTS70043");
  assert.equal(d.salvos.length, 0);
});

test("erro lançado vira resultado com ok:false (a fila não repete a mensagem)", async () => {
  const d = workerDeps({ getServiceToken: async () => { throw new Error("token vencido"); },
    runChanges: async (a) => { await a.getDelegatedToken(); return { status: 200, body: { ok: true } }; } });
  const body = await runWebhookSync({ message: { planId: PLANO, iid: 873, receivedAt: 1000 }, deps: d });
  assert.equal(body.ok, false);
  assert.match(body.error, /token vencido/);
  assert.equal(d.salvos.length, 0);
});
