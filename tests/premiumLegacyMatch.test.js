"use strict";

// Testes do casamento issue ↔ task antiga do plano (premiumLegacyMatch.js)

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const {
  huCode,
  isSyncSubject,
  titleSimilarity,
  buildLegacyIndex,
  findLegacyTask,
  buildCompetitorIndex,
} = require(path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumLegacyMatch"));

const task = (id, subject, extra = {}) => ({
  msdyn_projecttaskid: id, msdyn_subject: subject, msdyn_summary: false, createdon: "2025-01-01T00:00:00Z", ...extra,
});

test("huCode normaliza zeros e sufixo", () => {
  assert.equal(huCode("HU0541 - [Curso] Editar"), "HU0541");
  assert.equal(huCode("HU00134 [USUÁRIO] Reativar"), "HU0134");
  assert.equal(huCode("HU009.1 [SQUAD] Cadastrar"), "HU0009.1");
  assert.equal(huCode("HU0003.1 - Permissão"), "HU0003.1");
  assert.equal(huCode("Melhoria HU 0286 - Listar"), "HU0286");
  assert.equal(huCode("Manter Calendário"), null);
});

test("isSyncSubject reconhece o prefixo [#iid]", () => {
  assert.equal(isSyncSubject("[#723] HU0541 - Editar"), true);
  assert.equal(isSyncSubject("HU0541 - Editar"), false);
});

test("titleSimilarity ignora código, colchetes e acentos", () => {
  const a = "HU0070 - [Instituição] Editar Credenciamento da Unidade de Ensino";
  assert.ok(titleSimilarity(a, "HU0070 - [Instituicao] Editar Credenciamento da Unidade de Ensino") > 0.95);
  assert.ok(titleSimilarity(a, "HU0070 - [Instituição] Editar Unidade de Ensino") < titleSimilarity(a, a));
});

test("findLegacyTask casa pelo código da HU quando há uma só task", () => {
  const index = buildLegacyIndex([task("t1", "HU0541 - [Curso] [MELHORIA] Editar Curso do Catálogo")]);
  const found = findLegacyTask({ iid: 723, title: "HU0541 - [Curso] [MELHORIA] Editar Curso do Catálogo - CNCT/Experimental" }, index);
  assert.equal(found?.msdyn_projecttaskid, "t1");
});

test("findLegacyTask ignora tasks do sync e tarefas-resumo", () => {
  const index = buildLegacyIndex([
    task("sync", "[#723] HU0541 - Editar"),
    task("resumo", "HU0541 - Editar", { msdyn_summary: true }),
  ]);
  assert.equal(findLegacyTask({ iid: 723, title: "HU0541 - Editar" }, index), null);
});

test("findLegacyTask não casa issue de Apontamentos", () => {
  const index = buildLegacyIndex([task("t1", "HU0311 - Excluir Unidade Vinculada")]);
  assert.equal(findLegacyTask({ iid: 867, title: "Apontamentos - HU0311 - Excluir Unidade Vinculada" }, index), null);
});

test("findLegacyTask não casa issue sem código de HU", () => {
  const index = buildLegacyIndex([task("t1", "Manter Calendário")]);
  assert.equal(findLegacyTask({ iid: 1, title: "Manter Calendário" }, index), null);
});

test("findLegacyTask recusa título muito diferente com o mesmo código", () => {
  const index = buildLegacyIndex([task("t1", "HU0070 - [Instituição] Editar Credenciamento da Unidade de Ensino")]);
  assert.equal(findLegacyTask({ iid: 140, title: "HU0070 - [Instituição] Editar Unidade de Ensino" }, index, { minSimilarity: 0.9 }), null);
});

test("findLegacyTask escolhe, entre duas tasks, a de título mais parecido e depois a mais antiga", () => {
  const index = buildLegacyIndex([
    task("nova", "HU0199 - Visualizar Item histórico de Pré-Cadastro", { createdon: "2025-06-01T00:00:00Z" }),
    task("velha", "HU0199 - Visualizar Item histórico de Pré-Cadastro", { createdon: "2025-01-01T00:00:00Z" }),
  ]);
  assert.equal(findLegacyTask({ iid: 1, title: "HU0199 - Visualizar Item histórico de Pré-Cadastro" }, index)?.msdyn_projecttaskid, "velha");
});

test("findLegacyTask pula task já vinculada a outra issue", () => {
  const index = buildLegacyIndex([task("t1", "HU0481 - [Curso] Cadastrar Ato Autorizativo - Etapa 1")]);
  const taken = new Set(["t1"]);
  assert.equal(findLegacyTask({ iid: 714, title: "HU0481 - [Curso] Cadastrar Ato Autorizativo - Etapa 1" }, index, { taken }), null);
});

test("findLegacyTask deixa a task para a issue de título mais parecido", () => {
  const index = buildLegacyIndex([task("t1", "HU0070 - [Instituição] Editar Credenciamento da Unidade de Ensino")]);
  const competitors = buildCompetitorIndex([
    { iid: 140, title: "HU0070 - [Instituição] Editar Unidade de Ensino" },
    { iid: 376, title: "HU0070 - [Instituição] Editar Credenciamento da Unidade de Ensino" },
  ]);
  assert.equal(findLegacyTask({ iid: 140, title: "HU0070 - [Instituição] Editar Unidade de Ensino" }, index, { competitors }), null);
  assert.equal(findLegacyTask({ iid: 376, title: "HU0070 - [Instituição] Editar Credenciamento da Unidade de Ensino" }, index, { competitors })?.msdyn_projecttaskid, "t1");
});

test("buildCompetitorIndex ignora issues de Apontamentos", () => {
  const index = buildLegacyIndex([task("t1", "HU0311 - Excluir Unidade Vinculada")]);
  const competitors = buildCompetitorIndex([
    { iid: 250, title: "HU0311 - Excluir" },
    { iid: 867, title: "Apontamentos - HU0311 - Excluir Unidade Vinculada" },
  ]);
  assert.equal(findLegacyTask({ iid: 250, title: "HU0311 - Excluir" }, index, { competitors, minSimilarity: 0.3 })?.msdyn_projecttaskid, "t1");
});
