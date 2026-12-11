"use strict";

// Casamento issue do GitLab ↔ task antiga do plano Premium.
//
// O plano de produção tem centenas de tasks cadastradas à mão antes do sync
// (título "HU0541 - [Curso] ...", sem o prefixo "[#iid]"). Elas alimentam um
// Power BI, então o sync não pode duplicá-las nem reescrevê-las: ele as
// reconhece pelo código da HU (desempatando pelo título) e passa a tratá-las
// no modo conservador — só leva a task a 100% quando a issue fecha.

const DEFAULT_MIN_SIMILARITY = 0.5;

/** "HU0541", "HU00134" → "HU0134", "HU009.1" → "HU0009.1"; null se não houver. */
function huCode(text) {
  const m = /HU\s*0*(\d{1,4})(\.\d+)?/i.exec(String(text || ""));
  if (!m) return null;
  return `HU${m[1].padStart(4, "0")}${m[2] || ""}`;
}

/** Task criada pelo sync: o título começa com "[#iid]". */
function isSyncSubject(subject) {
  return /^\[#\d+\]/.test(String(subject || ""));
}

function isApontamento(title) {
  return /^\s*apontamentos?\b/i.test(String(title || ""));
}

function tokens(text) {
  const plain = String(text || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/hu\s*\d+(\.\d+)?/g, " ")
    .replace(/[^a-z0-9]+/g, " ");
  return new Set(plain.split(" ").filter((w) => w.length > 2));
}

/** Coeficiente de Dice entre as palavras dos dois títulos (0 a 1). */
function titleSimilarity(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (A.size === 0 && B.size === 0) return 1;
  let common = 0;
  for (const w of A) if (B.has(w)) common += 1;
  return (2 * common) / (A.size + B.size);
}

/**
 * Índice código da HU → tasks antigas (exclui as do sync e as tarefas-resumo).
 * @param {Array<{msdyn_projecttaskid, msdyn_subject, msdyn_summary, createdon}>} planTasks
 */
function buildLegacyIndex(planTasks) {
  const index = new Map();
  for (const t of planTasks || []) {
    if (!t?.msdyn_subject || isSyncSubject(t.msdyn_subject) || t.msdyn_summary) continue;
    const code = huCode(t.msdyn_subject);
    if (!code) continue;
    if (!index.has(code)) index.set(code, []);
    index.get(code).push(t);
  }
  return index;
}

/**
 * Índice código da HU → issues do GitLab (todas, não só as da página), para
 * que a task fique com a issue de título mais parecido mesmo quando duas
 * issues têm o mesmo código. Apontamentos não disputam task.
 * @param {Array<{iid, title}>} issues
 */
function buildCompetitorIndex(issues) {
  const index = new Map();
  for (const issue of issues || []) {
    if (isApontamento(issue?.title)) continue;
    const code = huCode(issue?.title);
    if (!code) continue;
    if (!index.has(code)) index.set(code, []);
    index.get(code).push(issue);
  }
  return index;
}

/** Outra issue do mesmo código combina melhor com a task? */
function lostToCompetitor(issue, task, score, competitors, code) {
  for (const other of competitors?.get(code) || []) {
    if (Number(other.iid) === Number(issue.iid)) continue;
    if (titleSimilarity(other.title, task.msdyn_subject) > score) return true;
  }
  return false;
}

/**
 * Task antiga que corresponde à issue, ou null.
 * @param {object} issue  { iid, title }
 * @param {Map}    index  buildLegacyIndex(...)
 * @param {object} opts   { minSimilarity, taken: Set<taskId já vinculada a outra issue>,
 *                          competitors: buildCompetitorIndex(...) }
 */
function findLegacyTask(issue, index, { minSimilarity = DEFAULT_MIN_SIMILARITY, taken, competitors } = {}) {
  if (!index || isApontamento(issue?.title)) return null;
  const code = huCode(issue?.title);
  if (!code) return null;
  const candidates = (index.get(code) || []).filter((t) =>
    !taken?.has(t.msdyn_projecttaskid)
    && !lostToCompetitor(issue, t, titleSimilarity(issue.title, t.msdyn_subject), competitors, code));
  let best = null;
  let bestScore = -1;
  for (const t of candidates) {
    const score = titleSimilarity(issue.title, t.msdyn_subject);
    const older = best && String(t.createdon || "") < String(best.createdon || "");
    if (score > bestScore || (score === bestScore && older)) {
      best = t;
      bestScore = score;
    }
  }
  return best && bestScore >= minSimilarity ? best : null;
}

module.exports = {
  DEFAULT_MIN_SIMILARITY,
  huCode,
  isSyncSubject,
  isApontamento,
  titleSimilarity,
  buildLegacyIndex,
  buildCompetitorIndex,
  findLegacyTask,
};
