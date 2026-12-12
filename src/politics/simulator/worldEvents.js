// src/politics/simulator/worldEvents.js
// Acontecimentos do mundo (Contrato RPG v1, fatia A2): os balões sobre os
// prédios. Puro: recebe o que o serviço já leu (prédios com alertas do estado
// efetivo, eventos gravados pelo tique, propostas na pauta, dilemas abertos,
// resumo do último tique e convites do mercado) e devolve a lista pronta para
// a UI. Só leitura: nada aqui muda regra, nota, XP, ledger ou popularidade.
// Sem dado = nenhum evento (o alerta "info" de "sem dado" nunca vira balão).

const Sectors = require("./sectors");

const BUILDING_SECTOR = Object.freeze(Object.fromEntries(Sectors.BUILDINGS.map((b) => [b.id, b.sector])));
const SEVERITIES = Object.freeze(["grave", "atencao", "melhora", "info"]);
const SEV_RANK = Object.freeze({ grave: 0, atencao: 1, melhora: 2, info: 3 });
/** Teto por prédio e no total (o front agrupa por `group_key`). */
const MAX_PER_BUILDING = 3;
const MAX_TOTAL = 40;
/** Eventos gravados aparecem no mês em que aconteceram e no seguinte. */
const EVENT_WINDOW = 1;
/** Variação de popularidade no último tique que vira balão na imprensa (pontos 0–100). */
const POP_SWING = 1;

/** Texto curto dos alertas de setor (sufixo do id `setor.<sufixo>`). */
const ALERT_TEXT = Object.freeze({
  piso: "Verba abaixo do piso!",
  verba_cortada: "Verba cortada!",
  deteriorado: "Prédio deteriorado!",
  conservacao_baixa: "Falta manutenção!",
  leitos_lotados: "Fila muito grande!",
  leitos_no_limite: "Leitos quase lotados!",
  mortalidade_infantil: "Mortalidade infantil alta!",
  atencao_basica: "Atenção básica baixa!",
});

const EVENT_TEXT = Object.freeze({
  proposta_aprovada: "Proposta aprovada!",
  proposta_rejeitada: "Proposta rejeitada!",
  proposta_emendada: "Câmara pediu emenda!",
  entrega: "Obra entregue!",
  resolvido: "Problema resolvido!",
  empresa_chegando: "Empresa escolheu a cidade!",
  empresa_interessada: "Empresa interessada!",
  fiscalizacao: "Fiscalização em andamento!",
  pauta: "Proposta na pauta!",
  dilema: "Decisão pendente!",
  noticia: "Nova notícia disponível!",
  popularidade_queda: "Popularidade em queda!",
  popularidade_alta: "Popularidade em alta!",
  indicador_vermelho: "{indicador} no vermelho!",
  setor_subiu: "Setor subiu de nível!",
  setor_caiu: "Setor caiu de nível!",
});

const key = (k) => `sim3dEvt_${k}`;
const isBuilding = (b) => Object.prototype.hasOwnProperty.call(BUILDING_SECTOR, b);

function item({ id, building, severity, kind, code, params = {}, since, until, fallback }) {
  return {
    id, group_key: `${building}:${severity}`, building, sector: BUILDING_SECTOR[building], severity, kind,
    text_key: key(code), text_fallback: fallback ?? EVENT_TEXT[code] ?? null, params,
    since_month: since ?? null, valid_until_month: until ?? null, href_sector: BUILDING_SECTOR[building],
  };
}

/** Texto curto de um alerta de setor (o mesmo no balão e na faixa do painel, A3). */
function alertText(a) {
  const suffix = String(a.id).split(".").slice(1).join(".");
  const known = Object.prototype.hasOwnProperty.call(ALERT_TEXT, suffix);
  const indicator = !known && suffix.includes(".") ? String(a.title || "").replace(/ no vermelho$/, "") : null;
  const code = known ? `alerta_${suffix}` : indicator ? "indicador_vermelho" : "alerta";
  return {
    code, text_key: key(code),
    text_fallback: known ? ALERT_TEXT[suffix] : indicator ? `${indicator} no vermelho!` : `${a.title}!`,
    params: { alert_id: a.id, title: a.title, cause: a.cause || null, ...(indicator ? { indicador: indicator } : {}) },
  };
}

