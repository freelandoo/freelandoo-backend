// src/politics/simulator/sectorSummary.js
// Setor resumido + cards de investimento (Contrato RPG v1, fatia A3). Puro:
// recebe o painel do setor (Sectors.sectorPanel, já com `competence` por ação)
// e o estado, e devolve o que o modal lateral do RPG mostra em poucos segundos:
// até 4 indicadores, verba, investido, dívida, tendência, o problema (ou a
// oportunidade) prioritário e as ações como cards. Só leitura: nada aqui muda
// regra, nota, ledger ou XP. Sem dado = null (o front pinta de cinza).
//
// Tendência: a qualidade composta do prédio (0–1) guardada no fim de cada mês
// (`state.qualityTrail`, últimos TRAIL meses). Melhora/piora de mais de
// TREND_EPS entre o ponto mais velho e o atual. Menos de 2 pontos = null.
//
// Impacto estimado de um card (projeção, sem ruído nem saturação): cada efeito
// em faixas vira a unidade do indicador (faixas × largura verde–amarelo, com o
// sinal de "melhor"); a nota do setor (0–100) sobe o que a régua dos
// indicadores do próprio setor subiria, com o peso dos indicadores no nível.
// Efeito que depende do hospital é multiplicado pelo rendimento atual (lotação).
//
// Verba livre (`free_budget_cents`): o que dá para pagar sem tocar na verba dos
// envelopes, onde estão os pisos obrigatórios: o resultado acumulado do caixa
// (se positivo) + a sobra média dos últimos meses (se positiva). Card cujo
// 1º mês custa mais que isso fica com cadeado `verba_obrigatoria` (só aviso:
// o motor não bloqueia; a Câmara pode rejeitar por recursos insuficientes).

const Sectors = require("./sectors");
const WorldEvents = require("./worldEvents");
const Development = require("./development");

const TRAIL = Sectors.QUALITY_TRAIL;
const TREND_EPS = 0.01;
/** Meses de sobra que entram na média da verba livre. */
const SURPLUS_MONTHS = 3;

const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** "melhorando" | "estavel" | "piorando" | null pela trilha de qualidade. */
function trendOf(trail) {
  const pts = (Array.isArray(trail) ? trail : []).map(num).filter((x) => x != null);
  if (pts.length < 2) return null;
  const d = pts[pts.length - 1] - pts[0];
  if (d > TREND_EPS) return "melhorando";
  if (d < -TREND_EPS) return "piorando";
  return "estavel";
}

/** Verba livre em centavos (null sem ledger: modelo 2027.1). */
function freeBudgetCents(snapshot, state) {
  if (state.cashCents == null) return null;
  const last = (state.cash12 || []).slice(-SURPLUS_MONTHS);
  const surplus = last.length
    ? last.reduce((a, c) => a + (c.rec - c.spend), 0) / last.length
    : (num(snapshot.receita) - num(snapshot.despesa)) / 12;
  return Math.max(0, Math.round(state.cashCents)) + Math.max(0, Math.round((Number.isFinite(surplus) ? surplus : 0) * 100));
}

/** Total gasto nas ações do setor desde a posse (ledger), em centavos. */
function investedCents(sector, state, model) {
  if (!state.ledgerTotals) return null;
  return (model.ACTIONS || []).filter((a) => a.sector === sector)
    .reduce((acc, a) => acc + (Number(state.ledgerTotals[`acao.${a.key}`]) || 0), 0);
}

/** Problema prioritário (alerta aviso/crítico) ou oportunidade (convite do mercado). */
function priorityOf(alerts, invites) {
  const a = (alerts || []).find((x) => x.severity === "critico" || x.severity === "aviso");
  if (a) {
    const t = WorldEvents.alertText(a);
    return { kind: "problema", severity: a.severity === "critico" ? "grave" : "atencao", text_key: t.text_key, text_fallback: t.text_fallback, params: t.params, since_month: a.since_month ?? null };
  }
  const v = (invites || [])[0];
  if (v) {
    return { kind: "oportunidade", severity: "info", text_key: "sim3dEvt_empresa_interessada", text_fallback: WorldEvents.EVENT_TEXT.empresa_interessada,
      params: { company: v.company || null, project: v.label || null, closes_at: v.closes_at || null }, since_month: null };
  }
  return null;
}

