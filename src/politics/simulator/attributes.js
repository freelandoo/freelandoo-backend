// src/politics/simulator/attributes.js
// Atributos do mandato (Contrato RPG v1, fatia A5). Puro e determinístico.
//
// Sete atributos 0–100, derivados do estado (nunca do front; separados do XP):
//   popularidade, confiança, governabilidade, eficiência — os da população (A8);
//   gestão financeira — régua dos indicadores fiscais (resultado, pessoal ÷ RCL,
//                       dívida ÷ RCL), média × 100;
//   gestão de pessoas — média da qualidade de saúde e educação (os serviços que
//                       mais dependem de gente) e da régua de pessoal ÷ RCL;
//   negociação        — metade credibilidade empresarial (empresas ganhas),
//                       metade taxa de aprovação na Câmara (com prior 1/1).
// Sem dado = null (cinza). Modelo sem população (2027.1): os quatro da A8 e a
// negociação ficam null; o ledger fica vazio.
//
// LEDGER DE MOTIVO (`state.attrLog`, últimos LOG_MAX): cada variação de pelo
// menos MIN_DELTA ponto vira uma linha { key, delta, reason_key, params,
// event_id, month }.
//   - Virada do mês (motor): a causa é a parcela que mais empurrou no mesmo
//     sentido (serviços, alertas, imposto, penalidade fiscal, memória de
//     eventos, setor ou indicador); sem parcela clara, "média móvel".
//   - Eventos (serviço, depois de aplicar na população): cada evento aplicado
//     vira as linhas de popularidade/confiança com o `event_id`; o que mudou
//     em governabilidade/negociação vai para o evento que mexeu no histórico
//     (aprovação, rejeição, projeto ganho) ou, sem ele, no de maior efeito.

const Sectors = require("./sectors");

const KEYS = Object.freeze(["popularidade", "confianca", "gestao_financeira", "gestao_pessoas", "eficiencia", "negociacao", "governabilidade"]);
const LOG_MAX = 60;
const MIN_DELTA = 0.1;
const FISCAL = Object.freeze(["fis.resultado", "fis.pessoal_rcl", "fis.dcl_rcl"]);

