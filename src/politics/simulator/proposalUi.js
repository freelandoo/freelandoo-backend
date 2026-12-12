/**
 * Simulador RPG — fatia A6: a proposta de lei para a interface (documento da ref. 04
 * e modal de resultado). Módulo PURO (sem banco): só LÊ o motor e o Legislativo;
 * não muda nota, votação nem template.
 *
 *  - effects[]: o que a aprovação faria, resumido em poucos números, todos
 *    marcados `projecao:true` (a mesma projeção sem ruído e sem imprevistos de
 *    POST /me/preview, cenário com a proposta × cenário sem ela, no mesmo
 *    horizonte da nota branda). Sem dado = o efeito não aparece.
 *  - approval_chance: a votação de verdade é determinística no estado do dia;
 *    a chance roda a MESMA `Legis.vote` sobre a fila na ordem de protocolo e
 *    converte a folga da nota em 0–1 (logística), porque entre agora e a
 *    meia-noite a governabilidade ainda pode andar (eventos, dilemas). Só vale
 *    enquanto o teste de calibração passar (`CHANCE_VALIDATED`); senão null.
 *  - result: o desfecho da votação com UM motivo resumido em 4 códigos.
 */
const Engine = require("./engine");
const Legis = require("./legislative");
const Sectors = require("./sectors");
const Population = require("./population");

/** Validado por `test/unit/politicsSimProposalUi.test.js` (acerto e Brier). Se o teste cair, desligar aqui (vira null). */
const CHANCE_VALIDATED = true;
/** Pontos de nota que levam a chance de 50% a ~73% (folga da logística). */
const CHANCE_SCALE = 3;
const CHANCE_MIN = 0.03;
const CHANCE_MAX = 0.97;
/** Status em que a proposta ainda vai (ou pode ir) à votação. */
const OPEN = Object.freeze(["generated", "submitted", "accepted"]);
const REASONS = Object.freeze(["recursos_insuficientes", "alteracao_excessiva", "obrigatorias_comprometidas", "baixo_apoio"]);
const REASON_TEXT = Object.freeze({
  recursos_insuficientes: "Recursos insuficientes: o caixa ou o orçamento não comportam a proposta.",
  alteracao_excessiva: "Alteração excessiva: a Câmara achou a mudança grande demais de uma vez.",
  obrigatorias_comprometidas: "Despesas obrigatórias comprometidas: a proposta fura um piso legal.",
  baixo_apoio: "Baixo apoio na Câmara para a proposta.",
});
const OUTCOME = Object.freeze({ approved: "aprovada", rejected: "rejeitada", amended: "emendada" });
const MAX_EFFECTS = 6;

const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

const horizon = (state, model) => Math.max(1, Math.min(12, model.months - state.month));

/** Setores cuja nota a proposta mexe: o da proposta + os envelopes que são setor + os das ações. */
function sectorsOf(sector, changes, model) {
  const out = [];
  const add = (s) => { if (Sectors.MANAGED.includes(s) && !out.includes(s)) out.push(s); };
  add(sector);
  for (const k of Object.keys(changes.shares || {})) add(k);
  for (const k of [...(changes.actions || []), ...(changes.actions_off || [])]) add((model.ACTIONS || []).find((a) => a.key === k)?.sector);
  return out.slice(0, 3);
}

/**
 * Efeitos resumidos da aprovação: nota de até 3 setores (pontos 0–100),
 * popularidade e confiança (pontos), os 2 indicadores que mais andam (na
 * unidade deles) e o tesouro no fim do horizonte (centavos). `tone` = bom/ruim
 * pelo sentido do indicador. Devolve { effects, months } ou null (sem projeção).
 */
function effectsOf(snapshot, state, current, changes, sector, model) {
  if (!changes || typeof changes !== "object") return null;
  const months = horizon(state, model);
  const applied = Legis.applyChanges(current, changes);
  const pr = Engine.project(snapshot, state, current, {
    shares: applied.shares, taxDelta: applied.taxDelta, programs: applied.programs, ...(applied.actions ? { actions: applied.actions } : {}),
  }, { months, model, keepStates: true });
  if (pr.error) return null;
  const { baseline: a, scenario: b } = pr.states;
  const eff = [];
  const push = (metric, delta, unit, extra = {}) => {
    if (delta == null || delta === 0) return;
    eff.push({ metric, delta, unit, projecao: true, tone: delta > 0 ? "bom" : "ruim", ...extra });
  };
  for (const s of sectorsOf(sector, changes, model)) {
    const qa = Sectors.sectorQuality(s, snapshot, a, model);
    const qb = Sectors.sectorQuality(s, snapshot, b, model);
    if (qa == null || qb == null) continue;
    const d = round((qb - qa) * 100, 1);
    if (Math.abs(d) >= 0.1) push("nota", d, "pontos", { sector: s });
  }
  if (model.POPULATION && a.pop && b.pop) {
    const pa = Population.derive(a.pop, snapshot, a, model);
    const pb = Population.derive(b.pop, snapshot, b, model);
    for (const [k, metric] of [["popularity", "popularidade"], ["trust", "confianca"]]) {
      if (pa[k] == null || pb[k] == null) continue;
      const d = round(pb[k] - pa[k], 1);
      if (Math.abs(d) >= 0.1) push(metric, d, "pontos");
    }
  }
  const ind = [];
  for (const x of pr.deltas) {
    const i = snapshot.indicators[x.key];
    if (!i?.rule || x.delta == null) continue;
    const bw = Math.abs(i.rule.green - i.rule.yellow) || 1;
    const good = (i.direction === "lower" ? -1 : 1) * x.delta;
    if (Math.abs(x.delta) / bw < 0.01) continue;
    ind.push({ key: x.key, delta: round(x.delta, 2), unit: i.unit || null, size: Math.abs(x.delta) / bw, good });
  }
  ind.sort((p, q) => q.size - p.size || (p.key < q.key ? -1 : 1));
  for (const x of ind.slice(0, 2)) {
    if (x.delta === 0) continue;
    eff.push({ metric: x.key, delta: x.delta, unit: x.unit, projecao: true, tone: x.good > 0 ? "bom" : "ruim" });
  }
  if (pr.treasury_after_cents != null && pr.treasury_baseline_cents != null) {
    push("tesouro", Math.round(pr.treasury_after_cents - pr.treasury_baseline_cents), "cents");
  }
  return { effects: eff.slice(0, MAX_EFFECTS), months };
}

