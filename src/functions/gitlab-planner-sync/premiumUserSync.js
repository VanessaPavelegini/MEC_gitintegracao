"use strict";

// O botão do Kanban sincroniza SEMPRE as issues alteradas nos últimos 3 dias
// (decisão do usuário em 14/12/2026). A janela não vem do pedido: o timer e a
// rota de mudanças continuam com o padrão deles (24 h).
const BUTTON_LOOKBACK_MINUTES = 3 * 24 * 60;

// Sync GitLab → Planner Premium disparado pelo botão do Kanban (SPFx), com a
// identidade de QUEM CLICOU.
//
// Fluxo:
//   1. O SPFx (AadHttpClient) manda o token do usuário logado no SharePoint,
//      emitido para o app-pnld (aud = api://<app-pnld>, escopo access_as_user).
//   2. A Function confere tenant, audiência e validade do token e se o
//      usuário está na lista de autorizados.
//   3. Troca o token por um do Dataverse EM NOME DO USUÁRIO (on-behalf-of).
//      O Entra valida a assinatura do token nessa troca: um token forjado ou
//      vencido é recusado aqui — por isso a Function não precisa de
//      biblioteca de JWT.
//   4. Roda o sync incremental (premiumChangesHandler) com esse token: a
//      escrita no Planner sai com a licença e o nome do usuário, sem depender
//      do refresh token da conta de serviço (que vence a cada ~22 h).
//
// A lista de autorizados vem de PREMIUM_SYNC_USUARIOS_AUTORIZADOS (e-mails
// separados por vírgula). O botão só aparece para quem checkUserSync aprova,
// e o POST confere de novo — a regra vale no servidor, não só na tela.