const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const mean = (xs) => { const v = xs.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

/** Texto curto (pt) de cada motivo; o front traduz por `sim3dAttr_<reason>`. */
const REASON_TEXT = Object.freeze({
  servicos_melhoraram: "Os serviços da cidade melhoraram",
  servicos_pioraram: "Os serviços da cidade pioraram",
  alertas_abertos: "Mais problemas abertos na cidade",
  alertas_fechados: "Problemas resolvidos na cidade",
  imposto_subiu: "O imposto subiu",
  imposto_caiu: "O imposto caiu",
  penalidade_fiscal: "Penalidade fiscal nos últimos 12 meses",
  penalidade_expirou: "Penalidade fiscal antiga saiu da conta",
  memoria_eventos: "O efeito dos acontecimentos recentes passou",
  media_movel: "A opinião caminha devagar para o momento da cidade",
  setor_melhorou: "{setor} melhorou",
  setor_piorou: "{setor} piorou",
  indicador_melhorou: "{indicador} melhorou",
  indicador_piorou: "{indicador} piorou",
  confianca_subiu: "A confiança subiu",
  confianca_caiu: "A confiança caiu",
  evento: "{titulo}",
});

const SECTOR_LABEL = Object.freeze({ saude: "Saúde", educacao: "Educação", administracao: "Administração" });

/** Os 7 atributos agora (0–100, 1 casa; null sem dado). */
function attributesOf(snapshot, state, model) {
  const pop = model.POPULATION ? state.pop?.now : null;
  const q = (k) => Sectors.quality(snapshot.indicators[k], num(state.values?.[k]));
  const fin = mean(FISCAL.map(q));
  const people = mean([Sectors.sectorQuality("saude", snapshot, state, model), Sectors.sectorQuality("educacao", snapshot, state, model), q("fis.pessoal_rcl")]);
  const adm = Sectors.sectorQuality("administracao", snapshot, state, model);
  let negotiation = null;
  if (pop && state.pop) {
    const rec = state.pop.record || {};
    const approval = ((rec.approved || 0) + 1) / ((rec.approved || 0) + (rec.rejected || 0) + 2);
    negotiation = pop.business_credibility == null ? null : clamp(0.5 * pop.business_credibility + 0.5 * 100 * approval, 0, 100);
  }
  return {
    popularidade: pop ? num(pop.popularity) : null,
    confianca: pop ? num(pop.trust) : null,
    gestao_financeira: fin == null ? null : round(fin * 100),
    gestao_pessoas: people == null ? null : round(people * 100),
    eficiencia: pop ? num(pop.efficiency) : adm == null ? null : round(adm * 100),
    negociacao: round(negotiation),
    governabilidade: pop ? num(pop.governability) : null,
  };
}

/** Parcelas que empurram popularidade/confiança entre dois estados (pontos). */
function popPushes(prev, next, model) {
  const P = model.POPULATION;
  const a = prev.pop?.parts || {};
  const b = next.pop?.parts || {};
  const out = [];
  if (a.services != null && b.services != null) {
    const d = P.popPerQuality * (b.services - a.services);
    out.push({ code: d >= 0 ? "servicos_melhoraram" : "servicos_pioraram", w: d });
  }
  if (a.alerts != null && b.alerts != null && a.alerts !== b.alerts) {
    const d = -P.perAlert * (b.alerts - a.alerts);
    out.push({ code: d >= 0 ? "alertas_fechados" : "alertas_abertos", w: d });
  }
  if (a.tax_pen != null && b.tax_pen != null && a.tax_pen !== b.tax_pen) {
    const d = -(b.tax_pen - a.tax_pen);
    out.push({ code: d >= 0 ? "imposto_caiu" : "imposto_subiu", w: d });
  }
  const memA = prev.pop?.mem?.popularity ?? 0;
  const memB = next.pop?.mem?.popularity ?? 0;
  if (memA !== memB) out.push({ code: "memoria_eventos", w: memB - memA });
  return out;
}

function trustPushes(prev, next, model) {
  const P = model.POPULATION;
  const out = popPushes(prev, next, model).map((x) => ({ ...x, w: x.w * P.wTrustPop }));
  const pa = prev.pop?.parts?.penalties_12m;
  const pb = next.pop?.parts?.penalties_12m;
  if (pa != null && pb != null && pa !== pb) {
    const d = -P.trustPerPenalty * (pb - pa);
    out.push({ code: d >= 0 ? "penalidade_expirou" : "penalidade_fiscal", w: d });
  }
  const ma = prev.pop?.mem?.trust ?? 0;
  const mb = next.pop?.mem?.trust ?? 0;
  const i = out.findIndex((x) => x.code === "memoria_eventos");
  if (i >= 0) out.splice(i, 1);
  if (ma !== mb) out.push({ code: "memoria_eventos", w: mb - ma });
  return out;
}

/** A maior parcela no mesmo sentido da variação; sem ela, média móvel. */
const pick = (pushes, delta) => {
  const same = pushes.filter((p) => Math.sign(p.w) === Math.sign(delta) && p.w !== 0).sort((x, y) => Math.abs(y.w) - Math.abs(x.w) || (x.code < y.code ? -1 : 1));
  return same[0] ? { code: same[0].code, params: {} } : { code: "media_movel", params: {} };
};

/** Componente (setor ou indicador) que mais se mexeu no sentido da variação. */
function pickComponent(parts, delta) {
  const same = parts.filter((p) => p.d != null && Math.sign(p.d) === Math.sign(delta) && p.d !== 0).sort((x, y) => Math.abs(y.d) - Math.abs(x.d) || (x.id < y.id ? -1 : 1));
  const c = same[0];
  if (!c) return { code: "media_movel", params: {} };
  const up = delta > 0;
  if (c.kind === "setor") return { code: up ? "setor_melhorou" : "setor_piorou", params: { setor: SECTOR_LABEL[c.id] || c.id, sector: c.id } };
  return { code: up ? "indicador_melhorou" : "indicador_piorou", params: { indicador: c.label, metric: c.id } };
}

function reasonFor(key, prev, next, snapshot, model, delta) {
  const qd = (k) => {
    const i = snapshot.indicators[k];
    const a = Sectors.quality(i, num(prev.values?.[k]));
    const b = Sectors.quality(i, num(next.values?.[k]));
    return a == null || b == null ? null : b - a;
  };
  const sd = (s) => {
    const a = Sectors.sectorQuality(s, snapshot, prev, model);
    const b = Sectors.sectorQuality(s, snapshot, next, model);
    return a == null || b == null ? null : b - a;
  };
  const label = (k) => require("../../utils/politicsCatalog").INDICATOR_BY_KEY[k]?.label || k;
  switch (key) {
    case "popularidade": return pick(popPushes(prev, next, model), delta);
    case "confianca": return pick(trustPushes(prev, next, model), delta);
    case "gestao_financeira": return pickComponent(FISCAL.map((k) => ({ kind: "indicador", id: k, label: label(k), d: qd(k) })), delta);
    case "gestao_pessoas": return pickComponent([
      { kind: "setor", id: "saude", d: sd("saude") }, { kind: "setor", id: "educacao", d: sd("educacao") },
      { kind: "indicador", id: "fis.pessoal_rcl", label: label("fis.pessoal_rcl"), d: qd("fis.pessoal_rcl") },
    ], delta);
    case "eficiencia": return pickComponent([{ kind: "setor", id: "administracao", d: sd("administracao") }], delta);
    default: return { code: delta > 0 ? "confianca_subiu" : "confianca_caiu", params: {} }; // governabilidade e negociação andam com a confiança no mês
  }
}

const line = (key, delta, reason, month, eventId = null) => ({
  key, delta: round(delta), reason_key: `sim3dAttr_${reason.code}`,
  text_fallback: (REASON_TEXT[reason.code] || "").replace(/\{(\w+)\}/g, (_, p) => reason.params?.[p] ?? ""),
  params: reason.params || {}, event_id: eventId, month,
});

const push = (state, lines) => { state.attrLog = [...(state.attrLog || []), ...lines].slice(-LOG_MAX); };

/**
 * Virada do mês (motor, depois da população): grava em `next.attrLog` o que
 * mudou entre `prev` e `next` e por quê. Muta só `next`.
 */
function stepLedger(snapshot, prev, next, model) {
  if (!model.POPULATION) return;
  const a = attributesOf(snapshot, prev, model);
  const b = attributesOf(snapshot, next, model);
  const lines = [];
  for (const k of KEYS) {
    if (a[k] == null || b[k] == null) continue;
    const d = b[k] - a[k];
    if (Math.abs(d) < MIN_DELTA) continue;
    lines.push(line(k, d, reasonFor(k, prev, next, snapshot, model, d), next.month));
  }
  push(next, lines);
}

/**
 * Eventos aplicados (serviço): `fresh[i]` (com `id`, `title`, `kind`, `record`)
 * e `applied[i]` (efeito de fato). Muta só `next`.
 */
function eventLedger(snapshot, prev, next, fresh, applied, model) {
  if (!model.POPULATION || !fresh?.length) return;
  const month = next.month;
  const lines = [];
  const reason = (e) => ({ code: "evento", params: { titulo: e.title || "", kind: e.kind || null } });
  fresh.forEach((e, i) => {
    const ap = applied?.[i] || {};
    if (Math.abs(Number(ap.popularity) || 0) >= MIN_DELTA) lines.push(line("popularidade", ap.popularity, reason(e), month, String(e.id)));
    if (Math.abs(Number(ap.trust) || 0) >= MIN_DELTA) lines.push(line("confianca", ap.trust, reason(e), month, String(e.id)));
  });
  const a = attributesOf(snapshot, prev, model);
  const b = attributesOf(snapshot, next, model);
  const weight = (e, i) => Math.abs(Number(applied?.[i]?.popularity) || 0) + Math.abs(Number(applied?.[i]?.trust) || 0);
  for (const k of ["governabilidade", "negociacao"]) {
    if (a[k] == null || b[k] == null) continue;
    const d = b[k] - a[k];
    if (Math.abs(d) < MIN_DELTA) continue;
    const want = k === "negociacao" ? ["won", "approved", "rejected"] : ["approved", "rejected"];
    let idx = fresh.findIndex((e) => e.record && want.some((w) => e.record[w]));
    if (idx < 0) idx = fresh.map((e, i) => [weight(e, i), i]).sort((x, y) => y[0] - x[0] || x[1] - y[1])[0][1];
    lines.push(line(k, d, reason(fresh[idx]), month, String(fresh[idx].id)));
  }
  push(next, lines);
}

/** Resposta de GET /me/attributes. */
function attributesView(snapshot, state, model) {
  const now = attributesOf(snapshot, state, model);
  const log = state.attrLog || [];
  const recent = (k) => {
    const xs = log.filter((l) => l.key === k && l.month === state.month);
    return xs.length ? round(xs.reduce((acc, l) => acc + l.delta, 0)) : 0;
  };
  return {
    attributes: KEYS.map((k) => ({
      key: k, label_key: `sim3dAttr_${k}`, value: now[k], bar: now[k] == null ? null : round(now[k] / 100, 3),
      delta_recent: now[k] == null ? null : recent(k),
    })),
    // Remonta na ordem do contrato (o JSONB do Postgres reordena as chaves).
    ledger: [...log].reverse().map((l) => ({
      key: l.key, delta: l.delta, reason_key: l.reason_key, text_fallback: l.text_fallback, params: l.params || {}, event_id: l.event_id ?? null, month: l.month,
    })),
  };
}

module.exports = { KEYS, LOG_MAX, MIN_DELTA, REASON_TEXT, attributesOf, stepLedger, eventLedger, attributesView };