/** Folga da nota → 0–1. */
const chanceFromScore = (total, threshold) => round(clamp(1 / (1 + Math.exp(-(total - threshold + 0.5) / CHANCE_SCALE)), CHANCE_MIN, CHANCE_MAX), 2);

/**
 * Chance de a proposta `p` sair APROVADA (inteira) na próxima votação.
 * `ahead` = propostas na fila antes dela (ordem de protocolo; `accepted` =
 * emenda já aceita). null: ato de rotina, proposta já votada/encerrada, sem
 * Legislativo ou chance ainda não validada.
 */
function approvalChance(snapshot, state, current, p, ahead, { recentMagnitude = 0, model }) {
  if (!CHANCE_VALIDATED || !model.LEGISLATIVE || p.kind === "ato" || !OPEN.includes(p.status)) return null;
  const batch = [...ahead, p].map((x) => ({ id: x.id, code: x.code, kind: x.kind, sector: x.sector, changes: x.changes, accepted: x.status === "accepted" }));
  const r = Legis.vote(snapshot, state, current, batch, { recentMagnitude, model });
  const res = r.results[r.results.length - 1];
  const gatesOk = res.opinion.gates.every((g) => g.ok);
  if (!gatesOk) return CHANCE_MIN;
  if (p.status === "accepted") return CHANCE_MAX;
  const sc = res.opinion.score;
  return sc ? chanceFromScore(sc.total, sc.threshold) : null;
}

/** Motivo resumido de um parecer (null quando aprovada ou sem motivo nos 4 códigos). */
function reasonOf(opinion) {
  if (!opinion || opinion.result === "approved") return null;
  for (const g of opinion.gates || []) {
    if (g.ok) continue;
    if (g.code === "caixa" || g.code === "orcamento_valido") return "recursos_insuficientes";
    if (String(g.code).startsWith("piso_")) return "obrigatorias_comprometidas";
  }
  if ((opinion.gates || []).some((g) => !g.ok)) return null; // competência ou conflito: fora dos 4 códigos (o texto vai em `detail`)
  const sc = opinion.score;
  if (!sc?.components?.length) return null;
  let worst = null;
  for (const c of sc.components) {
    const gap = (100 - c.value) * c.weight;
    if (!worst || gap > worst.gap) worst = { key: c.key, gap };
  }
  return worst.key === "magnitude" ? "alteracao_excessiva" : "baixo_apoio";
}

/** Desfecho da votação para o modal (null antes de votar). */
function resultOf(p) {
  const o = p.opinion;
  if (!o || !OUTCOME[o.result]) return null;
  const reason = reasonOf(o);
  return {
    outcome: OUTCOME[o.result],
    reason,
    reason_key: reason ? `sim3dLeg_motivo_${reason}` : null,
    text_fallback: reason ? REASON_TEXT[reason] : null,
    detail: o.reasons?.[0] ?? null,
    month: o.month ?? null,
    voted_at: p.voted_at ?? null,
    route: o.route === "ato_rotina" ? "ato_rotina" : "camara",
  };
}

/**
 * Os campos da A6 de uma proposta. `ctx` = { snapshot, state, current, model,
 * ahead, recentMagnitude, project } (project=false pula efeitos e chance:
 * proposta encerrada não projeta).
 */
function proposalUi(p, ctx) {
  const open = OPEN.includes(p.status) && ctx.project !== false;
  const e = open ? effectsOf(ctx.snapshot, ctx.state, ctx.current, p.changes, p.sector, ctx.model) : null;
  return {
    effects: e ? e.effects : null,
    effects_months: e ? e.months : null,
    approval_chance: open ? approvalChance(ctx.snapshot, ctx.state, ctx.current, p, ctx.ahead || [], { recentMagnitude: ctx.recentMagnitude || 0, model: ctx.model }) : null,
    implementation_months: num(p.duration_months) ?? Legis.durationMonths(p.changes || {}, ctx.model),
    result: resultOf(p),
  };
}

module.exports = {
  proposalUi, effectsOf, approvalChance, chanceFromScore, reasonOf, resultOf, horizon,
  OPEN, REASONS, REASON_TEXT, CHANCE_VALIDATED, CHANCE_SCALE, CHANCE_MIN, CHANCE_MAX,
};
