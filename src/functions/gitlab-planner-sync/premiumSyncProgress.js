"use strict";

// Progresso de uma sincronização disparada pelo botão do Kanban.
//
// O worker da fila (syncGitLabPlannerPremiumUsuario) recebe os eventos do
// syncPage — o resultado de cada issue e a etapa em andamento — e este módulo
// os acumula num JSON que o popup do Kanban consulta. A gravação no Blob é
// limitada a uma a cada `saveIntervalMs` (uma página pode ter centenas de
// eventos); o início e o fim sempre gravam.
//
// Formato salvo:
//   { jobId, user, planId, status: na_fila|rodando|concluida|falhou,
//     iniciadoEm, atualizadoEm, terminadoEm, fase, pagina, etapa,
//     analisadas, contadores: { nova, atualizada, rotulos, igual, pulada, erro },
//     itens: { nova: [...], atualizada: [...], rotulos: [...], erro: [...] },
//     erroGeral }
//
// Iguais e puladas só contam (são a maioria e não interessam a quem acompanha).

const LISTADAS = ["nova", "atualizada", "rotulos", "erro"];
const ACOES = ["nova", "atualizada", "rotulos", "igual", "pulada", "erro"];

function createProgress({ jobId, user, planId, store, now = Date.now, saveIntervalMs = 2000 }) {
  const iso = () => new Date(now()).toISOString();
  const state = {
    jobId,
    user,
    planId,
    status: "na_fila",
    iniciadoEm: iso(),
    atualizadoEm: iso(),
    terminadoEm: null,
    fase: null,
    pagina: null,
    etapa: null,
    analisadas: 0,
    contadores: Object.fromEntries(ACOES.map((a) => [a, 0])),
    itens: Object.fromEntries(LISTADAS.map((a) => [a, []])),
    erroGeral: null,
  };
  let lastSave = null;

  async function persist(force) {
    if (!store) return;
    if (!force && lastSave !== null && now() - lastSave < saveIntervalMs) return;
    lastSave = now();
    state.atualizadoEm = iso();
    try {
      await store.save(jobId, state);
    } catch { /* progresso é informativo: não derruba a sincronização */ }
  }

  return {
    snapshot: () => JSON.parse(JSON.stringify(state)),

    async start() {
      state.status = "rodando";
      state.etapa = "Lendo as issues do GitLab";
      await persist(true);
    },

    async event(ev) {
      if (!ev) return;
      if (state.status === "na_fila") state.status = "rodando";
      if (ev.tipo === "pagina") {
        state.fase = ev.fase ?? state.fase;
        state.pagina = ev.pagina ?? state.pagina;
      } else if (ev.tipo === "etapa") {
        state.etapa = ev.texto;
      } else if (ev.tipo === "item" && ACOES.includes(ev.acao)) {
        state.contadores[ev.acao] += 1;
        state.analisadas += 1;
        if (LISTADAS.includes(ev.acao)) {
          const item = { iid: ev.iid, titulo: ev.titulo, url: ev.url };
          if (ev.acao === "erro") item.mensagem = ev.mensagem;
          state.itens[ev.acao].push(item);
        }
      }
      await persist(false);
    },

    async finish(body) {
      state.status = body?.ok === false ? "falhou" : "concluida";
      state.erroGeral = body?.ok === false ? (body.error || body.reason || "falha na sincronização") : null;
      state.etapa = null;
      state.terminadoEm = iso();
      await persist(true);
    },
  };
}

module.exports = { createProgress };