/** Decodifica o payload de um JWT sem validar a assinatura (o Entra valida no OBO). */
function decodeClaims(token) {
  try {
    const payload = String(token).split(".")[1];
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function bearerFrom(authorization) {
  const match = /^Bearer\s+(.+)$/i.exec(String(authorization || "").trim());
  return match ? match[1].trim() : null;
}

/**
 * Confere o token do usuário (forma, tenant, audiência, validade).
 * @returns {{ ok: true, token, user } | { ok: false, status, error }}
 */
function identify(authorization, { tenantId, clientId }) {
  const token = bearerFrom(authorization);
  if (!token) return { ok: false, status: 401, error: "Token do usuário ausente (Authorization: Bearer ...)." };

  const claims = decodeClaims(token);
  if (!claims) return { ok: false, status: 401, error: "Token do usuário inválido." };

  const audiencias = [clientId, `api://${clientId}`];
  if (!audiencias.includes(claims.aud)) return { ok: false, status: 401, error: "Token emitido para outro aplicativo." };
  if (claims.tid !== tenantId) return { ok: false, status: 401, error: "Token de outro tenant." };
  if (!claims.exp || claims.exp * 1000 <= Date.now()) return { ok: false, status: 401, error: "Token vencido." };

  const user = String(claims.upn || claims.preferred_username || claims.unique_name || "").toLowerCase();
  if (!user) return { ok: false, status: 401, error: "Token sem identificação do usuário." };
  return { ok: true, token, user };
}

function isAllowed(user, allowedUsers) {
  return (allowedUsers || []).some((u) => String(u).trim().toLowerCase() === user);
}

/**
 * GET: o botão deve aparecer para quem está logado? (não troca token, não roda nada)
 *
 * `como` (opcional): e-mail da pessoa simulada no modo "Ver como" do Portal. A
 * resposta traz também allowedComo — se o botão apareceria para ELA. Só muda o
 * que a tela mostra: o POST continua exigindo que o próprio chamador esteja na
 * lista (e o "Ver como" bloqueia gravações no navegador).
 */
async function checkUserSync({ authorization, como, deps }) {
  const who = identify(authorization, deps);
  if (!who.ok) return { status: who.status, body: { allowed: false, error: who.error } };
  const body = { allowed: isAllowed(who.user, deps.allowedUsers), user: who.user };
  const simulado = String(como || "").trim().toLowerCase();
  if (simulado) {
    body.allowedComo = isAllowed(simulado, deps.allowedUsers);
    body.como = simulado;
  }
  return { status: 200, body };
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST: roda o sync incremental em nome do usuário.
 * body.planId (opcional): plano de destino escolhido na propriedade do web
 * part; sem ele, o sync usa o plano padrão da Function.
 */
async function runUserSync({ authorization, body, deps }) {
  const who = identify(authorization, deps);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };

  const rawPlan = body?.planId ? String(body.planId).trim() : "";
  if (rawPlan && !GUID.test(rawPlan)) {
    return { status: 400, body: { ok: false, user: who.user, error: `Plano inválido: "${rawPlan}" não é um GUID.` } };
  }
  const planId = rawPlan ? rawPlan.toLowerCase() : undefined;

  if (!isAllowed(who.user, deps.allowedUsers)) {
    return { status: 403, body: { ok: false, user: who.user, error: "Usuário sem permissão para sincronizar o Planner." } };
  }

  let dataverseToken;
  try {
    dataverseToken = await deps.exchangeOnBehalfOf({ assertion: who.token });
  } catch (e) {
    return { status: 401, body: { ok: false, user: who.user, error: `Não foi possível agir em nome do usuário: ${e?.message || e}` } };
  }

  // A sincronização roda na fila (pode levar minutos); o Kanban acompanha
  // pelo progresso (getUserSyncProgress) com o jobId devolvido aqui.
  const jobId = await deps.startJob({
    dataverseToken,
    user: who.user,
    planId,
    lookbackMinutes: BUTTON_LOOKBACK_MINUTES,
  });
  return { status: 202, body: { ok: true, jobId, user: who.user } };
}

/**
 * Worker da fila: roda o sync incremental com o token do usuário que veio na
 * mensagem e grava o progresso a cada evento.
 */
async function runQueuedSync({ message, deps }) {
  const progress = deps.createProgress({ jobId: message.jobId, user: message.user, planId: message.planId });
  await progress.start();
  let body;
  try {
    const result = await deps.runChanges({
      getDelegatedToken: async () => message.dataverseToken,
      lockOwner: `usuario:${message.user}`,
      planId: message.planId,
      lookbackMinutes: message.lookbackMinutes,
      onEvent: (ev) => progress.event(ev),
    });
    body = result?.body || { ok: false, error: "sem resultado" };
  } catch (e) {
    body = { ok: false, error: e?.message || String(e) };
  }
  await progress.finish(body);
  return body;
}

const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;

/** GET do progresso: só quem iniciou a execução enxerga. */
async function getUserSyncProgress({ authorization, jobId, deps }) {
  const who = identify(authorization, deps);
  if (!who.ok) return { status: who.status, body: { ok: false, error: who.error } };
  if (!JOB_ID.test(String(jobId || ""))) return { status: 400, body: { ok: false, error: "Execução inválida." } };
  const data = await deps.readProgress(jobId);
  // Execução de outra pessoa responde como inexistente (não revela que existe).
  if (!data || String(data.user || "").toLowerCase() !== who.user) {
    return { status: 404, body: { ok: false, error: "Execução não encontrada." } };
  }
  return { status: 200, body: data };
}

/**
 * Troca o token do usuário por um do Dataverse em nome dele (OAuth 2.0 OBO).
 */
async function exchangeOnBehalfOf({ assertion, tenantId, clientId, clientSecret, orgUrl, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const response = await doFetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      client_id: clientId,
      client_secret: clientSecret,
      assertion,
      scope: `${orgUrl}/user_impersonation`,
      requested_token_use: "on_behalf_of",
    }).toString(),
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (response.status >= 400 || !data.access_token) {
    const message = data.error_description || data.error || text || `HTTP ${response.status}`;
    throw new Error(`Entra recusou a troca on-behalf-of (${response.status}): ${String(message).substring(0, 300)}`);
  }
  return data.access_token;
}

module.exports = {
  BUTTON_LOOKBACK_MINUTES, runUserSync, checkUserSync, runQueuedSync, getUserSyncProgress, exchangeOnBehalfOf, decodeClaims };
