"use strict";

// Colunas personalizadas do plano Premium (TIME, KANBAN, Estágio da HU,
// Rótulos2, Rótulo3) preenchidas a partir dos rótulos do GitLab.
//
// Essas colunas não existem no Dataverse: vivem só no serviço de agendamento
// do Project (PSS). Cada task guarda { idDaColuna: idDaOpção }. Este módulo é
// puro — decide QUAL opção cada coluna deve ter; quem grava é premiumPss.js.
//
// Regra geral: sem rótulo correspondente a coluna não é tocada (nunca limpa).
// Quando a issue tem mais de um rótulo da mesma coluna, vale a opção de maior
// ordem no plano (o estágio mais avançado).

const COLUMN_NAMES = {
  time: "time",
  kanban: "kanban",
  estagio: "estagio da hu",
  rotulos2: "rotulos2",
  rotulo3: "rotulo3",
};

// Rótulo do GitLab (normalizado) → opção da coluna (normalizada).
const KANBAN_BY_LABEL = {
  "backlog do produto": "backlog do produto",
  "backlog do produto - cefet": "backlog do produto",
  "sprint": "sprint",
  "desenvolvimento": "desenvolvimento",
  "em desenvolvimento": "desenvolvimento",
  "desenvolvimento - cefet": "desenvolvimento",
  "desenvolvida": "desenvolvimento",
  "testes": "teste",
  "em teste": "teste",
  "adequacao - mantis": "adequacao - mantis",
  "em homologacao": "em homologacao",
  "em homologogacao - cefet": "em homologacao",
  "feito": "feito",
  "dependecia de hu": "dependenica de hu",
};

const ESTAGIO_BY_LABEL = {
  "hu em elaboracao": "hu em elaboracao",
  "hu elaborada": "hu elaborada",
  "hu homologada": "hu homologada",
  "entrega em homologacao": "entrega em homologacao",
  "entrega homologada": "entrega homologada",
};

const ROTULOS2_RANGE = [26, 50];
const ROTULO3_RANGE = [51, 75];

function norm(text) {
  return String(text || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function labelName(label) {
  return typeof label === "string" ? label : label?.title || label?.name || "";
}

/**
 * A partir de GET /tasks/fields do PSS: para cada coluna conhecida, o id da
 * coluna e as opções (valor normalizado → { id, order }).
 */
function buildColumnPlan(fields) {
  const plan = {};
  for (const field of fields || []) {
    if (!field?.custom) continue;
    const key = Object.keys(COLUMN_NAMES).find((k) => COLUMN_NAMES[k] === norm(field.name));
    if (!key) continue;
    const options = new Map((field.values || []).map((o) => [norm(o.value), { id: o.id, order: Number(o.order) || 0 }]));
    plan[key] = { fieldId: field.id, options };
  }
  return plan;
}

/** Opção de maior ordem entre as candidatas que existem na coluna. */
function bestOption(column, wanted) {
  let best = null;
  for (const name of wanted) {
    const option = column.options.get(name);
    if (option && (!best || option.order > best.order)) best = option;
  }
  return best;
}

/**
 * Valores que as colunas devem ter para a issue: { idDaColuna: idDaOpção }.
 * Só inclui as colunas para as quais a issue tem rótulo correspondente.
 */
function desiredColumnValues(labels, plan) {
  const names = (labels || []).map((l) => norm(labelName(l)));
  const result = {};
  const put = (key, option) => {
    if (plan?.[key] && option) result[plan[key].fieldId] = option.id;
  };

  if (plan?.time) {
    const times = names.map((n) => /^time (chilli|pepper)$/.exec(n)).filter(Boolean).map((m) => `time ${m[1]}`);
    put("time", bestOption(plan.time, times));
  }

  if (plan?.kanban) {
    put("kanban", bestOption(plan.kanban, names.map((n) => KANBAN_BY_LABEL[n]).filter(Boolean)));
  }

  if (plan?.estagio) {
    put("estagio", bestOption(plan.estagio, names.map((n) => ESTAGIO_BY_LABEL[n]).filter(Boolean)));
  }

  const sprints = names.map((n) => /^sprint\s*-?\s*(\d+)$/.exec(n)).filter(Boolean).map((m) => Number(m[1]));
  if (sprints.length > 0) {
    const n = Math.max(...sprints);
    const key = n >= ROTULOS2_RANGE[0] && n <= ROTULOS2_RANGE[1] ? "rotulos2"
      : n >= ROTULO3_RANGE[0] && n <= ROTULO3_RANGE[1] ? "rotulo3"
        : null;
    if (key && plan?.[key]) put(key, plan[key].options.get(`sprint ${n}`));
  }

  return result;
}

/** Algum rótulo da issue alimenta uma das colunas? (evita abrir o PSS à toa) */
function hasColumnLabel(labels) {
  return (labels || []).some((l) => {
    const n = norm(labelName(l));
    if (/^time (chilli|pepper)$/.test(n) || KANBAN_BY_LABEL[n] || ESTAGIO_BY_LABEL[n]) return true;
    const m = /^sprint\s*-?\s*(\d+)$/.exec(n);
    return Boolean(m && Number(m[1]) >= ROTULOS2_RANGE[0] && Number(m[1]) <= ROTULO3_RANGE[1]);
  });
}

/** Só o que difere do valor atual da task (GUIDs sem diferenciar maiúsculas). */
function diffColumnValues(desired, current) {
  const diff = {};
  for (const [fieldId, optionId] of Object.entries(desired || {})) {
    const now = current?.[fieldId];
    if (!now || String(now).toLowerCase() !== String(optionId).toLowerCase()) diff[fieldId] = optionId;
  }
  return diff;
}

module.exports = {
  buildColumnPlan,
  desiredColumnValues,
  diffColumnValues,
  hasColumnLabel,
  KANBAN_BY_LABEL,
  ESTAGIO_BY_LABEL,
};