/** Impacto estimado de uma ação: nota do setor + cada indicador na unidade dele. */
function impactOf(def, sector, snapshot, state, model, capF, metricsWithData) {
  const L = model.LEVELS || require("./model-2027-2").LEVELS;
  const out = [];
  let score = 0;
  for (const e of def.effects || []) {
    const i = snapshot.indicators[e.to];
    if (!i || i.value == null || num(state.values?.[e.to]) == null || !i.rule) continue; // sem dado não vira promessa
    const b = e.bands * (e.capacityBound ? capF : 1);
    const bw = Math.abs(i.rule.green - i.rule.yellow) || 1;
    const dir = i.direction === "lower" ? -1 : 1;
    out.push({ metric: e.to, delta: round(dir * b * bw, 2), unit: i.unit || null, projecao: true });
    if (metricsWithData.includes(e.to)) {
      const q = Sectors.quality(i, num(state.values[e.to]));
      score += Math.min(b / 3, 1 - (q ?? 0)) / metricsWithData.length;
    }
  }
  if (def.stay) out.push({ metric: "sim.permanencia_media", delta: round(-def.stay.cut * 100, 1), unit: "pct", projecao: true });
  if (def.conserve) out.push({ metric: "sim.conservacao", delta: def.conserve, unit: "pontos_mes", projecao: true });
  if (def.ownRevenue) out.push({ metric: "fis.receita_propria", delta: round(def.ownRevenue * 100, 2), unit: "pct", projecao: true });
  if (def.gdp) out.push({ metric: "sim.pib_crescimento", delta: round(def.gdp * 12 * 100, 2), unit: "pct_ano", projecao: true });
  const w = model.CONSERVATION ? L.wIndicators : 1;
  const nota = metricsWithData.length ? Math.round(score * w * 100) : null;
  return nota ? [{ metric: "nota", delta: nota, unit: "pontos", projecao: true }, ...out] : out;
}

function card(a, def, ctx) {
  const firstMonth = Math.round(a.cost_initial_cents / Math.max(1, a.setup_months || 1)) + a.cost_recurring_cents;
  const lagsFull = (def.effects || []).map((e) => e.lag + e.ramp);
  if (def.stay) lagsFull.push(def.stay.lag + def.stay.ramp);
  let locked = false;
  let reason = null;
  if (a.competence && a.competence.allowed === false) { locked = true; reason = "competencia"; }
  else if (!a.active && ctx.free != null && firstMonth > ctx.free) { locked = true; reason = "verba_obrigatoria"; }
  return {
    key: a.key, label: a.label, illustration_key: `sim3dIll_${a.key}`,
    cost_initial_cents: a.cost_initial_cents, cost_recurring_cents: a.cost_recurring_cents, cost_first_month_cents: firstMonth,
    impact: impactOf(def, ctx.sector, ctx.snapshot, ctx.state, ctx.model, ctx.capF, ctx.metricsWithData),
    months_to_effect: a.lag_months, months_to_full: lagsFull.length ? Math.max(...lagsFull) : a.lag_months,
    locked, locked_reason: reason, locked_text: reason === "competencia" ? a.competence.reason || null : null,
    free_budget_cents: ctx.free, competence: a.competence ?? null, requires_law: !!a.requires_law, active: !!a.active,
  };
}

/** Indicador do resumo. */
const ind = (key, value, unit, { max = null, trend = null, label } = {}) => ({ key, label_key: `sim3dSum_${label || key}`, value, max, unit, trend });