/** Alertas aviso/crítico do estado efetivo → grave/atenção. "info" (sem dado, sem leitos) fica de fora. */
function fromAlerts(buildings, month) {
  const out = [];
  for (const b of buildings || []) {
    if (!isBuilding(b.id)) continue;
    for (const a of b.alerts || []) {
      if (a.severity !== "critico" && a.severity !== "aviso") continue;
      const t = alertText(a);
      out.push(item({
        id: `alerta:${b.id}:${a.id}:${a.since_month ?? month}`, building: b.id,
        severity: a.severity === "critico" ? "grave" : "atencao", kind: "problema",
        code: t.code, fallback: t.text_fallback, params: t.params,
        since: a.since_month ?? month, until: null, // vale enquanto o alerta estiver aberto
      }));
    }
  }
  return out;
}

/** Eventos gravados pelo tique (A8–A10) dos últimos meses. Reclamação/crise de alerta já vem pelo alerta vivo. */
function fromStored(events, month) {
  const out = [];
  for (const e of events || []) {
    if (e.month == null || e.month < month - EVENT_WINDOW) continue;
    if (e.source?.kind === "alerta" && e.status === "aberto") continue;
    if (!isBuilding(e.building)) continue;
    const dk = String(e.dedup_key || "");
    let code; let severity; let kind;
    if (dk.startsWith("votacao:")) {
      const r = e.facts?.proposal?.result;
      code = r === "approved" ? "proposta_aprovada" : r === "amended" ? "proposta_emendada" : "proposta_rejeitada";
      severity = r === "approved" ? "melhora" : "atencao";
      kind = "legislativo";
    } else if (dk.startsWith("resolvido:")) { code = "resolvido"; severity = "melhora"; kind = "melhora"; }
    else if (dk.startsWith("entrega:")) { code = "entrega"; severity = "melhora"; kind = "melhora"; }
    else if (dk.startsWith("mercado:")) { code = "empresa_chegando"; severity = "melhora"; kind = "oportunidade"; }
    else if (dk.startsWith("fiscalizacao:")) { code = "fiscalizacao"; severity = "atencao"; kind = "fiscalizacao"; }
    else {
      code = "evento";
      severity = e.kind === "crise" ? "grave" : e.kind === "reclamacao" ? "atencao" : e.kind === "elogio" || e.kind === "oportunidade" ? "melhora" : "info";
      kind = e.kind || "info";
    }
    const p = e.facts?.proposal;
    out.push(item({
      id: `evento:${e.id}`, building: e.building, severity, kind, code,
      fallback: code === "evento" ? e.title || null : undefined,
      params: { title: e.title || null, cause: e.cause || null, ...(p?.code ? { code: p.code } : {}), ...(p?.id ? { proposal_id: String(p.id), reason: p.reason ?? null } : {}), ...(e.facts?.project?.company ? { company: e.facts.project.company.name || e.facts.project.company } : {}) },
      since: e.month, until: e.month + EVENT_WINDOW,
    }));
  }
  return out;
}

