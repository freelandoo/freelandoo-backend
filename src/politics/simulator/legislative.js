// src/politics/simulator/legislative.js
// LEGISLATIVO do Simulador (fatia A4). Puro e determinístico.
//
// Toda mudança de orçamento, imposto, programa ou ação que exige lei vira uma
// PROPOSTA numerada, com documento gerado por template (nunca por IA). A
// Câmara (simulada) vota na primeira meia-noite de São Paulo depois do
// protocolo:
//   1. PORTÕES DUROS, que nenhuma popularidade vence: competência, conflito
//      com proposta anterior do mesmo lote, piso de educação/saúde, validade do
//      orçamento (até 110% etc.) e caixa (custo de implantação ≤ disponível).
//   2. NOTA BRANDA (0–100): viabilidade (projeção de 12 meses), magnitude
//      acumulada, coerência e apoio. Passa com a nota ≥ limiar; logo abaixo,
//      a Câmara devolve uma EMENDA (metade da mudança), que só vale com aceite
//      do prefeito e nova validação.
// O lote é avaliado em ordem de protocolo sobre um caixa só: a verba que uma
// proposta aprovada compromete sai do disponível da seguinte (sem dupla
// contagem). Atos administrativos de rotina (ações sem lei) são autorizados na
// hora, só pelos portões, e ficam registrados do mesmo jeito.

const crypto = require("crypto");
const Engine = require("./engine");
const { canExecute } = require("./contracts");
const Sectors = require("./sectors");

const KINDS = Object.freeze(["pl", "orcamento", "ato"]);
const KIND_INFO = Object.freeze({
  pl: { prefix: "PL", label: "Projeto de Lei" },
  orcamento: { prefix: "PLA", label: "Projeto de Lei de Alteração Orçamentária" },
  ato: { prefix: "PORTARIA", label: "Ato administrativo (portaria)" },
});
const STATUSES = Object.freeze(["draft", "generated", "submitted", "frozen", "validating", "approved", "rejected",
  "amended", "accepted", "executing", "completed", "cancelled"]);
const TRANSITIONS = Object.freeze({
  draft: ["generated", "cancelled"],
  generated: ["submitted", "cancelled"],
  submitted: ["frozen", "cancelled"],
  frozen: ["validating"],
  validating: ["approved", "rejected", "amended"],
  amended: ["accepted", "cancelled"],
  accepted: ["frozen", "cancelled"],
  approved: ["executing"],
  executing: ["completed", "cancelled"],
  rejected: [],
  completed: [],
  cancelled: [],
});
/** Estados em que o prefeito ainda pode retirar a proposta (antes do congelamento). */
const WITHDRAWABLE = Object.freeze(["draft", "generated", "submitted", "amended", "accepted"]);
/** Estados que esperam a próxima meia-noite para votar. */
const QUEUED = Object.freeze(["submitted", "accepted"]);

const ENVELOPE_LABEL = Object.freeze({
  educacao: "Educação", saude: "Saúde", saneamento: "Saneamento", seguranca: "Segurança", transporte: "Transporte",
  assistencia: "Assistência social", economia: "Desenvolvimento econômico", obras: "Obras e investimentos",
  maquina: "Administração (máquina pública)",
});
const SECTOR_LABEL = Object.freeze({
  administracao: "Administração e finanças", saude: "Saúde", educacao: "Educação", legislativo: "Legislativo",
  lazer: "Lazer", habitacao: "Habitação", industria: "Indústria", comercio: "Comércio", imprensa: "Imprensa",
  fiscalizacao: "Fiscalização", transporte: "Transporte", seguranca: "Segurança", saneamento: "Saneamento",
  rural: "Área rural", patrimonio: "Patrimônio",
});
const CHANGE_KEYS = Object.freeze(["shares", "taxDelta", "programs", "programs_off", "actions", "actions_off"]);

const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const humanize = (k) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const sha256 = (v) => crypto.createHash("sha256").update(canonical(v)).digest("hex");

