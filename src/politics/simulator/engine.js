// src/politics/simulator/engine.js
// MOTOR do Simulador de Governo (nível 1, Prefeito). PURO: sem banco, sem
// relógio, sem Math.random. Tudo que muda o resultado entra por argumento:
//   retrato (snapshot) + modelo + semente + decisões  →  estado e pontuação.
// Mesma entrada = mesma saída (é o que os testes prendem e o `auditHash` sela).
//
// Invariantes herdados de contracts.js:
//   - o retrato é uma CÓPIA do status oficial; o motor nunca escreve nele;
//   - indicador sem dado (cinza) continua cinza: não anda e não pontua;
//   - dependência financeira e emendas nunca entram na nota;
//   - o sorteio de imprevistos e o ruído dependem só de semente × mês, nunca
//     das decisões: todos que jogam a mesma cidade na temporada enfrentam o
//     mesmo mundo.

const crypto = require("crypto");
const DEFAULT_MODEL = require("./model");
const { canExecute } = require("./contracts");
const Sectors = require("./sectors");
const Market = require("./market");
const Population = require("./population");
const Attributes = require("./attributes");

// ─── Sorteio reproduzível ────────────────────────────────────────────────────
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
function mulberry32(a) {
  let t = a >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
const rngFor = (seed, month, tag) => mulberry32(fnv1a(`${seed}:${month}:${tag}`));
function gaussian(rand) {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
/** Semente da cidade na temporada (igual para todos os jogadores dela). */
const seedFor = (seasonId, cod) => fnv1a(`${seasonId}:${cod}`);

const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dimin = (z) => Math.sign(z) * Math.log1p(Math.abs(z)); // retorno decrescente

// ─── Retrato ─────────────────────────────────────────────────────────────────
const FISCAL_SIM = ["fis.resultado", "fis.pessoal_rcl", "fis.dcl_rcl", "fis.investimento_pct"];
/** Contagens sem regra que o setor saúde usa (capacidade e demanda). */
// A6: e as contagens de contexto da indústria, do comércio e do rural (sem cor).
const RAW_KEYS = ["sau.leitos_n", "sau.internacoes_sus_n", "eco.vab_industria", "eco.vab_servicos", "eco.vab_agro", "eco.empresas", "eco.salario_medio"];

/**
 * Retrato inicial a partir do payload de `PoliticsService.getMunicipio`
 * (o mesmo JSON de GET /politics/municipios/:ibge). Sem receita ou sem
 * população não dá para jogar: `{ error }`.
 */
function snapshotFromStatus(status, model = DEFAULT_MODEL) {
  const ind = {};
  for (const a of status?.areas || []) for (const i of a.indicators || []) ind[i.key] = i;
  const val = (k) => (ind[k] && ind[k].value != null ? Number(ind[k].value) : null);
  const spend = {};
  for (const s of status?.spending?.items || []) if (s.available !== false && s.value != null && s.unit !== "people") spend[s.key] = Number(s.value);

  const pop = val("pop");
  const receita = val("fis.receita_total");
  if (!pop || !receita) return { error: "Cidade sem população ou sem receita publicada: não dá para montar o orçamento.", code: "sem_dados_fiscais" };

  const despesa = val("fis.despesa_total");
  const own = val("fis.arrecadacao") ?? val("fis.receita_propria") ?? 0;
  const transfers = val("fis.transf_total") ?? 0;
  const other = Math.max(0, receita - own - transfers);

  const base = {};
  let known = 0;
  for (const env of model.ENVELOPES) {
    if (!env.from) continue;
    const vals = env.from.map((k) => spend[k] ?? val(k)).filter((v) => v != null);
    let annual = null;
    if (vals.length) annual = env.sum ? vals.reduce((s, v) => s + v, 0) : vals[0];
    const estimated = annual == null;
    if (estimated) annual = (env.defaultShare / 100) * receita;
    base[env.key] = { annual, estimated };
    known += annual;
  }
  const maqEnv = model.ENVELOPES.find((e) => e.key === "maquina");
  let maq = despesa != null ? despesa - known : null;
  const maqEstimated = maq == null || maq < 0.15 * (despesa || receita);
  if (maqEstimated) maq = Math.max((maqEnv.defaultShare / 100) * receita, despesa != null ? 0.15 * despesa : 0);
  base.maquina = { annual: maq, estimated: maqEstimated };
  for (const k of Object.keys(base)) base[k].share = round((base[k].annual / receita) * 100, 4);

  // Indicadores que ANDAM no jogo: os que têm regra e valor (cor ≠ cinza),
  // fora a dependência. Os fiscais o motor recalcula pelas contas.
  const indicators = {};
  for (const [k, i] of Object.entries(ind)) {
    if (k.startsWith("dep.") || k.startsWith("amend.")) continue;
    if (!i.rule || i.direction === "none" || i.rule.green == null || i.rule.yellow == null) continue;
    indicators[k] = {
      value: i.value == null ? null : Number(i.value),
      color: i.value == null ? "gray" : i.color || "gray",
      direction: i.direction,
      unit: i.unit,
      rule: { green: Number(i.rule.green), yellow: Number(i.rule.yellow) },
    };
  }

  // Modelos com setores (2027.2+) guardam também contagens sem regra (leitos,
  // internações) e o ano/fonte de cada indicador, para o painel do prédio.
  const sectorExtra = {};
  if (model.SECTORS) {
    const raw = {};
    for (const k of RAW_KEYS) if (val(k) != null) raw[k] = val(k);
    const meta = {};
    for (const k of [...Object.keys(indicators), ...Object.keys(raw)]) {
      const i = ind[k];
      if (i && (i.year != null || i.source)) meta[k] = { year: i.year ?? null, source: i.source?.name ?? null };
    }
    sectorExtra.raw = raw;
    sectorExtra.meta = meta;
  }

  return {
    ...sectorExtra,
    modelVersion: model.VERSION,
    cod: status.municipio?.cod_municipio ?? null,
    nome: status.municipio?.nome ?? null,
    uf: status.municipio?.uf ?? null,
    pop,
    receita,
    despesa: despesa ?? receita,
    own,
    transfers,
    other,
    base,
    indicators,
  };
}

// ─── Decisões ────────────────────────────────────────────────────────────────
function defaultDecisions(snapshot) {
  const shares = {};
  for (const [k, b] of Object.entries(snapshot.base)) shares[k] = b.share;
  return { shares, taxDelta: 0, programs: [], eventChoice: null };
}

/** `{ decisions }` normalizadas ou `{ error }`. */
function validateDecisions(input, snapshot, state, model = DEFAULT_MODEL) {
  const d = input || {};
  const base = defaultDecisions(snapshot);
  const shares = { ...base.shares };
  for (const [k, v] of Object.entries(d.shares || {})) {
    if (!(k in shares)) return { error: `Envelope desconhecido: ${k}.` };
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 60) return { error: `Envelope ${k} fora de 0–60% da receita.` };
    shares[k] = n;
  }
  const total = Object.values(shares).reduce((s, v) => s + v, 0);
  if (total > 110) return { error: "O orçamento passa de 110% da receita." };
  if (shares.maquina < snapshot.base.maquina.share * model.LIMITS.maquinaMinOfBase)
    return { error: "A máquina pública não pode cair abaixo da metade do retrato." };
  const taxDelta = Number(d.taxDelta ?? 0);
  if (!Number.isInteger(taxDelta) || Math.abs(taxDelta) > model.ECONOMY.maxTaxDelta)
    return { error: `Mudança de IPTU/ISS deve ser inteira entre −${model.ECONOMY.maxTaxDelta} e +${model.ECONOMY.maxTaxDelta}%.` };
  const programs = [...new Set(d.programs || [])].sort();
  for (const p of programs) {
    const def = model.PROGRAMS.find((x) => x.key === p);
    if (!def) return { error: `Programa desconhecido: ${p}.` };
    if (!canExecute(1, def)) return { error: `Programa fora da competência do prefeito: ${p}.` };
  }
  let actions = null;
  if (model.ACTIONS) {
    actions = [...new Set(d.actions || [])].sort();
    for (const a of actions) {
      const def = model.ACTIONS.find((x) => x.key === a);
      if (!def) return { error: `Ação desconhecida: ${a}.` };
      if (!canExecute(1, def)) return { error: `Ação fora da competência do prefeito: ${a}.` };
    }
  } else if (Array.isArray(d.actions) && d.actions.length) {
    return { error: `Ações de setor não existem no modelo ${model.VERSION} desta temporada.` };
  }
  let eventChoice = d.eventChoice ?? null;
  if (eventChoice != null) {
    const pend = state?.pending && model.EVENTS.find((e) => e.key === state.pending.key);
    if (!pend || !pend.options.some((o) => o.key === eventChoice)) return { error: "Resposta de imprevisto inválida." };
  }
  const decisions = { shares, taxDelta, programs, eventChoice };
  if (actions) decisions.actions = actions;
  return { decisions };
}

// ─── Estado ──────────────────────────────────────────────────────────────────
function initState(snapshot, seed, model = DEFAULT_MODEL) {
  const values = {};
  for (const [k, i] of Object.entries(snapshot.indicators)) values[k] = i.value;
  const dcl = snapshot.indicators["fis.dcl_rcl"]?.value;
  const st = {
    modelVersion: model.VERSION,
    seed: Number(seed) >>> 0,
    month: 0,
    pibIdx: 1,
    trendIdx: 1,
    ownMult: 1,
    debt: dcl == null ? null : (dcl / 100) * snapshot.receita,
    hist: Object.fromEntries(model.ENVELOPES.map((e) => [e.key, []])),
    programs: {},
    shocks: {},
    noise: {},
    transferShocks: [],
    gdpShocks: [],
    baseRaise: {},
    pending: null,
    events: [],
    cash12: [],
    penalties: { total: 0, kinds: {} },
    decisionLog: [],
    values,
    ...(model.LEDGER ? { cashCents: 0, ledger: [], ledgerTotals: {} } : {}),
    ...(model.MARKET ? { market: { projects: [] } } : {}), // A7: projetos de empresa ganhos
    ...(model.ETHICS ? { ethics: { due: [] } } : {}), // A9: prejuízo público de dilema aceito, a pagar no próximo mês
  };
  // A6: conservação dos prédios, nível com histerese e alertas abertos.
  if (model.CONSERVATION) {
    st.conservation = Sectors.initConservation(snapshot, model);
    st.levels = {};
    st.alertSince = {};
    Sectors.commitMonth(snapshot, st, defaultDecisions(snapshot), model);
  }
  if (model.POPULATION) st.pop = Population.init(snapshot, st, defaultDecisions(snapshot), model); // A8
  return st;
}

const clone = (o) => JSON.parse(JSON.stringify(o));

/** JSON com chaves em ordem: o JSONB do Postgres reordena as chaves, e o selo
 * não pode depender de onde o estado ficou guardado. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v === undefined ? null : v);
}

function programFraction(def, p, m, model) {
  const frac = (e, upTo) => clamp((upTo - p.start - e.lag) / e.ramp, 0, 1);
  return def.effects.map((e) => {
    if (p.stop == null) return frac(e, m);
    return frac(e, p.stop) * (1 - model.PROGRAM_OFF_DECAY) ** (m - p.stop);
  });
}

/**
 * Avança UM mês. Não muda `state` (devolve outro). `decisions` já validadas.
 */
function stepMonth(snapshot, prev, decisions, model = DEFAULT_MODEL) {
  const s = clone(prev);
  const m = s.month + 1;
  s.month = m;
  const pop = snapshot.pop;
  let cashIn = 0;
  let oneOffCost = 0;
  const extra = {};
  const penal = (kind, n = 1) => {
    s.penalties.total += n;
    s.penalties.kinds[kind] = (s.penalties.kinds[kind] || 0) + n;
  };

  // 1) Imprevisto pendente: resolve com a resposta do jogador ou a padrão.
  if (s.pending) {
    const ev = model.EVENTS.find((e) => e.key === s.pending.key);
    const opt = ev.options.find((o) => o.key === decisions.eventChoice) || ev.options[0];
    for (const [k, b] of Object.entries(opt.shock || {})) s.shocks[k] = (s.shocks[k] || 0) + b;
    if (opt.cost) oneOffCost += opt.cost * pop;
    if (opt.cashIn) cashIn += opt.cashIn * pop;
    if (opt.debt) {
      cashIn += opt.debt * pop;
      if (s.debt != null) s.debt += opt.debt * pop;
    }
    if (opt.transfers) s.transferShocks.push({ mult: opt.transfers.mult, until: m + opt.transfers.months - 1 });
    if (opt.gdpShock) s.gdpShocks.push({ perMonth: opt.gdpShock.total / opt.gdpShock.months, until: m + opt.gdpShock.months - 1 });
    for (const [k, v] of Object.entries(opt.baseRaise || {})) s.baseRaise[k] = (s.baseRaise[k] || 0) + v;
    if (opt.ownRevenue) s.ownMult *= 1 + opt.ownRevenue;
    for (const [k, v] of Object.entries(opt.extra || {})) extra[k] = (extra[k] || 0) + v;
    if (opt.penalty) penal("imprevisto", opt.penalty);
    s.events.push({ month: s.pending.month, key: ev.key, choice: opt.key, resolvedAt: m });
    s.pending = null;
  }

  // 2) Programas (e, no 2027.2+, ações de setor): liga/desliga conforme a decisão.
  const defs = model.ACTIONS ? [...model.PROGRAMS, ...model.ACTIONS] : model.PROGRAMS;
  const wanted = new Set([...(decisions.programs || []), ...(decisions.actions || [])]);
  for (const def of defs) {
    const p = s.programs[def.key];
    const on = p && p.stop == null;
    if (wanted.has(def.key) && !on) {
      s.programs[def.key] = { start: m, stop: null };
      if (def.cashIn) cashIn += def.cashIn * pop;
    } else if (!wanted.has(def.key) && on) p.stop = m;
  }
  let progCost = 0;
  let progOwn = 1;
  let progGdp = 0;
  const progCostOf = {};
  for (const def of defs) {
    const p = s.programs[def.key];
    if (!p || p.stop != null) continue;
    const age = m - p.start;
    const c = (age < def.setupMonths ? def.setup / def.setupMonths : 0) + def.upkeep;
    progCost += c;
    progCostOf[def.key] = c;
    if (def.ownRevenue && age >= (def.ownRevenueLag || 0)) progOwn *= 1 + def.ownRevenue;
    if (def.gdp && age >= (def.gdpLag || 0)) progGdp += def.gdp;
  }
  Sectors.stepConservation(s, m, model); // A6 (só modelos com CONSERVATION)
  // A7: projetos de empresa ganhos (fases, arrecadação, infraestrutura, capacitação).
  const mk = model.MARKET && s.market ? Market.stepMarket(snapshot, s, m, model.MARKET) : null;
  // A9: prejuízo público de dilema ético aceito (custo certo, sai do caixa da cidade).
  let ethicsCost = 0;
  if (s.ethics && s.ethics.due && s.ethics.due.length) {
    ethicsCost = s.ethics.due.reduce((acc, d) => acc + (Number(d.cents) || 0), 0) / 100;
    s.ethics.due = [];
  }

  // 3) Receita do mês.
  s.transferShocks = s.transferShocks.filter((t) => t.until >= m);
  const transMult = s.transferShocks.reduce((a, t) => a * t.mult, 1);
  const tax = decisions.taxDelta || 0;
  const own = snapshot.own * s.pibIdx * (1 + (tax / 100) * model.ECONOMY.taxRevenueElasticity) * s.ownMult * progOwn;
  const rec = (own + snapshot.transfers * transMult + snapshot.other) / 12 + cashIn + (mk ? mk.income : 0);

  // 4) Despesa por envelope + gasto extra por habitante (vira estoque).
  let spend = 0;
  const ordinaryRec = rec - cashIn;
  const envSpend = {};
  for (const env of model.ENVELOPES) {
    const k = env.key;
    const money = ((decisions.shares[k] ?? snapshot.base[k].share) / 100) * ordinaryRec;
    const forced = (s.baseRaise[k] || 0) * (snapshot.base[k].annual / 12);
    spend += money + forced;
    envSpend[k] = money + forced;
    const x = (money - snapshot.base[k].annual / 12) / pop + (extra[k] || 0);
    s.hist[k].push(round(x, 6));
  }
  spend += progCost * pop + oneOffCost + ethicsCost + (mk ? mk.infra + mk.training : 0);
  if (extra.obras) spend += extra.obras * pop;

  if (model.LEDGER) {
    postLedger(s, m, {
      income: [
        ["receita.propria", own / 12],
        ["receita.transferencias", (snapshot.transfers * transMult) / 12],
        ["receita.outras", snapshot.other / 12],
        ["receita.extraordinaria", cashIn],
        ...(mk ? [["receita.empresas", mk.income]] : []),
      ],
      expense: [
        ...model.ENVELOPES.map((e) => [`despesa.${e.key}`, envSpend[e.key]]),
        ...defs.filter((d) => progCostOf[d.key] != null)
          .map((d) => [`${d.kind === "action" ? "acao" : "programa"}.${d.key}`, progCostOf[d.key] * pop]),
        ["despesa.imprevistos", oneOffCost],
        ["despesa.obras_extra", extra.obras ? extra.obras * pop : 0],
        ...(mk ? [["mercado.infraestrutura", mk.infra], ["mercado.capacitacao", mk.training]] : []),
        ["etica.prejuizo", ethicsCost],
      ],
    });
  }

  s.cash12.push({ rec, spend });
  if (s.cash12.length > 12) s.cash12.shift();
  // Só o DESVIO do resultado estrutural do retrato mexe na dívida (o superávit
  // real já tem destino fora do jogo: restos a pagar, reservas).
  if (s.debt != null) s.debt = Math.max(0, s.debt + spend - rec + (snapshot.receita - snapshot.despesa) / 12);

  // 5) Economia.
  const lagX = (k, lag) => (s.hist[k].length > lag ? s.hist[k][s.hist[k].length - 1 - lag] : 0);
  s.gdpShocks = s.gdpShocks.filter((g) => g.until >= m);
  const growth = model.ECONOMY.trend
    + model.ECONOMY.perObras * lagX("obras", model.ECONOMY.lag)
    + model.ECONOMY.perEconomia * lagX("economia", model.ECONOMY.lag)
    + model.ECONOMY.perTaxPoint * tax
    + progGdp + (mk ? mk.gdp : 0)
    + s.gdpShocks.reduce((a, g) => a + g.perMonth, 0);
  s.pibIdx *= 1 + growth;
  s.trendIdx *= 1 + model.ECONOMY.trend;

  // 6) Indicadores de serviço.
  const maqLow = (decisions.shares.maquina ?? 0) < snapshot.base.maquina.share * model.LIMITS.maquinaEfficiencyOfBase;
  const stock = (k, lag) => {
    const h = s.hist[k];
    let acc = 0;
    for (let i = 0; i <= h.length - 1 - lag; i++) acc = acc * (1 - model.DEPRECIATION) + h[i];
    return acc;
  };
  const bands = {};
  for (const r of model.RELATIONSHIPS) {
    let b = dimin(stock(r.from, r.lag) / r.perBand);
    if (b > 0 && maqLow) b *= model.LIMITS.maquinaEfficiencyOfBase;
    bands[r.to] = (bands[r.to] || 0) + b;
  }
  // Ações que dependem do hospital rendem menos com ele lotado (lotação do mês anterior).
  const capF = model.SECTORS ? Sectors.capacityFactor(snapshot, s, model) : 1;
  for (const def of defs) {
    const p = s.programs[def.key];
    if (!p) continue;
    const fr = programFraction(def, p, m, model);
    def.effects.forEach((e, i) => { bands[e.to] = (bands[e.to] || 0) + e.bands * fr[i] * (e.capacityBound ? capF : 1); });
  }
  if (mk) {
    for (const [k, pts] of Object.entries(mk.points)) {
      const r = snapshot.indicators[k]?.rule;
      if (!r) continue;
      const dir = snapshot.indicators[k].direction === "lower" ? -1 : 1;
      bands[k] = (bands[k] || 0) + (dir * pts) / (Math.abs(r.green - r.yellow) || 1);
    }
  }
  for (const k of Object.keys(s.shocks)) s.shocks[k] *= 1 - model.SHOCK_DECAY;

  const noiseRand = rngFor(s.seed, m, "noise");
  const keys = Object.keys(snapshot.indicators).sort();
  const gdpGap = s.pibIdx / s.trendIdx;
  for (const k of keys) {
    const i = snapshot.indicators[k];
    const draw = gaussian(noiseRand) * model.NOISE_BANDS; // sempre sorteia: a sequência não depende de quais andam
    if (i.value == null || FISCAL_SIM.includes(k)) continue;
    s.noise[k] = (s.noise[k] || 0) + draw;
    const bw = Math.abs(i.rule.green - i.rule.yellow) || 1;
    const dir = i.direction === "lower" ? -1 : 1;
    let v = saturate(k, i, model, i.value + dir * bw * ((bands[k] || 0) + (s.shocks[k] || 0) + s.noise[k]));
    if (k === "eco.emprego_formal") v *= gdpGap ** model.ECONOMY.employmentFromGdp;
    s.values[k] = round(boundOf(k, i.unit, model, v), 4);
  }

  // 7) Contas (fiscais com regra) e penalidades.
  const rec12 = s.cash12.reduce((a, c) => a + c.rec, 0);
  const sp12 = s.cash12.reduce((a, c) => a + c.spend, 0);
  const annualRec = (rec12 / s.cash12.length) * 12;
  const sv = (k, v) => { if (snapshot.indicators[k]?.value != null) s.values[k] = round(boundOf(k, "pct", model, v), 4); };
  const resultado = ((rec12 - sp12) / rec12) * 100;
  sv("fis.resultado", resultado);
  let payNow = 0;
  let payBase = 0;
  for (const env of model.ENVELOPES) {
    const w = model.PAYROLL_WEIGHT[env.key] || 0;
    payNow += w * (((decisions.shares[env.key] ?? 0) / 100) * ordinaryRec * 12 + (s.baseRaise[env.key] || 0) * snapshot.base[env.key].annual);
    payBase += w * snapshot.base[env.key].annual;
  }
  const pessoal0 = snapshot.indicators["fis.pessoal_rcl"]?.value;
  const pessoal = pessoal0 == null ? null : pessoal0 * (payNow / payBase) / (annualRec / snapshot.receita);
  if (pessoal != null) sv("fis.pessoal_rcl", pessoal);
  const inv0 = snapshot.indicators["fis.investimento_pct"]?.value;
  if (inv0 != null) sv("fis.investimento_pct", inv0 + ((decisions.shares.obras ?? 0) - snapshot.base.obras.share));
  if (s.debt != null) sv("fis.dcl_rcl", (s.debt / annualRec) * 100);

  for (const [k, floor] of Object.entries(model.FLOORS)) {
    if ((decisions.shares[k] ?? 0) < Math.min(floor, snapshot.base[k].share) - 1e-9) penal(`piso_${k}`);
  }
  if (pessoal != null && pessoal > Math.max(model.LIMITS.pessoalRcl, pessoal0 + model.LIMITS.tolerance)) penal("pessoal_rcl");
  const res0 = snapshot.indicators["fis.resultado"]?.value ?? 0;
  if (resultado < Math.min(model.LIMITS.deficitPct, res0 - model.LIMITS.tolerance)) penal("deficit");

  // 8) Sorteio do imprevisto do mês (só semente × mês).
  const evRand = rngFor(s.seed, m, "event");
  if (m < model.months && evRand() < model.EVENT_CHANCE) {
    const total = model.EVENTS.reduce((a, e) => a + e.weight, 0);
    let pick = evRand() * total;
    const ev = model.EVENTS.find((e) => (pick -= e.weight) < 0) || model.EVENTS[model.EVENTS.length - 1];
    s.pending = { key: ev.key, month: m };
  }

  if (model.CONSERVATION) Sectors.commitMonth(snapshot, s, decisions, model); // A6: nível e alertas só mudam no fim do mês
  // A8: população e confiança (fora da nota; suavizadas, depois dos resultados do mês).
  if (model.POPULATION) s.pop = Population.stepMonth(snapshot, s, decisions, model, s.penalties.total - prev.penalties.total);
  // RPG A5 (ampliação do 2027.2): ledger de motivo dos atributos do mandato. Não entra na nota.
  if (model.POPULATION) Attributes.stepLedger(snapshot, prev, s, model);
  s.decisionLog.push({ month: m, ...decisions });
  return s;
}

/**
 * LEDGER PÚBLICO (2027.2+): cada fluxo do mês vira um lançamento em centavos,
 * origem → destino, e o caixa anda EXATAMENTE pela soma deles (inteiros: não
 * há sobra de arredondamento). Guarda os 12 últimos meses e o total por conta.
 */
function postLedger(s, m, { income, expense }) {
  const entries = [];
  let delta = 0;
  for (const [acc, v] of income) {
    const c = Math.round(v * 100);
    if (!c) continue;
    entries.push({ from: acc, to: "caixa", cents: c });
    delta += c;
    s.ledgerTotals[acc] = (s.ledgerTotals[acc] || 0) + c;
  }
  for (const [acc, v] of expense) {
    const c = Math.round(v * 100);
    if (!c) continue;
    entries.push({ from: "caixa", to: acc, cents: c });
    delta -= c;
    s.ledgerTotals[acc] = (s.ledgerTotals[acc] || 0) + c;
  }
  s.cashCents += delta;
  s.ledger.push({ month: m, entries, cash_after_cents: s.cashCents });
  if (s.ledger.length > 12) s.ledger.shift();
}

/** Melhora perto do teto (100%, ou 0 para "menor é melhor") fica cada vez mais
 * difícil: o ganho vira H·(1 − e^(−d/H)), H = distância do retrato ao limite. */
function saturate(key, i, model, v) {
  const b = model.BOUNDS[key] || (i.unit === "pct" ? [0, 100] : [0, Infinity]);
  const limit = i.direction === "lower" ? b[0] : b[1];
  if (!Number.isFinite(limit)) return v;
  const H = Math.abs(limit - i.value);
  const d = (v - i.value) * (i.direction === "lower" ? -1 : 1);
  if (d <= 0 || H <= 0) return v;
  const g = H * (1 - Math.exp(-d / H));
  return i.value + g * (i.direction === "lower" ? -1 : 1);
}

function boundOf(key, unit, model, v) {
  const b = model.BOUNDS[key];
  if (b) return clamp(v, b[0], b[1]);
  if (unit === "pct") return clamp(v, 0, 100);
  return Math.max(0, v);
}

// ─── Pontuação ───────────────────────────────────────────────────────────────
function scoreState(snapshot, state, model = DEFAULT_MODEL) {
  const gdpGap = state.pibIdx / state.trendIdx;
  const pseudo = {
    "sim.pib_crescimento": (gdpGap - 1) * 100,
    "sim.produtividade": (gdpGap ** (1 - model.ECONOMY.employmentFromGdp) - 1) * 100,
  };
  const indicators = {};
  const components = {};
  let wsum = 0;
  let acc = 0;
  for (const [comp, keys] of Object.entries(model.SCORE_MAP)) {
    const imps = [];
    for (const k of keys) {
      let imp;
      if (k in pseudo) {
        imp = clamp(pseudo[k] / model.PSEUDO_BANDS[k], -model.SCORE.maxBands, model.SCORE.maxBands);
      } else {
        const i = snapshot.indicators[k];
        if (!i || i.value == null) continue; // cinza não pontua
        const bw = Math.abs(i.rule.green - i.rule.yellow) || 1;
        const dir = i.direction === "lower" ? -1 : 1;
        imp = clamp((dir * (state.values[k] - i.value)) / bw, -model.SCORE.maxBands, model.SCORE.maxBands);
        if (imp > 0) imp *= model.SCORE.difficulty[i.color] || 1;
      }
      indicators[k] = round(imp, 4);
      imps.push(imp);
    }
    if (!imps.length) { components[comp] = null; continue; }
    const c = imps.reduce((a, v) => a + v, 0) / imps.length;
    components[comp] = round(c, 4);
    wsum += model.SCORE_WEIGHTS[comp];
    acc += model.SCORE_WEIGHTS[comp] * c;
  }
  const gross = wsum ? (acc / wsum) * model.SCORE.scale : 0;
  const penalty = state.penalties.total * model.SCORE.penaltyPerMonth;
  const score = round(gross - penalty, 2);
  const auditHash = crypto.createHash("sha256").update(canonical({
    v: model.VERSION, seed: state.seed, cod: snapshot.cod, month: state.month,
    decisions: state.decisionLog, events: state.events, score,
  })).digest("hex");
  return { score, gross: round(gross, 2), penalty, components, indicators, auditHash };
}

/**
 * Joga `months` meses de uma vez. `plan(state, month)` devolve as decisões
 * (cruas, validadas aqui); sem plano = manter o retrato.
 */
function simulate(snapshot, { seed, plan, months, model = DEFAULT_MODEL } = {}) {
  let state = initState(snapshot, seed, model);
  const total = months ?? model.months;
  for (let m = 1; m <= total; m++) {
    const raw = plan ? plan(state, m) : null;
    const v = validateDecisions(raw, snapshot, state, model);
    if (v.error) return { error: `Mês ${m}: ${v.error}` };
    state = stepMonth(snapshot, state, v.decisions, model);
  }
  return { state, result: scoreState(snapshot, state, model) };
}

/**
 * PROJEÇÃO SEM COMMIT (POST /me/preview): joga `months` meses a partir do
 * estado atual duas vezes, com as decisões de hoje e com as mudanças, e
 * devolve a diferença. Não sorteia imprevisto novo nem ruído (projeção não é
 * resultado, e não pode revelar o futuro da semente).
 * `changes` = { shares?, taxDelta?, programs?, actions? } por cima das atuais.
 */
function project(snapshot, state, current, changes, { months, model = DEFAULT_MODEL, keepStates = false } = {}) {
  const ch = changes || {};
  const violations = [];
  const merged = {
    shares: { ...(current.shares || {}), ...(ch.shares || {}) },
    taxDelta: ch.taxDelta ?? current.taxDelta ?? 0,
    programs: ch.programs ?? current.programs ?? [],
    eventChoice: null,
  };
  if (model.ACTIONS) merged.actions = ch.actions ?? current.actions ?? [];
  else if (Array.isArray(ch.actions) && ch.actions.length) {
    violations.push({ code: "acao_indisponivel_no_modelo", severity: "bloqueia",
      message: `Ações de setor só existem a partir do modelo 2027.2; esta temporada joga o ${model.VERSION}.` });
  }
  const v = validateDecisions(merged, snapshot, state, model);
  if (v.error) return { error: v.error };
  const base = validateDecisions({ ...current, eventChoice: null }, snapshot, state, model);
  const baseD = base.error ? defaultDecisions(snapshot) : base.decisions;

  const pm = Object.freeze({ ...model, EVENT_CHANCE: 0, NOISE_BANDS: 0 });
  const run = (d) => {
    let st = state;
    let minCash = st.cashCents ?? null;
    for (let i = 0; i < months; i++) {
      st = stepMonth(snapshot, st, d, pm);
      if (st.cashCents != null) minCash = Math.min(minCash, st.cashCents);
    }
    return { st, minCash };
  };
  const a = run(baseD);
  const b = run(v.decisions);

  for (const [k, floor] of Object.entries(model.FLOORS)) {
    const min = Math.min(floor, snapshot.base[k].share);
    if ((v.decisions.shares[k] ?? 0) < min - 1e-9) {
      violations.push({ code: `piso_${k}`, severity: "bloqueia", message: `${k} abaixo do piso do jogo (${round(min, 2)}% da receita).` });
    }
  }
  for (const [kind, n] of Object.entries(b.st.penalties.kinds)) {
    const extraN = n - (a.st.penalties.kinds[kind] || 0);
    if (extraN > 0 && !kind.startsWith("piso_")) {
      violations.push({ code: kind, severity: "penaliza", months: extraN, message: `${extraN} mês(es) de penalidade por ${kind} na projeção.` });
    }
  }
  if (b.minCash != null && b.minCash < 0 && (a.minCash == null || b.minCash < a.minCash)) {
    violations.push({ code: "caixa_negativo", severity: "aviso", message: "O caixa acumulado fica negativo na projeção." });
  }

  const deltas = Object.keys(snapshot.indicators).sort()
    .filter((k) => snapshot.indicators[k].value != null)
    .map((k) => {
      const x = a.st.values[k];
      const y = b.st.values[k];
      return { key: k, unit: snapshot.indicators[k].unit, baseline: round(x, 4), scenario: round(y, 4), delta: round(y - x, 4) };
    });
  const sa = scoreState(snapshot, a.st, model);
  const sb = scoreState(snapshot, b.st, model);
  return {
    months,
    month_from: state.month,
    month_to: state.month + months,
    decisions: v.decisions,
    deltas,
    score: { baseline: sa.score, scenario: sb.score, delta: round(sb.score - sa.score, 2) },
    treasury_after_cents: b.st.cashCents ?? null,
    treasury_baseline_cents: a.st.cashCents ?? null,
    violations,
    assumptions: ["sem imprevistos novos", "sem ruído", `modelo ${model.VERSION}`],
    // RPG A6: os dois estados finais, só para quem pede (a rota /me/preview não pede).
    ...(keepStates ? { states: { baseline: a.st, scenario: b.st } } : {}),
  };
}

module.exports = {
  project,
  seedFor, snapshotFromStatus, defaultDecisions, validateDecisions, initState, stepMonth, scoreState, simulate,
  _internal: { fnv1a, mulberry32, dimin },
};
