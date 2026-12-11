"use strict";

// Testes das colunas personalizadas do plano (premiumCustomColumns.js)

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { buildColumnPlan, desiredColumnValues, diffColumnValues } = require(
  path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumCustomColumns")
);

const opt = (id, value, order) => ({ id, value, order });
const FIELDS = [
  { id: "work", type: "double" },
  { id: "F-TIME", custom: true, name: "TIME", values: [opt("t-c", "TIME CHILLI", 1), opt("t-p", "TIME PEPPER", 2)] },
  { id: "F-KANBAN", custom: true, name: "KANBAN", values: [
    opt("k-bp", "Backlog do Produto", 1), opt("k-bs", "Backlog da Sprint", 1.5), opt("k-s", "Sprint", 2),
    opt("k-d", "Desenvolvimento", 3), opt("k-t", "Teste", 4), opt("k-a", "Adequação - Mantis", 5),
    opt("k-h", "Em homologação", 6), opt("k-f", "Feito", 7), opt("k-dep", "Dependênica de HU", 8),
  ] },
  { id: "F-EST", custom: true, name: "Estágio da HU", values: [
    opt("e-ni", "HU não iniciada", 1), opt("e-el", "HU em elaboração", 2), opt("e-ed", "HU Elaborada", 3),
    opt("e-hh", "HU homologada", 4), opt("e-eh", "Entrega em homologação", 5), opt("e-eo", "Entrega homologada", 6),
  ] },
  { id: "F-R2", custom: true, name: "Rótulos2", values: [opt("s26", "SPRINT 26", 1), opt("s39", "SPRINT 39", 14), opt("s50", "SPRINT 50", 25)] },
  { id: "F-R3", custom: true, name: "Rótulo3", values: [opt("s51", "SPRINT 51", 1), opt("s64", "SPRINT 64", 14)] },
];
const PLAN = buildColumnPlan(FIELDS);

test("TIME vem do rótulo Time CHILLI / Time PEPPER", () => {
  assert.deepEqual(desiredColumnValues(["Time PEPPER", "Cursos"], PLAN), { "F-TIME": "t-p" });
  assert.deepEqual(desiredColumnValues(["Time CHILLI"], PLAN), { "F-TIME": "t-c" });
});

test("sprint 26–50 vai para Rótulos2 e 51–75 para Rótulo3", () => {
  assert.deepEqual(desiredColumnValues(["SPRINT 39"], PLAN), { "F-R2": "s39" });
  assert.deepEqual(desiredColumnValues(["SPRINT 64"], PLAN), { "F-R3": "s64" });
});

test("sprint até 25 não mexe nas colunas personalizadas (fica nos rótulos nativos)", () => {
  assert.deepEqual(desiredColumnValues(["SPRINT 11"], PLAN), {});
});

test("com várias sprints vale a maior", () => {
  assert.deepEqual(desiredColumnValues(["SPRINT 39", "SPRINT 64"], PLAN), { "F-R3": "s64" });
});

test("KANBAN segue o estágio mais avançado entre os rótulos", () => {
  assert.deepEqual(desiredColumnValues(["BACKLOG DO PRODUTO - CEFET"], PLAN), { "F-KANBAN": "k-bp" });
  assert.deepEqual(desiredColumnValues(["EM HOMOLOGOGAÇÃO - CEFET"], PLAN), { "F-KANBAN": "k-h" });
  assert.deepEqual(desiredColumnValues(["EM HOMOLOGAÇÃO", "FEITO"], PLAN), { "F-KANBAN": "k-f" });
  assert.deepEqual(desiredColumnValues(["DEPENDÊCIA DE HU"], PLAN), { "F-KANBAN": "k-dep" });
  assert.deepEqual(desiredColumnValues(["Em teste"], PLAN), { "F-KANBAN": "k-t" });
  assert.deepEqual(desiredColumnValues(["ADEQUAÇÃO - Mantis"], PLAN), { "F-KANBAN": "k-a" });
  assert.deepEqual(desiredColumnValues(["Desenvolvida"], PLAN), { "F-KANBAN": "k-d" });
});

test("Estágio da HU segue o estágio mais avançado entre os rótulos", () => {
  assert.deepEqual(desiredColumnValues(["HU homologada", "Entrega homologada"], PLAN), { "F-EST": "e-eo" });
  assert.deepEqual(desiredColumnValues(["HU em elaboração"], PLAN), { "F-EST": "e-el" });
});

test("sem rótulo correspondente nada é proposto", () => {
  assert.deepEqual(desiredColumnValues(["Cursos", "Apontamentos", "PP - 13"], PLAN), {});
});

test("opção que não existe no plano é ignorada", () => {
  assert.deepEqual(desiredColumnValues(["SPRINT 45"], PLAN), {});
});

test("plano sem as colunas não propõe nada", () => {
  assert.deepEqual(desiredColumnValues(["Time PEPPER", "SPRINT 39"], buildColumnPlan([])), {});
});

test("diffColumnValues devolve só o que mudou", () => {
  assert.deepEqual(
    diffColumnValues({ "F-TIME": "t-p", "F-R2": "s39" }, { "F-TIME": "t-p", "F-R2": null }),
    { "F-R2": "s39" }
  );
  assert.deepEqual(diffColumnValues({ "F-TIME": "t-p" }, { "F-TIME": "T-P" }), {}, "GUID sem diferenciar maiúsculas");
});

test("hasColumnLabel diz se algum rótulo alimenta uma coluna", () => {
  const { hasColumnLabel } = require(path.join(__dirname, "..", "src", "functions", "gitlab-planner-sync", "premiumCustomColumns"));
  assert.equal(hasColumnLabel(["Instituição", "PP - 12"]), false);
  assert.equal(hasColumnLabel(["Time CHILLI"]), true);
  assert.equal(hasColumnLabel([{ title: "SPRINT 30" }]), true);
  assert.equal(hasColumnLabel(["SPRINT 10"]), false, "sprint 1–25 é rótulo nativo, não coluna");
  assert.equal(hasColumnLabel(["EM HOMOLOGAÇÃO"]), true);
  assert.equal(hasColumnLabel(["HU homologada"]), true);
  assert.equal(hasColumnLabel([]), false);
});