/** Muda o estado, ou lança erro. `ato` pula a Câmara: generated → approved. */
function transition(p, to, { at, month, note } = {}) {
  const ok = (TRANSITIONS[p.status] || []).includes(to) || (p.kind === "ato" && p.status === "generated" && (to === "approved" || to === "rejected"));
  if (!ok) throw Object.assign(new Error(`Transição inválida: ${p.status} → ${to}.`), { statusCode: 409, code: "transicao_invalida" });
  const trail = [...(p.trail || []), { from: p.status, to, at: at || null, month: month ?? null, ...(note ? { note } : {}) }];
  return { ...p, status: to, trail };
}

const defOf = (model, key) => (model.ACTIONS || []).find((a) => a.key === key) || model.PROGRAMS.find((p) => p.key === key);
const isActive = (state, key) => !!state.programs[key] && state.programs[key].stop == null;

/**
 * Confere e normaliza `changes` para o `kind` e o `sector` da proposta.
 * `programs`/`actions` = LIGAR; `programs_off`/`actions_off` = DESLIGAR;
 * `shares` = novo % da receita por envelope; `taxDelta` = nova mudança de
 * IPTU/ISS (o mesmo valor absoluto da prévia). `{ changes }` ou `{ error }`.
 */
function normalizeChanges(kind, sector, raw, model) {
  if (!model.LEGISLATIVE) return { error: `O Legislativo não existe no modelo ${model.VERSION} desta temporada.`, code: "legislativo_indisponivel_no_modelo", statusCode: 409 };
  if (!KINDS.includes(kind)) return { error: "kind deve ser pl, orcamento ou ato." };
  if (!Sectors.SECTOR_IDS.includes(sector)) return { error: "Setor desconhecido." };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Envie changes: { … }." };
  for (const k of Object.keys(raw)) if (!CHANGE_KEYS.includes(k)) return { error: `Campo desconhecido em changes: ${k}.` };
  const c = {};
  if (raw.shares != null) {
    if (typeof raw.shares !== "object" || Array.isArray(raw.shares)) return { error: "shares deve ser { envelope: % }." };
    const sh = {};
    for (const [k, v] of Object.entries(raw.shares)) {
      if (!ENVELOPE_LABEL[k]) return { error: `Envelope desconhecido: ${k}.` };
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 60) return { error: `Envelope ${k} fora de 0–60% da receita.` };
      sh[k] = round(n, 2);
    }
    if (Object.keys(sh).length) c.shares = sh;
  }
  if (raw.taxDelta != null) {
    const t = Number(raw.taxDelta);
    if (!Number.isInteger(t) || Math.abs(t) > model.ECONOMY.maxTaxDelta) return { error: `taxDelta deve ser inteiro entre −${model.ECONOMY.maxTaxDelta} e +${model.ECONOMY.maxTaxDelta}.` };
    c.taxDelta = t;
  }
  for (const f of ["programs", "programs_off", "actions", "actions_off"]) {
    if (raw[f] == null) continue;
    if (!Array.isArray(raw[f]) || raw[f].some((x) => typeof x !== "string")) return { error: `${f} deve ser uma lista de chaves.` };
    const list = [...new Set(raw[f])].sort();
    for (const key of list) {
      const def = f.startsWith("programs") ? model.PROGRAMS.find((p) => p.key === key) : (model.ACTIONS || []).find((a) => a.key === key);
      if (!def) return { error: `${f.startsWith("programs") ? "Programa" : "Ação"} desconhecido(a): ${key}.` };
      if (f.startsWith("actions") && def.sector !== sector) return { error: `A ação ${key} é do setor ${def.sector}, não de ${sector}.` };
    }
    if (list.length) c[f] = list;
  }
  for (const [on, off] of [["programs", "programs_off"], ["actions", "actions_off"]]) {
    const both = (c[on] || []).filter((k) => (c[off] || []).includes(k));
    if (both.length) return { error: `Ligar e desligar ao mesmo tempo: ${both.join(", ")}.` };
  }
  if (!Object.keys(c).length) return { error: "A proposta não muda nada." };

  // Classificação jurídica simplificada (documentada no desenho):
  //   orcamento = só envelopes; pl = imposto, programa e ação que exige lei
  //   (pode levar ação de rotina junto); ato = só ações de rotina.
  const lawActions = [...(c.actions || []), ...(c.actions_off || [])].filter((k) => defOf(model, k).requiresLaw);
  const needsPl = c.taxDelta != null || c.programs || c.programs_off || lawActions.length;
  if (kind === "orcamento" && (needsPl || c.actions || c.actions_off)) return { error: "Alteração orçamentária só mexe nos envelopes; imposto, programa e ação vão em projeto de lei ou ato.", code: "tipo_errado" };
  if (kind !== "orcamento" && c.shares) return { error: "Mudança de envelope é alteração orçamentária (kind: orcamento).", code: "tipo_errado" };
  if (kind === "ato" && needsPl) return { error: `Exige lei: ${lawActions.join(", ") || "imposto ou programa"}. Use kind: pl.`, code: "exige_lei" };
  return { changes: c };
}

