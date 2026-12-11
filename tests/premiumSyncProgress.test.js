"use strict";

// Progresso de uma sincronização disparada pelo botão do Kanban.
// O worker da fila alimenta os eventos; o popup do Kanban lê o JSON salvo.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createProgress } = require("../src/functions/gitlab-planner-sync/premiumSyncProgress");

function memStore() {
  const saves = [];
  return { saves, save: async (jobId, data) => { saves.push(JSON.parse(JSON.stringify(data))); } };
}

const novo = (store, now = () => 1000) => createProgress({
  jobId: "job-1", user: "antoniopimenta@mec.gov.br", planId: "plano", store, now, saveIntervalMs: 2000,
});

test("começa na fila, com contadores zerados", () => {
  const p = novo(memStore());
  const s = p.snapshot();
  assert.equal(s.status, "na_fila");
  assert.equal(s.jobId, "job-1");
  assert.deepEqual(s.contadores, { nova: 0, atualizada: 0, rotulos: 0, igual: 0, pulada: 0, erro: 0 });
});

test("cada issue entra no contador e na lista do seu resultado", () => {
  const p = novo(memStore());
  p.start();
  p.event({ tipo: "item", iid: 1, titulo: "A", url: "u1", acao: "nova" });
  p.event({ tipo: "item", iid: 2, titulo: "B", url: "u2", acao: "atualizada" });
  p.event({ tipo: "item", iid: 3, titulo: "C", url: "u3", acao: "erro", mensagem: "falhou" });
  p.event({ tipo: "item", iid: 4, titulo: "D", acao: "igual" });
  p.event({ tipo: "item", iid: 5, titulo: "E", acao: "pulada" });
  const s = p.snapshot();
  assert.equal(s.status, "rodando");
  assert.deepEqual(s.contadores, { nova: 1, atualizada: 1, rotulos: 0, igual: 1, pulada: 1, erro: 1 });
  assert.deepEqual(s.itens.nova, [{ iid: 1, titulo: "A", url: "u1" }]);
  assert.deepEqual(s.itens.erro, [{ iid: 3, titulo: "C", url: "u3", mensagem: "falhou" }]);
  assert.equal(s.itens.igual, undefined, "iguais e puladas só contam, não listam");
  assert.equal(s.analisadas, 5);
});

test("etapa e página atualizam o que está acontecendo agora", () => {
  const p = novo(memStore());
  p.event({ tipo: "pagina", fase: "closed", pagina: 3 });
  p.event({ tipo: "etapa", texto: "Gravando rótulos #12 (1/4)" });
  const s = p.snapshot();
  assert.equal(s.fase, "closed");
  assert.equal(s.pagina, 3);
  assert.equal(s.etapa, "Gravando rótulos #12 (1/4)");
});

test("grava no início e depois no máximo a cada intervalo; o fim sempre grava", async () => {
  const store = memStore();
  let t = 1000;
  const p = novo(store, () => t);
  await p.start();
  assert.equal(store.saves.length, 1);
  await p.event({ tipo: "item", iid: 1, acao: "nova" });
  assert.equal(store.saves.length, 1, "dentro do intervalo não grava");
  t += 2500;
  await p.event({ tipo: "item", iid: 2, acao: "nova" });
  assert.equal(store.saves.length, 2);
  await p.finish({ ok: true, created: 2 });
  assert.equal(store.saves.length, 3);
  assert.equal(store.saves[2].status, "concluida");
  assert.equal(store.saves[2].contadores.nova, 2);
});

test("finish com falha registra o erro geral", async () => {
  const store = memStore();
  const p = novo(store);
  await p.finish({ ok: false, error: "outro sync em andamento" });
  const s = store.saves.at(-1);
  assert.equal(s.status, "falhou");
  assert.equal(s.erroGeral, "outro sync em andamento");
  assert.ok(s.terminadoEm);
});

test("falha ao gravar o progresso não derruba a sincronização", async () => {
  const p = createProgress({ jobId: "j", user: "u", planId: "p", store: { save: async () => { throw new Error("blob fora"); } } });
  await p.start();
  await p.event({ tipo: "item", iid: 1, acao: "nova" });
  await p.finish({ ok: true });
  assert.equal(p.snapshot().status, "concluida");
});
