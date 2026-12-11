"use strict";

// Cliente da API do serviço de agendamento do Project (PSS) — a única que lê e
// grava as colunas personalizadas do plano Premium (TIME, KANBAN, Estágio da
// HU, Rótulos2, Rótulo3). Essas colunas não existem no Dataverse.
//
// API não documentada, a mesma que a interface do Planner usa:
//   POST /xrm/GetOrgInfo   { xrmUrl }
//   POST /xrm/openproject  { xrmUrl, xrmProjectId }   (abre a sessão do plano)
//   GET  /projects(msxrm_<host>_<plano>)/tasks/fields
//   GET  /projects(...)/tasks/?$select=name,includeLocalCustomFields
//   PATCH /projects(...)/tasks(<GUID>)  { "<idDaColuna>": "<idDaOpção>" } → 204
// O id da task no PSS é o msdyn_projecttaskid do Dataverse (em maiúsculas).
// Token: audiência https://project.microsoft.com (getProjectServiceToken).

const BASE_URL = "https://project.microsoft.com/pss/api/v1.0";

function createPssClient({ token, planId, orgUrl, fetchImpl, pageSize = 500 }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const xrmUrl = `${String(orgUrl).replace(/\/+$/, "")}/`;
  const host = new URL(xrmUrl).host;
  const projectUrl = `${BASE_URL}/projects(msxrm_${host}_${planId})`;
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-project-client-type": "ModernProjectFamily",
    "x-project-client-flavor": "App",
  };

  async function call(label, url, { method = "GET", body } = {}) {
    const res = await doFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (res.status >= 400) {
      const message = data?.error?.message || data?.message || (typeof data === "string" ? data : JSON.stringify(data));
      throw new Error(`PSS ${label} falhou (${res.status}): ${String(message || "").substring(0, 300)}`);
    }
    return data;
  }

  return {
    async open() {
      await call("GetOrgInfo", `${BASE_URL}/xrm/GetOrgInfo`, { method: "POST", body: { xrmUrl } });
      await call("openproject", `${BASE_URL}/xrm/openproject`, { method: "POST", body: { xrmUrl, xrmProjectId: planId } });
    },

    async listFields() {
      const data = await call("tasks/fields", `${projectUrl}/tasks/fields`);
      const list = Array.isArray(data) ? data : data?.value || [];
      return list.filter((f) => f?.custom);
    },

    /** Map(taskId minúsculo → { idDaColuna: idDaOpção }) só com valores preenchidos. */
    async listTaskValues(fieldIds) {
      const result = new Map();
      for (let skip = 0; ; skip += pageSize) {
        const url = `${projectUrl}/tasks/?$select=name,includeLocalCustomFields&$top=${pageSize}&$skip=${skip}`;
        const data = await call("tasks", url);
        const page = Array.isArray(data) ? data : data?.value || [];
        let novas = 0;
        for (const task of page) {
          const id = String(task?.id || "").toLowerCase();
          if (!id || result.has(id)) continue;
          novas++;
          const values = {};
          for (const fieldId of fieldIds) {
            if (task[fieldId] != null) values[fieldId] = task[fieldId];
          }
          result.set(id, values);
        }
        // Página curta ou sem task nova (o PSS pode ignorar $skip): acabou.
        if (page.length < pageSize || novas === 0) break;
      }
      return result;
    },

    async patchTask(taskId, values) {
      const id = String(taskId).toUpperCase();
      await call(`PATCH task ${id}`, `${projectUrl}/tasks(${id})`, { method: "PATCH", body: values });
    },
  };
}

// ─── Fábrica usada pelas Functions ────────────────────────────────────────────
//
// Quem clica no botão não importa: as colunas são sempre gravadas pela conta
// de serviço (portaldedemandas), com o token do Project guardado no Blob
// (getProjectServiceToken). O access token vale ~1 h; reaproveitá-lo entre as
// páginas evita rotacionar o refresh token a cada página.

const TOKEN_TTL_MS = 45 * 60 * 1000;
let cachedToken = null;
// Referência estável: o cache compara o getter para não misturar tokens.
const defaultGetToken = () => require("../../shared/dataverseServiceAccountAuth").getProjectServiceToken();

async function openPlanPss({ planId, orgUrl, getToken, fetchImpl, now = Date.now } = {}) {
  const fetchToken = getToken || defaultGetToken;
  if (!cachedToken || cachedToken.expiresAt <= now() || cachedToken.getter !== fetchToken) {
    cachedToken = { value: await fetchToken(), expiresAt: now() + TOKEN_TTL_MS, getter: fetchToken };
  }
  const client = createPssClient({ token: cachedToken.value, planId, orgUrl, fetchImpl });
  await client.open();
  return client;
}

module.exports = { createPssClient, openPlanPss, BASE_URL };
