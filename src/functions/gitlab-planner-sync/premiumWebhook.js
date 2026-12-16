"use strict";

// Webhook do GitLab → sync do Planner Premium de produção.
//
// O GitLab espera ~10 s pela resposta e desliga o webhook sozinho depois de
// falhas seguidas; um sync leva minutos. Por isso a rota HTTP só confere o
// aviso (evento de issue do nosso projeto) e põe na fila — responde 202 na
// hora. O worker da fila roda o sync incremental com a conta de serviço
// (portaldedemandas), a mesma janela de 3 dias do botão.
//
// Duas proteções no worker:
//   - Rajada de avisos (várias edições seguidas): um aviso recebido ANTES do
//     início de um sync que terminou bem já está coberto por ele — não roda
//     de novo. Dez edições em sequência viram no máximo dois syncs.
//   - Trava ocupada (o botão está rodando): o sync em andamento pode ter lido
//     o GitLab antes da mudança, então o aviso não é descartado — espera e
//     tenta de novo.

const WEBHOOK_LOOKBACK_MINUTES = 3 * 24 * 60;
const ISSUE_EVENTS = new Set(["issue hook", "confidential issue hook"]);

const ignored = (reason) => ({ status: 200, body: { ok: true, ignored: true, reason } });

/**
 * Rota HTTP: confere o aviso e põe na fila.
 * @param {object} args
 * @param {{ get(name): string|null }} args.headers
 * @param {object} args.body  payload do GitLab
 * @param {object} args.deps  { projectPath, planId, enqueue(msg), now() }
 */
async function handleGitLabWebhook({ headers, body, deps }) {
  const event = String(headers?.get?.("x-gitlab-event") || "").trim().toLowerCase();
  if (!ISSUE_EVENTS.has(event)) return ignored(`evento ${event || "desconhecido"}`);

  const project = String(body?.project?.path_with_namespace || "").toLowerCase();
  if (project !== String(deps.projectPath || "").toLowerCase()) return ignored("projeto fora do sync");

  const iid = Number(body?.object_attributes?.iid);
  if (!Number.isInteger(iid) || iid <= 0) return ignored("aviso sem issue");

  const now = deps.now ? deps.now() : Date.now();
  await deps.enqueue({ planId: deps.planId, iid, receivedAt: now });
  return { status: 202, body: { ok: true, queued: true, iid } };
}

const covered = (last, receivedAt) => Boolean(last && last.ok && last.startedAt >= receivedAt);

/**
 * Worker da fila: roda o sync com a conta de serviço.
 * @param {object} args
 * @param {object} args.message { planId, iid, receivedAt }
 * @param {object} args.deps    { runChanges, getServiceToken, readLast, saveLast,
 *                                sleep, now, busyRetries?, busyDelayMs? }
 */
async function runWebhookSync({ message, deps }) {
  const now = deps.now || Date.now;
  const attempts = deps.busyRetries ?? 20;
  const delayMs = deps.busyDelayMs ?? 30000;

  try {
    if (covered(await deps.readLast(), message.receivedAt)) {
      return { ok: true, skipped: true, reason: "já coberto por um sync posterior ao aviso" };
    }

    for (let i = 1; i <= attempts; i++) {
      const startedAt = now();
      const result = await deps.runChanges({
        getDelegatedToken: deps.getServiceToken,
        lockOwner: "webhook-gitlab",
        planId: message.planId,
        lookbackMinutes: WEBHOOK_LOOKBACK_MINUTES,
      });
      const body = result?.body || { ok: false, error: "sem resultado" };

      if (result?.status !== 409) {
        if (body.ok) await deps.saveLast({ startedAt, ok: true, iid: message.iid });
        return body;
      }

      if (i === attempts) break;
      await deps.sleep(delayMs);
      if (covered(await deps.readLast(), message.receivedAt)) {
        return { ok: true, skipped: true, reason: "já coberto por um sync posterior ao aviso" };
      }
    }
    return { ok: false, skipped: true, reason: "trava ocupada o tempo todo — o próximo aviso ou o botão cobre" };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

module.exports = { handleGitLabWebhook, runWebhookSync, WEBHOOK_LOOKBACK_MINUTES };
