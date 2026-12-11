"use strict";

// Cliente da API do Project (PSS) — colunas personalizadas do plano Premium.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createPssClient } = require(path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumPss"));

const PLAN = "e32a9777-075c-481f-8b2a-e5786504a24f";
const ORG = "https://orgcf194dda.crm.dynamics.com";

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, options = {}) => {
    const call = { url, method: options.method || "GET", headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : undefined };
    calls.push(call);
    const res = handler(call) || { status: 200, body: {} };
    return {
      status: res.status,
      ok: res.status < 400,
      text: async () => (res.body === undefined ? "" : JSON.stringify(res.body)),
    };
  };
  impl.calls = calls;
  return impl;
}

const client = (fetchImpl, extra = {}) => createPssClient({ token: "tk", planId: PLAN, orgUrl: ORG, fetchImpl, ...extra });

test("open chama GetOrgInfo e openproject com a org e o plano, com os cabeçalhos do Project", async () => {
  const f = fakeFetch(() => ({ status: 200, body: {} }));
  await client(f).open();

  assert.equal(f.calls.length, 2);
  assert.match(f.calls[0].url, /\/pss\/api\/v1\.0\/xrm\/GetOrgInfo$/);
  assert.deepEqual(f.calls[0].body, { xrmUrl: `${ORG}/` });
  assert.match(f.calls[1].url, /\/xrm\/openproject$/);
  assert.deepEqual(f.calls[1].body, { xrmUrl: `${ORG}/`, xrmProjectId: PLAN });
  const h = f.calls[1].headers;
  assert.equal(h.Authorization, "Bearer tk");
  assert.equal(h["x-project-client-type"], "ModernProjectFamily");
  assert.equal(h["x-project-client-flavor"], "App");
});

test("open falha com mensagem clara quando o PSS recusa", async () => {
  const f = fakeFetch((c) => (/openproject/.test(c.url) ? { status: 403, body: { error: { message: "sem acesso" } } } : { status: 200, body: {} }));
  await assert.rejects(() => client(f).open(), /openproject.*403.*sem acesso/);
});

test("listFields devolve só as colunas personalizadas", async () => {
  const f = fakeFetch((c) => (/tasks\/fields/.test(c.url)
    ? { status: 200, body: [{ id: "A", name: "Nome", custom: false }, { id: "B", name: "TIME", custom: true, values: [] }] }
    : { status: 200, body: {} }));
  const fields = await client(f).listFields();
  assert.deepEqual(fields.map((x) => x.name), ["TIME"]);
  assert.match(f.calls[0].url, /projects\(msxrm_orgcf194dda\.crm\.dynamics\.com_e32a9777-075c-481f-8b2a-e5786504a24f\)\/tasks\/fields$/);
});

test("listTaskValues pagina e devolve, por task (id minúsculo), os valores das colunas pedidas", async () => {
  const page1 = [
    { id: "AAAA-1", name: "a", F1: "OPT-1", F2: null, outro: 1 },
    { id: "AAAA-2", name: "b", F1: null, F2: "OPT-9" },
  ];
  const page2 = [{ id: "AAAA-3", name: "c", F1: "OPT-2" }];
  const f = fakeFetch((c) => {
    const skip = Number(new URL(c.url).searchParams.get("$skip") || 0);
    return { status: 200, body: skip === 0 ? page1 : skip === 2 ? page2 : [] };
  });

  const values = await client(f, { pageSize: 2 }).listTaskValues(["F1", "F2"]);

  assert.deepEqual(values.get("aaaa-1"), { F1: "OPT-1" });
  assert.deepEqual(values.get("aaaa-2"), { F2: "OPT-9" });
  assert.deepEqual(values.get("aaaa-3"), { F1: "OPT-2" });
  assert.equal(values.size, 3);
  assert.match(f.calls[0].url, /includeLocalCustomFields/);
});

test("listTaskValues para quando a página não traz task nova ($skip ignorado)", async () => {
  const page = [{ id: "X1", F1: "O" }, { id: "X2", F1: "O" }];
  const f = fakeFetch(() => ({ status: 200, body: page }));
  const values = await client(f, { pageSize: 2 }).listTaskValues(["F1"]);
  assert.equal(values.size, 2);
  assert.ok(f.calls.length <= 3);
});

test("patchTask faz PATCH na task (id sem aspas, maiúsculo) só com as colunas informadas", async () => {
  const f = fakeFetch(() => ({ status: 204 }));
  await client(f).patchTask("2d798bbb-dcb5-420d-bfa4-d4333301bec3", { F1: "OPT-1" });

  assert.equal(f.calls[0].method, "PATCH");
  assert.match(f.calls[0].url, /\/tasks\(2D798BBB-DCB5-420D-BFA4-D4333301BEC3\)$/);
  assert.deepEqual(f.calls[0].body, { F1: "OPT-1" });
});

test("patchTask falha com o status e a mensagem do PSS", async () => {
  const f = fakeFetch(() => ({ status: 400, body: { error: { message: "valor inválido" } } }));
  await assert.rejects(() => client(f).patchTask("t1", { F1: "x" }), /400.*valor inválido/);
});

test("openPlanPss reaproveita o token entre páginas e abre o plano pedido", async () => {
  const { openPlanPss } = require(path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumPss"));
  let pedidos = 0;
  const getToken = async () => { pedidos++; return `tk-${pedidos}`; };
  const f = fakeFetch(() => ({ status: 200, body: {} }));

  await openPlanPss({ planId: PLAN, orgUrl: ORG, getToken, fetchImpl: f });
  await openPlanPss({ planId: PLAN, orgUrl: ORG, getToken, fetchImpl: f });

  assert.equal(pedidos, 1);
  assert.equal(f.calls.filter((c) => /openproject/.test(c.url)).length, 2);
  assert.equal(f.calls[1].headers.Authorization, "Bearer tk-1");
});

test("openPlanPss sem getToken também reaproveita o token (getter padrão estável)", async () => {
  const authPath = path.join(__dirname, "..", "src", "shared", "dataverseServiceAccountAuth");
  const auth = require(authPath);
  const original = auth.getProjectServiceToken;
  let pedidos = 0;
  auth.getProjectServiceToken = async () => { pedidos++; return "tk-padrao"; };
  try {
    const { openPlanPss } = require(path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumPss"));
    const f = fakeFetch(() => ({ status: 200, body: {} }));
    await openPlanPss({ planId: PLAN, orgUrl: ORG, fetchImpl: f });
    await openPlanPss({ planId: PLAN, orgUrl: ORG, fetchImpl: f });
    assert.equal(pedidos, 1);
  } finally {
    auth.getProjectServiceToken = original;
  }
});