/**
 * @param {object} p
 * @param {string} p.sector
 * @param {object} p.panel     Sectors.sectorPanel(...) com `actions[].competence`
 * @param {object} p.snapshot
 * @param {object} p.state
 * @param {object} p.model
 * @param {object[]} [p.invites]  convites abertos do mercado para o prédio do setor
 * @returns {{summary: object|null, cards: object[]}}
 */
function sectorSummary({ sector, panel, snapshot, state, model, invites = [] }) {
  if (!panel || !Sectors.MANAGED.includes(sector)) return { summary: null, cards: [] };
  const building = Sectors.BUILDING_OF[sector];
  const trend = trendOf(state.qualityTrail?.[building]);
  const q = num(panel.quality);
  const budgetYear = panel.budget?.monthly_cents == null ? null : panel.budget.monthly_cents * 12;
  const invested = investedCents(sector, state, model);
  const debt = sector === "administracao" && num(state.debt) != null ? Math.round(state.debt * 100) : null;
  const free = freeBudgetCents(snapshot, state);
  const score = ind("nota", q == null ? null : Math.round(q * 100), "pontos", { max: 100, trend, label: `nota_${sector}` });

  let indicators;
  if (sector === "administracao") {
    const c12 = state.cash12 || [];
    const avg = (f) => (c12.length ? Math.round((c12.reduce((acc, c) => acc + f(c), 0) / c12.length) * 12 * 100) : null);
    indicators = [
      ind("tesouro", state.cashCents == null ? null : Math.round(state.cashCents), "cents"),
      ind("receita", avg((c) => c.rec) ?? (num(snapshot.receita) == null ? null : Math.round(snapshot.receita * 100)), "cents"),
      ind("despesa", avg((c) => c.spend) ?? (num(snapshot.despesa) == null ? null : Math.round(snapshot.despesa * 100)), "cents"),
      ind("divida", debt, "cents"),
    ];
  } else if (sector === "industria" || sector === "comercio") {
    const emp = (panel.metrics || []).find((m) => m.key === "eco.emprego_formal");
    const priv = (state.market?.projects || []).filter((p) => p.building === building).reduce((acc, p) => acc + (Number(p.capex_cents) || 0), 0);
    indicators = [
      score,
      ind("empregos", emp?.value ?? null, "pct", { max: 100 }),
      ind("investimento_privado", state.market ? priv : null, "cents"),
      ind("tendencia", trend, "texto"),
    ];
  } else {
    indicators = [score, ind("verba", budgetYear, "cents"), ind("investido", invested, "cents"), ind("tendencia", trend, "texto")];
  }

  const D = model.SECTORS?.[sector] || require("./model-2027-2").SECTORS[sector];
  const metricsWithData = (D?.metrics || []).filter((k) => snapshot.indicators[k]?.value != null && num(state.values?.[k]) != null && snapshot.indicators[k]?.rule);
  const capF = model.SECTORS ? Sectors.capacityFactor(snapshot, state, model) : 1;
  const ctx = { sector, snapshot, state, model, capF, free, metricsWithData };
  const defs = new Map((model.ACTIONS || []).map((d) => [d.key, d]));
  const cards = (panel.actions || []).filter((a) => defs.has(a.key)).map((a) => card(a, defs.get(a.key), ctx));

  return {
    summary: {
      indicators: indicators.slice(0, 4),
      budget_cents_year: budgetYear,
      invested_cents: invested,
      debt_cents: debt,
      free_budget_cents: free,
      trend,
      priority: priorityOf(panel.alerts, invites),
      development: Development.view(state, building, model, { quality: q, qualityLevel: panel.level ?? null }), // A4
    },
    cards,
  };
}

module.exports = { sectorSummary, trendOf, freeBudgetCents, investedCents, priorityOf, TRAIL, TREND_EPS, SURPLUS_MONTHS };