/** As decisões depois de aplicar `changes` sobre `current`. */
function applyChanges(current, c) {
  const d = { ...current, shares: { ...(current.shares || {}) }, programs: [...(current.programs || [])], eventChoice: current.eventChoice ?? null };
  if (current.actions) d.actions = [...current.actions];
  if (c.shares) Object.assign(d.shares, c.shares);
  if (c.taxDelta != null) d.taxDelta = c.taxDelta;
  const set = (list, on, off) => [...new Set([...(list || []), ...(on || [])])].filter((k) => !(off || []).includes(k)).sort();
  d.programs = set(d.programs, c.programs, c.programs_off);
  if (d.actions || c.actions || c.actions_off) d.actions = set(d.actions, c.actions, c.actions_off);
  return d;
}

/** Chaves que a proposta mexe (para achar conflito dentro do lote). */
function touched(c) {
  return [
    ...Object.keys(c.shares || {}).map((k) => `env:${k}`),
    ...(c.taxDelta != null ? ["tax"] : []),
    ...[...(c.programs || []), ...(c.programs_off || []), ...(c.actions || []), ...(c.actions_off || [])].map((k) => `def:${k}`),
  ];
}

/** Tamanho da mudança em pontos (% da receita + pontos de imposto). */
function magnitude(current, c) {
  let m = 0;
  for (const [k, v] of Object.entries(c.shares || {})) m += Math.abs(v - (current.shares?.[k] ?? 0));
  if (c.taxDelta != null) m += Math.abs(c.taxDelta - (current.taxDelta ?? 0));
  return round(m, 2);
}

/**
 * Custos em centavos: implantação (sai do caixa nos meses de setup) e
 * mensal (manutenção + diferença de envelope). Só conta o que muda de verdade:
 * ligar o que já está ligado não custa de novo.
 */
function costs(snapshot, state, current, c, model) {
  const items = [];
  let initial = 0;
  let monthly = 0;
  for (const key of [...(c.programs || []), ...(c.actions || [])]) {
    if (isActive(state, key)) continue;
    const def = defOf(model, key);
    const ini = Math.round(def.setup * snapshot.pop * 100);
    const rec = Math.round(def.upkeep * snapshot.pop * 100);
    initial += ini;
    monthly += rec;
    items.push({ key, label: def.label || humanize(key), cost_initial_cents: ini, cost_recurring_cents: rec,
      setup_months: def.setupMonths, lag_months: Math.min(...(def.effects?.length ? def.effects : [{ lag: def.conserveLag || 0 }]).map((e) => e.lag)), requires_law: !!def.requiresLaw });
  }
  for (const key of [...(c.programs_off || []), ...(c.actions_off || [])]) {
    if (!isActive(state, key)) continue;
    const def = defOf(model, key);
    const rec = -Math.round(def.upkeep * snapshot.pop * 100);
    monthly += rec;
    items.push({ key, label: def.label || humanize(key), off: true, cost_initial_cents: 0, cost_recurring_cents: rec, setup_months: 0, lag_months: 0, requires_law: !!def.requiresLaw });
  }
  const envelopes = Object.entries(c.shares || {}).map(([k, to]) => {
    const from = current.shares?.[k] ?? 0;
    const delta = Math.round(((to - from) / 100) * (snapshot.receita / 12) * 100);
    monthly += delta;
    return { key: k, label: ENVELOPE_LABEL[k], from, to, delta_monthly_cents: delta };
  });
  const tax = c.taxDelta != null ? { from: current.taxDelta ?? 0, to: c.taxDelta } : null;
  return { cost_initial_cents: initial, cost_monthly_cents: monthly, items, envelopes, tax };
}