/** O que está pendente agora: pauta da Câmara, dilemas abertos, jornal e popularidade do último tique, convites do mercado. */
function fromNow({ month, queued = 0, dilemmas = 0, lastTick = null, invites = [] }) {
  const out = [];
  if (queued > 0) out.push(item({ id: `pauta:${month}`, building: "legislativo", severity: "info", kind: "legislativo", code: "pauta", params: { count: queued }, since: month, until: month }));
  if (dilemmas > 0) out.push(item({ id: `dilema:${month}`, building: "prefeitura", severity: "atencao", kind: "dilema", code: "dilema", params: { count: dilemmas }, since: month, until: month }));
  if (lastTick?.news?.headline) {
    out.push(item({ id: `noticia:${lastTick.news.date || month}`, building: "imprensa", severity: "info", kind: "noticia", code: "noticia", params: { headline: lastTick.news.headline, date: lastTick.news.date || null }, since: month, until: month }));
  }
  const d = lastTick?.population?.popularity_delta;
  if (d != null && Number.isFinite(d) && Math.abs(d) >= POP_SWING) {
    const down = d < 0;
    out.push(item({ id: `popularidade:${lastTick.news?.date || month}`, building: "imprensa", severity: down ? "atencao" : "melhora", kind: "popularidade", code: down ? "popularidade_queda" : "popularidade_alta", params: { delta: d }, since: month, until: month }));
  }
  for (const v of invites) {
    if (!isBuilding(v.building)) continue;
    out.push(item({ id: `convite:${v.project_id}`, building: v.building, severity: "info", kind: "oportunidade", code: "empresa_interessada", params: { company: v.company || null, project: v.label || null, closes_at: v.closes_at || null }, since: month, until: null }));
  }
  return out;
}

/** RPG A4: mudança de nível de desenvolvimento do setor (mês dela e o seguinte). */
function fromDevelopment(changes, month) {
  const out = [];
  for (const c of changes || []) {
    if (!isBuilding(c.building)) continue;
    const up = c.dir === "sobe";
    out.push(item({ id: `desenvolvimento:${c.building}:${c.month}:${c.to}`, building: c.building, severity: up ? "melhora" : "atencao", kind: up ? "melhora" : "problema",
      code: up ? "setor_subiu" : "setor_caiu", params: { from: c.from ?? null, to: c.to ?? null, cause_key: c.cause_key || null }, since: c.month, until: c.month + EVENT_WINDOW }));
  }
  return out;
}

/** Ordem: gravidade, depois o mais novo, depois o id (estável). Teto por prédio e no total. */
function order(list) {
  const sorted = [...list].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || (b.since_month ?? -1) - (a.since_month ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const per = new Map();
  const seen = new Set();
  const out = [];
  for (const e of sorted) {
    if (seen.has(e.id)) continue;
    const n = per.get(e.building) || 0;
    if (n >= MAX_PER_BUILDING) continue;
    per.set(e.building, n + 1);
    seen.add(e.id);
    out.push(e);
    if (out.length >= MAX_TOTAL) break;
  }
  return out;
}

/**
 * @param {object} p
 * @param {number} p.month         mês atual da sessão
 * @param {object[]} p.buildings   Sectors.cityBuildings(...) (alertas do estado efetivo)
 * @param {object[]} p.events      linhas de tb_pol_sim_event (mais novas primeiro)
 * @param {number} p.queued        propostas na pauta (submitted/accepted)
 * @param {number} p.dilemmas      dilemas abertos
 * @param {object|null} p.lastTick resumo do último tique (news, population)
 * @param {object[]} p.invites     convites abertos do mercado sem candidatura: {project_id, building, company, label, closes_at}
 * @param {object[]} p.development mudanças de nível de desenvolvimento recentes (Development.recentChanges)
 */
function worldEvents({ month, buildings = [], events = [], queued = 0, dilemmas = 0, lastTick = null, invites = [], development = [] }) {
  return order([...fromAlerts(buildings, month), ...fromStored(events, month), ...fromNow({ month, queued, dilemmas, lastTick, invites }), ...fromDevelopment(development, month)]);
}

module.exports = { worldEvents, alertText, SEVERITIES, ALERT_TEXT, EVENT_TEXT, MAX_PER_BUILDING, MAX_TOTAL, EVENT_WINDOW, POP_SWING };