/** Custo de implantação que ainda vai sair do caixa (programas e ações em setup). */
function reservedCents(snapshot, state, model) {
  let r = 0;
  for (const [key, p] of Object.entries(state.programs || {})) {
    if (p.stop != null) continue;
    const def = defOf(model, key);
    if (!def || !def.setup) continue;
    const paid = Math.min(def.setupMonths, Math.max(0, state.month - p.start + 1));
    r += Math.round(((def.setup * (def.setupMonths - paid)) / def.setupMonths) * snapshot.pop * 100);
  }
  // A7: infraestrutura prometida às empresas que ainda vai sair do caixa.
  for (const p of state.market?.projects || []) r += Math.max(0, (p.offer.infra_cents || 0) - (p.paid_infra_cents || 0));
  return r;
}

/** Disponível para compromisso novo: caixa acumulado + linha de crédito (% da receita anual) − o já reservado. */
function capacity(snapshot, state, model) {
  const credit = Math.round(snapshot.receita * 100 * (model.LEGISLATIVE.creditPct / 100));
  const reserved = reservedCents(snapshot, state, model);
  return { cash_cents: state.cashCents ?? 0, credit_cents: credit, reserved_cents: reserved,
    available_cents: (state.cashCents ?? 0) + credit - reserved };
}

/**
 * Documento fictício por template. Imutável: uma emenda gera nova revisão.
 * `meta` = { code, number, seasonId, month, municipio:{cod,nome,uf}, revision, amendmentOf?, office? }.
 * `office` (A11, de regional.officeOf) troca a casa, o cargo do autor, o nome do
 * ato e o tributo da esfera; sem ele = prefeitura (como antes).
 */
function buildDocument(kind, sector, c, cost, meta) {
  const office = meta.office || null;
  const info = kind === "ato" && office ? { ...KIND_INFO.ato, label: office.ato.label } : KIND_INFO[kind];
  const tributo = office ? office.tributo : { label: "IPTU/ISS", texto: "das alíquotas de IPTU e ISS" };
  const atoNoun = office ? office.ato.noun : "portaria";
  const brl = (cents) => `R$ ${(cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const parts = [];
  const artigos = [];
  const art = (texto) => artigos.push({ numero: artigos.length + 1, texto });
  for (const e of cost.envelopes) {
    parts.push(`altera a dotação de ${e.label} de ${e.from}% para ${e.to}% da receita`);
    art(`A dotação de ${e.label} passa de ${e.from}% para ${e.to}% da receita corrente, ${e.delta_monthly_cents >= 0 ? "acréscimo" : "redução"} de ${brl(Math.abs(e.delta_monthly_cents))} por mês.`);
  }
  if (cost.tax) {
    parts.push(`fixa o ajuste de ${tributo.label} em ${cost.tax.to > 0 ? "+" : ""}${cost.tax.to}%`);
    art(`O ajuste ${tributo.texto} passa de ${cost.tax.from}% para ${cost.tax.to}% em relação ao retrato inicial.`);
  }
  const on = cost.items.filter((i) => !i.off);
  const off = cost.items.filter((i) => i.off);
  if (on.length) {
    parts.push(`${kind === "ato" ? "determina" : "autoriza"} ${on.map((i) => i.label.toLowerCase()).join("; ")}`);
    for (const i of on) art(`${kind === "ato" ? "Fica determinado" : "Fica o Poder Executivo autorizado a implantar"}: ${i.label}. Custo de implantação ${brl(i.cost_initial_cents)} em ${i.setup_months} mês(es); manutenção ${brl(i.cost_recurring_cents)} por mês; primeiros efeitos em ${i.lag_months} mês(es).`);
  }
  if (off.length) {
    parts.push(`encerra ${off.map((i) => i.label.toLowerCase()).join("; ")}`);
    for (const i of off) art(`Fica encerrado(a): ${i.label}, com economia de ${brl(Math.abs(i.cost_recurring_cents))} por mês.`);
  }
  art(kind === "ato" ? `${atoNoun === "decreto" ? "Este decreto" : "Esta portaria"} entra em vigor no mês simulado seguinte.` : "Esta lei entra em vigor no mês simulado seguinte ao da aprovação.");
  const ementa = `${parts.join("; ").replace(/^./, (x) => x.toUpperCase())}.`;
  const justificativa = `${info.label} do setor de ${SECTOR_LABEL[sector] || sector}. Custo de implantação total ${brl(cost.cost_initial_cents)}`
    + ` e efeito no caixa de ${cost.cost_monthly_cents >= 0 ? "−" : "+"}${brl(Math.abs(cost.cost_monthly_cents))} por mês. Os efeitos são graduais e`
    + " dependem do atraso de cada medida; a projeção não é resultado.";
  return {
    selo: "SIMULAÇÃO — documento fictício do Simulador de Governo, sem valor legal",
    tipo: info.label,
    codigo: meta.code,
    numero: meta.number,
    revisao: meta.revision || 1,
    ...(meta.amendmentOf ? { emenda_de: meta.amendmentOf } : {}),
    casa: kind === "ato" ? null : office ? office.casa : "Câmara Municipal (simulação)",
    autor: { cargo: office ? office.cargo : "Prefeito(a) virtual", municipio: meta.municipio, ...(office && office.ente ? { ente: office.ente } : {}) },
    temporada: meta.seasonId,
    mes_simulado: meta.month,
    setor: sector,
    ementa,
    artigos,
    justificativa,
    valores: {
      custo_inicial_cents: cost.cost_initial_cents,
      custo_mensal_cents: cost.cost_monthly_cents,
      itens: cost.items,
      envelopes: cost.envelopes,
      tributo: cost.tax,
    },
  };
}

const documentHash = (doc) => sha256(doc);

/** Emenda da Câmara: metade da mudança de envelope e de imposto. Nula se nada sobra. */
function amendmentOf(current, c) {
  if (!c.shares && c.taxDelta == null) return null;
  const a = { ...c };
  if (c.shares) {
    a.shares = {};
    for (const [k, v] of Object.entries(c.shares)) {
      const from = current.shares?.[k] ?? 0;
      a.shares[k] = round(from + (v - from) / 2, 2);
    }
  }
  if (c.taxDelta != null) {
    const from = current.taxDelta ?? 0;
    a.taxDelta = from + Math.trunc((c.taxDelta - from) / 2);
  }
  return magnitude(current, a) > 0 && canonical(a) !== canonical(c) ? a : null;
}

/** Portões duros de uma proposta sobre `acc` (decisões já com as aprovadas antes no lote). */
function hardGates(snapshot, state, acc, p, ctx, model) {
  const gates = [];
  const g = (code, ok, message) => gates.push({ code, ok, message });
  const c = p.changes;
  const defs = [...(c.programs || []), ...(c.programs_off || []), ...(c.actions || []), ...(c.actions_off || [])].map((k) => defOf(model, k));
  const outside = defs.filter((d) => !d || !canExecute(1, d));
  g("competencia", !outside.length, outside.length ? "Medida fora da competência do prefeito." : "Dentro da competência do município.");
  const clash = touched(c).filter((k) => ctx.taken.has(k));
  g("conflito", !clash.length, clash.length ? `Mexe no mesmo item da ${ctx.taken.get(clash[0])}, aprovada antes neste lote.` : "Sem conflito com outra proposta do lote.");
  const applied = applyChanges(acc, c);
  for (const [k, floor] of Object.entries(model.FLOORS)) {
    if (!c.shares || c.shares[k] == null) continue;
    const min = Math.min(floor, snapshot.base[k].share);
    const ok = c.shares[k] >= min - 1e-9;
    g(`piso_${k}`, ok, ok ? `${ENVELOPE_LABEL[k]} respeita o piso (${round(min, 2)}% da receita).` : `${ENVELOPE_LABEL[k]} fica abaixo do piso legal do jogo (${round(min, 2)}% da receita).`);
  }
  const v = Engine.validateDecisions(applied, snapshot, state, model);
  g("orcamento_valido", !v.error, v.error || "O orçamento fecha nas regras do modelo.");
  const cost = costs(snapshot, state, acc, c, model);
  const left = ctx.available - ctx.committed;
  const okCash = cost.cost_initial_cents <= Math.max(0, left);
  g("caixa", okCash, okCash
    ? "Há caixa para a implantação."
    : `A implantação custa ${cost.cost_initial_cents} centavos e só há ${Math.max(0, left)} disponíveis${ctx.committed ? " (parte já comprometida por proposta aprovada antes neste lote)" : ""}.`);
  return { gates, ok: gates.every((x) => x.ok), applied: v.decisions || applied, cost };
}

/** Nota branda 0–100 (pesos e limiar no modelo). Popularidade/confiança chegam na A8: até lá, apoio neutro marcado "estimado". */
function softScore(snapshot, state, acc, p, ctx, model) {
  const L = model.LEGISLATIVE;
  const c = p.changes;
  const months = Math.max(1, Math.min(12, model.months - state.month));
  const applied = applyChanges(acc, c);
  const pr = Engine.project(snapshot, state, acc, {
    shares: applied.shares, taxDelta: applied.taxDelta, programs: applied.programs, ...(applied.actions ? { actions: applied.actions } : {}),
  }, { months, model });
  const dScore = pr.error ? -10 : pr.score.delta;
  const penal = pr.error ? 1 : pr.violations.filter((x) => x.severity === "penaliza").length;
  const viab = clamp(50 + dScore * L.viabilityPerPoint - penal * 15, 0, 100);
  const mag = magnitude(acc, c) + ctx.recentMagnitude;
  const magV = clamp(100 - (mag / L.magnitudeRef) * 50, 0, 100);
  const onSector = (c.actions || []).map((k) => defOf(model, k).sector);
  const cutsOwn = onSector.some((s) => c.shares?.[s] != null && c.shares[s] < (acc.shares?.[s] ?? 0));
  const coer = cutsOwn ? 30 : 100;
  const taxUp = Math.max(0, (c.taxDelta ?? acc.taxDelta ?? 0) - (acc.taxDelta ?? 0));
  const taxDown = Math.max(0, (acc.taxDelta ?? 0) - (c.taxDelta ?? acc.taxDelta ?? 0));
  // A8: com população, o apoio-base anda com a governabilidade (neutro em 50).
  const gov = model.POPULATION && state.pop?.now?.governability != null ? state.pop.now.governability : null;
  const apoio = clamp(60 + (gov == null ? 0 : model.POPULATION.apoioPerGov * (gov - 50)) - taxUp * 3 + taxDown, 0, 100);
  const comps = [
    { key: "viabilidade", value: round(viab, 1), weight: L.weights.viabilidade, origin: "simulado",
      why: `Projeção de ${months} mês(es): nota ${dScore >= 0 ? "+" : ""}${round(dScore, 2)}${penal ? `, ${penal} penalidade(s) nova(s)` : ""}.` },
    { key: "magnitude", value: round(magV, 1), weight: L.weights.magnitude, origin: "simulado",
      why: `Mudança acumulada de ${round(mag, 2)} ponto(s) nos últimos 12 meses (referência ${L.magnitudeRef}).` },
    { key: "coerencia", value: coer, weight: L.weights.coerencia, origin: "simulado",
      why: cutsOwn ? "Corta o envelope do mesmo setor em que cria despesa." : "Sem contradição entre as medidas." },
    { key: "apoio", value: round(apoio, 1), weight: L.weights.apoio, origin: gov == null ? "estimado" : "simulado",
      why: `${gov == null ? "Apoio-base estimado" : `Apoio-base pela governabilidade (${round(gov, 1)})`}${taxUp ? `; aumento de imposto de ${taxUp} ponto(s)` : ""}${taxDown ? `; corte de imposto de ${taxDown} ponto(s)` : ""}.` },
  ];
  const total = round(comps.reduce((a, x) => a + x.value * x.weight, 0) / comps.reduce((a, x) => a + x.weight, 0), 1);
  return { total, threshold: L.threshold, amend_floor: L.threshold - L.amendBand, components: comps };
}

/**
 * VOTAÇÃO do lote (em ordem de protocolo). `batch` = [{ id, code, kind, sector,
 * changes, accepted }]; `accepted` = emenda já aceita (só portões, a nota foi
 * a da própria Câmara). `recentMagnitude` = mudança já aprovada nos últimos 12
 * meses. Devolve as decisões finais e um parecer por proposta.
 */
function vote(snapshot, state, current, batch, { recentMagnitude = 0, model }) {
  const cap = capacity(snapshot, state, model);
  const ctx = { taken: new Map(), available: cap.available_cents, committed: 0, recentMagnitude };
  let acc = { ...current, eventChoice: current.eventChoice ?? null };
  const results = [];
  for (const p of batch) {
    const hg = hardGates(snapshot, state, acc, p, ctx, model);
    let result;
    let score = null;
    let amendment = null;
    if (!hg.ok) result = "rejected";
    else if (p.accepted) result = "approved";
    else {
      score = softScore(snapshot, state, acc, p, ctx, model);
      if (score.total >= score.threshold) result = "approved";
      else if (score.total >= score.amend_floor && (amendment = amendmentOf(acc, p.changes))) result = "amended";
      else result = "rejected";
    }
    const reasons = hg.gates.filter((x) => !x.ok).map((x) => x.message);
    if (score && result === "rejected") reasons.push(`Nota ${score.total} abaixo de ${score.amend_floor} (limiar ${score.threshold}).`);
    if (result === "amended") reasons.push(`Nota ${score.total} logo abaixo do limiar ${score.threshold}: a Câmara aprova pela metade, se o prefeito aceitar a emenda.`);
    if (result === "approved") {
      reasons.push(p.accepted ? "Emenda aceita e revalidada nos portões." : `Nota ${score.total} ≥ limiar ${score.threshold}.`);
      acc = hg.applied;
      ctx.committed += hg.cost.cost_initial_cents;
      for (const k of touched(p.changes)) ctx.taken.set(k, p.code);
    }
    const opinion = {
      result, month: state.month, model_version: model.VERSION, gates: hg.gates, score, reasons,
      capacity: { ...cap, committed_before_cents: ctx.committed - (result === "approved" ? hg.cost.cost_initial_cents : 0) },
      cost: { cost_initial_cents: hg.cost.cost_initial_cents, cost_monthly_cents: hg.cost.cost_monthly_cents },
    };
    opinion.hash = sha256(opinion);
    results.push({ id: p.id, result, opinion, amendment, magnitude: magnitude(current, p.changes) });
  }
  return { decisions: acc, results, capacity: cap };
}

/** ATO DE ROTINA: autorização na hora, só pelos portões duros (sem Câmara). */
function authorizeAct(snapshot, state, current, changes, model) {
  const r = vote(snapshot, state, current, [{ id: "ato", code: "ato", kind: "ato", changes, accepted: true }], { model });
  const x = r.results[0];
  x.opinion.reasons = x.result === "approved" ? ["Ato de rotina dentro da margem da pasta: autorizado na hora e registrado."] : x.opinion.reasons;
  x.opinion.route = "ato_rotina";
  delete x.opinion.hash;
  x.opinion.hash = sha256(x.opinion);
  return { decisions: x.result === "approved" ? r.decisions : current, result: x.result, opinion: x.opinion };
}

/** Meses até a proposta executada virar "completed" (a maior implantação). */
function durationMonths(c, model) {
  const ds = [...(c.programs || []), ...(c.actions || [])].map((k) => defOf(model, k).setupMonths || 1);
  return Math.max(1, ...ds);
}

module.exports = {
  KINDS, KIND_INFO, STATUSES, TRANSITIONS, WITHDRAWABLE, QUEUED,
  normalizeChanges, applyChanges, costs, reservedCents, capacity, buildDocument, documentHash, amendmentOf,
  vote, authorizeAct, transition, durationMonths, magnitude, canonical,
};
