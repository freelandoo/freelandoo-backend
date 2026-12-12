// src/politics/simulator/sectors.js
// ESTADO DOS SETORES (SectorState) e o mapa de prédios da cidade 3D. Puro.
//
// Fatia A3: a SAÚDE (hospital piloto). Fatia A6: os outros 9 setores de
// gestão (escola, bairros, indústria, comércio, prefeitura, transporte,
// segurança, saneamento, rural) com o mesmo esqueleto — métricas da régua,
// verba (envelope), ações, CONSERVAÇÃO do prédio (estimada) e NÍVEL 1–5 com
// histerese guardado no estado (só muda no tique, depois dos resultados).
// O Legislativo é função de contexto (as propostas). A8: a imprensa é função
// de contexto (o jornal) e a praça é o painel da população (nível pela
// popularidade). Fiscalização e residência abrem na A9: até lá `em_breve`.
// Sem dado, cinza (nada de nível inventado).
//
// Saúde:
//   capacidade = leitos de internação (CNES: leitos/mil × população)
//                + atenção básica (cobertura APS × população);
//   demanda    = internações/ano × permanência ÷ 365 (leitos ocupados);
//   lotação    = demanda ÷ leitos. Acima da meta (85%), as ações que dependem
//                do hospital rendem menos: fator = meta ÷ lotação, com piso.
// Internações vêm do SIH quando o retrato tem; senão, população × taxa do
// modelo, marcada "estimado". ICSAP caindo derruba as internações na mesma
// proporção (as evitáveis deixam de chegar ao hospital).

const SOURCES = require("../../utils/politicsCatalog").SOURCES;
const CATALOG = require("../../utils/politicsCatalog").INDICATOR_BY_KEY;

/** Os 15 prédios fixos do contrato e o setor de cada um. */
const BUILDINGS = Object.freeze([
  ["prefeitura", "administracao"], ["hospital", "saude"], ["escola", "educacao"], ["legislativo", "legislativo"],
  ["praca", "lazer"], ["bairros", "habitacao"], ["polo_industrial", "industria"], ["centro_comercial", "comercio"],
  ["imprensa", "imprensa"], ["fiscalizacao", "fiscalizacao"], ["transporte", "transporte"], ["seguranca", "seguranca"],
  ["saneamento", "saneamento"], ["rural", "rural"], ["residencia", "patrimonio"],
].map(([id, sector]) => Object.freeze({ id, sector })));
const SECTOR_IDS = Object.freeze(BUILDINGS.map((b) => b.sector));
/** Setores de gestão (têm métrica, verba, ação e nível). */
const MANAGED = Object.freeze(["saude", "educacao", "habitacao", "industria", "comercio", "administracao", "transporte", "seguranca", "saneamento", "rural"]);
/** Prédios de função de contexto (sem nível próprio). */
const CONTEXT = Object.freeze({
  legislativo: Object.freeze({ kind: "propostas", href: "/politics/simulator/me/proposals" }),
  imprensa: Object.freeze({ kind: "jornal", href: "/politics/simulator/me/news" }), // A8
  fiscalizacao: Object.freeze({ kind: "fiscalizacao", href: "/politics/simulator/me/accountability" }), // A9
  patrimonio: Object.freeze({ kind: "carteira", href: "/politics/simulator/me/wallet" }), // A9 (residência)
});
/** Prédio de contexto que não existe no modelo da sessão (fica `sem_dados`). */
const contextOff = (sector, model) => (sector === "imprensa" && !model.POPULATION) || ((sector === "fiscalizacao" || sector === "patrimonio") && !model.ETHICS);
/** A praça (A8) é o painel da população: sem nível de serviço, nível pela popularidade. */
const READY = Object.freeze([...MANAGED, ...Object.keys(CONTEXT), "lazer"]);
/** Quem abre depois (fatia). Imprensa e fiscalização não ganham poder inventado. */
const LATER = Object.freeze({});
const BUILDING_OF = Object.freeze(Object.fromEntries(BUILDINGS.map((b) => [b.sector, b.id])));

/** Hipóteses de exibição para sessões de modelo sem SECTORS (2027.1): só
 * mostram a lotação; não mexem no motor dessas sessões. */
const DISPLAY_DEFAULTS = Object.freeze({
  saude: Object.freeze({
    building: "hospital", avgStayDays: 5, admissionsPerCapita: 0.055, targetOccupancy: 0.85, minFactor: 0.4,
    metrics: Object.freeze(["sau.disponibilidade", "sau.atencao_basica", "sau.internacoes_evitaveis", "sau.mortalidade_infantil"]),
  }),
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

const healthOf = (model) => model.SECTORS?.saude || DISPLAY_DEFAULTS.saude;
// Exibição dos setores nas sessões de modelo sem eles (2027.1): a mesma
// tabela do 2027.2, só para mostrar a régua (o motor dessas sessões não muda).
const M2_SECTORS = require("./model-2027-2").SECTORS;
const M2_LEVELS = require("./model-2027-2").LEVELS;
const Development = require("./development");
const defOf = (model, sector) => model.SECTORS?.[sector] || M2_SECTORS[sector] || null;
const levelsOf = (model) => model.LEVELS || M2_LEVELS;

/** Fração já em vigor de um efeito com atraso e rampa (decai depois de desligado). */
function fraction(e, p, m, decay) {
  const f = (upTo) => clamp((upTo - p.start - e.lag) / e.ramp, 0, 1);
  return p.stop == null ? f(m) : f(p.stop) * (1 - decay) ** (m - p.stop);
}

/** Capacidade × demanda do hospital no estado atual. */
function healthLoad(snapshot, state, model) {
  const H = healthOf(model);
  const pop = snapshot.pop;
  const raw = snapshot.raw || {};
  const dispo = num(state.values?.["sau.disponibilidade"]);
  const leitosRaw = num(raw["sau.leitos_n"]);
  const beds = dispo != null ? (dispo * pop) / 1000 : leitosRaw;
  const bedsOrigin = dispo != null ? (snapshot.indicators["sau.disponibilidade"] && state.month > 0 ? "simulado" : "oficial") : leitosRaw != null ? "oficial" : null;

  const admRaw = num(raw["sau.internacoes_sus_n"]);
  const admissions0 = admRaw ?? pop * H.admissionsPerCapita;
  const icsap0 = num(snapshot.indicators["sau.internacoes_evitaveis"]?.value);
  const icsapNow = num(state.values?.["sau.internacoes_evitaveis"]);
  const admissions = icsap0 != null && icsapNow != null ? admissions0 * (1 - (icsap0 - icsapNow) / 100) : admissions0;

  let stayCut = 0;
  for (const def of model.ACTIONS || []) {
    const p = state.programs?.[def.key];
    if (def.stay && p) stayCut += def.stay.cut * fraction(def.stay, p, state.month, model.PROGRAM_OFF_DECAY);
  }
  const stay = H.avgStayDays * (1 - stayCut);
  const bedsNeeded = (admissions * stay) / 365;
  const occupancy = beds != null && beds > 0 ? bedsNeeded / beds : null;

  const aps = num(state.values?.["sau.atencao_basica"]);
  return {
    beds, bedsOrigin, bedsPer1000: dispo,
    apsCoveragePct: aps, apsPeople: aps == null ? null : (aps / 100) * pop,
    admissions, admissionsOrigin: admRaw != null ? "oficial" : "estimado",
    avgStayDays: stay, bedsNeeded, occupancy,
    targetOccupancy: H.targetOccupancy,
  };
}

/** Rendimento das ações que dependem do hospital: 1 até a meta de lotação. */
function capacityFactor(snapshot, state, model) {
  const H = healthOf(model);
  const { occupancy } = healthLoad(snapshot, state, model);
  if (occupancy == null || occupancy <= 0) return 1;
  return clamp(H.targetOccupancy / occupancy, H.minFactor, 1);
}

/** Posição de um valor na régua da regra: 0 = fundo do vermelho, 1 = bem verde. */
function quality(i, v) {
  if (v == null || !i?.rule) return null;
  const bw = Math.abs(i.rule.green - i.rule.yellow) || 1;
  const z = ((i.direction === "lower" ? -1 : 1) * (v - i.rule.yellow)) / bw;
  return clamp((z + 1) / 3, 0, 1);
}

function colorOf(i, v) {
  if (v == null || !i?.rule) return "gray";
  const better = (a, b) => (i.direction === "lower" ? a <= b : a >= b);
  if (better(v, i.rule.green)) return "green";
  if (better(v, i.rule.yellow)) return "yellow";
  return "red";
}

function sourceOf(key, snapshot) {
  const m = snapshot.meta?.[key];
  const cat = CATALOG[key];
  const src = cat ? SOURCES[cat.source] : null;
  return { period: m?.year ?? null, source: m?.source ?? (src ? src.name : null) };
}

/** Uma métrica no formato do contrato (origem, unidade, período, fonte). */
function metric(key, snapshot, state) {
  const i = snapshot.indicators[key];
  const cat = CATALOG[key];
  const start = i ? num(i.value) : null;
  const now = i ? num(state.values?.[key]) : null;
  const { period, source } = sourceOf(key, snapshot);
  return {
    key, label: cat?.label || key, unit: i?.unit || cat?.unit || null,
    value: round(now, 2), start: round(start, 2),
    origin: now == null ? null : state.month > 0 ? "simulado" : "oficial",
    color: colorOf(i, now), direction: i?.direction || cat?.direction || null,
    rule: i?.rule || null, period, source,
  };
}

const cents = (perHab, pop) => Math.round(perHab * pop * 100);

/** Alertas do hospital, do mais grave para o mais leve. IDs estáveis. */
function healthAlerts(snapshot, state, decisions, model, load) {
  const out = [];
  const month = state.month;
  const share = decisions?.shares?.saude;
  const floor = Math.min(model.FLOORS.saude, snapshot.base.saude.share);
  if (share != null && share < floor - 1e-9) {
    out.push({ id: "saude.piso", severity: "critico", title: "Abaixo do piso da saúde",
      cause: `Saúde com ${round(share, 1)}% da receita; o piso do jogo é ${round(floor, 1)}%`, deadline_month: month + 1 });
  }
  if (load.occupancy != null && load.occupancy > 1) {
    out.push({ id: "saude.leitos_lotados", severity: "critico", title: "Leitos lotados",
      cause: `Demanda em ${Math.round(load.occupancy * 100)}% da capacidade`, deadline_month: null });
  } else if (load.occupancy != null && load.occupancy > load.targetOccupancy) {
    out.push({ id: "saude.leitos_no_limite", severity: "aviso", title: "Leitos perto do limite",
      cause: `Ocupação de ${Math.round(load.occupancy * 100)}% (meta ${Math.round(load.targetOccupancy * 100)}%)`, deadline_month: null });
  }
  const mi = snapshot.indicators["sau.mortalidade_infantil"];
  const miNow = num(state.values?.["sau.mortalidade_infantil"]);
  if (colorOf(mi, miNow) === "red") {
    out.push({ id: "saude.mortalidade_infantil", severity: "critico", title: "Mortalidade infantil alta",
      cause: `${round(miNow, 1)} por mil nascidos vivos`, deadline_month: null });
  }
  const ab = snapshot.indicators["sau.atencao_basica"];
  const abNow = num(state.values?.["sau.atencao_basica"]);
  const abColor = colorOf(ab, abNow);
  if (abColor === "red" || abColor === "yellow") {
    out.push({ id: "saude.atencao_basica", severity: abColor === "red" ? "critico" : "aviso", title: "Atenção básica baixa",
      cause: `Cobertura de ${round(abNow, 1)}%`, deadline_month: null });
  }
  if (load.beds === 0) {
    out.push({ id: "saude.sem_hospital", severity: "info", title: "Cidade sem leitos de internação",
      cause: "Os pacientes vão para o hospital da cidade vizinha (CNES)", deadline_month: null });
  } else if (load.beds == null) {
    out.push({ id: "saude.sem_dado_leitos", severity: "info", title: "Sem dado de leitos",
      cause: "O CNES não tem leitos desta cidade no retrato", deadline_month: null });
  }
  return out;
}


function healthStatus(load, alerts) {
  if (load.beds == null && !alerts.some((a) => a.severity === "critico")) return "sem_dados";
  if (load.occupancy != null && load.occupancy > 1) return "saturado";
  if (alerts.some((a) => a.severity === "critico" || a.severity === "aviso")) return "atencao";
  return "ok";
}

/** Atraso do primeiro efeito da ação (0 se não tem nenhum). */
function actionLag(a) {
  const lags = [...a.effects.map((e) => e.lag), ...(a.stay ? [a.stay.lag] : []), ...(a.conserve ? [a.conserveLag || 0] : [])];
  return lags.length ? Math.min(...lags) : 0;
}

/** As ações do setor, com custo em centavos e se estão ligadas. */
function sectorActions(sector, snapshot, state, decisions, model) {
  const active = new Set(decisions?.actions || []);
  return (model.ACTIONS || []).filter((a) => a.sector === sector).map((a) => ({
    key: a.key, label: a.label,
    cost_initial_cents: cents(a.setup, snapshot.pop),
    cost_recurring_cents: cents(a.upkeep, snapshot.pop),
    setup_months: a.setupMonths,
    lag_months: actionLag(a),
    effects: [
      ...a.effects.map((e) => ({ metric: e.to, bands: e.bands, lag_months: e.lag, ramp_months: e.ramp, capacity_bound: !!e.capacityBound })),
      ...(a.stay ? [{ metric: "sim.permanencia_media", pct: -a.stay.cut * 100, lag_months: a.stay.lag, ramp_months: a.stay.ramp, capacity_bound: false }] : []),
      ...(a.conserve ? [{ metric: "sim.conservacao", points: a.conserve, lag_months: a.conserveLag || 0, ramp_months: 0, capacity_bound: false }] : []),
      ...(a.ownRevenue ? [{ metric: "fis.receita_propria", pct: a.ownRevenue * 100, lag_months: a.ownRevenueLag || 0, ramp_months: 0, capacity_bound: false }] : []),
      ...(a.gdp ? [{ metric: "sim.pib_crescimento", pct_per_month: a.gdp * 100, lag_months: a.gdpLag || 0, ramp_months: 0, capacity_bound: false }] : []),
    ],
    requires_law: !!a.requiresLaw,
    active: active.has(a.key),
    since_month: state.programs?.[a.key]?.stop == null ? state.programs?.[a.key]?.start ?? null : null,
  }));
}

/** GET /me/sector/saude (sem os campos da sessão). */
function healthSector(snapshot, state, decisions, model) {
  const H = healthOf(model);
  const load = healthLoad(snapshot, state, model);
  const monthlyRevenue = snapshot.receita / 12;
  const share = decisions?.shares?.saude ?? snapshot.base.saude.share;
  const estimated = !model.SECTORS;
  const b = buildingState("saude", snapshot, state, decisions, model);
  return {
    sector: "saude",
    building: H.building,
    level: b.level,
    status: b.status,
    quality: b.quality,
    conservation: conservationView("hospital", snapshot, state, model),
    metrics: H.metrics.map((k) => metric(k, snapshot, state)),
    capacity: {
      beds: round(load.beds, 0), beds_per_1000: round(load.bedsPer1000, 2), origin: load.bedsOrigin,
      aps_coverage_pct: round(load.apsCoveragePct, 1), aps_people: round(load.apsPeople, 0),
      factor: round(capacityFactor(snapshot, state, model), 3),
    },
    demand: {
      admissions_year: round(load.admissions, 0), admissions_origin: load.admissionsOrigin,
      avg_stay_days: round(load.avgStayDays, 2), beds_needed: round(load.bedsNeeded, 0),
      occupancy: round(load.occupancy, 3), target_occupancy: load.targetOccupancy,
      origin: estimated ? "estimado" : "simulado",
    },
    budget: {
      envelope: "saude", base_share_pct: round(snapshot.base.saude.share, 2), shared_with: [],
      share_pct: round(share, 2), floor_pct: round(Math.min(model.FLOORS.saude, snapshot.base.saude.share), 2),
      monthly_cents: Math.round((share / 100) * monthlyRevenue * 100), base_estimated: !!snapshot.base.saude.estimated,
    },
    actions: sectorActions("saude", snapshot, state, decisions, model),
    actions_available: !!model.ACTIONS,
    alerts: b.alerts,
  };
}


// ─── Fatia A6: conservação, nível com histerese, alertas persistentes ────────

/** Conservação inicial (estimada) de cada prédio de gestão. */
function initConservation(snapshot, model) {
  const C = model.CONSERVATION;
  const inv = num(snapshot.indicators["fis.investimento_pct"]?.value);
  const v = inv == null ? C.start : clamp(C.start + C.perInvPoint * (inv - 5), C.min, C.max);
  return Object.fromEntries(MANAGED.map((sec) => [BUILDING_OF[sec], round(v, 2)]));
}

/** Um mês de conservação: cai `decay` e as ações de manutenção ligadas repõem. */
function stepConservation(s, m, model) {
  if (!model.CONSERVATION || !s.conservation) return;
  const add = {};
  for (const def of model.ACTIONS || []) {
    const p = s.programs?.[def.key];
    if (!def.conserve || !p || p.stop != null || m - p.start < (def.conserveLag || 0)) continue;
    add[def.building] = (add[def.building] || 0) + def.conserve;
  }
  for (const b of Object.keys(s.conservation)) {
    s.conservation[b] = round(clamp(s.conservation[b] - model.CONSERVATION.decay + (add[b] || 0), 0, 100), 2);
  }
}

/** Qualidade composta q ∈ [0,1] do prédio (nula sem dado nenhum). */
function sectorQuality(sector, snapshot, state, model) {
  const D = defOf(model, sector);
  const qs = (D?.metrics || []).map((k) => quality(snapshot.indicators[k], num(state.values?.[k]))).filter((q) => q != null);
  const qInd = qs.length ? qs.reduce((a, b) => a + b, 0) / qs.length : null;
  const c = num(state.conservation?.[BUILDING_OF[sector]]);
  const qCons = c == null ? null : c / 100;
  const L = levelsOf(model);
  let q = qInd != null && qCons != null ? L.wIndicators * qInd + (1 - L.wIndicators) * qCons : qInd ?? qCons;
  if (q == null) return null;
  if (sector === "saude") {
    const load = healthLoad(snapshot, state, model);
    if (load.occupancy != null && load.occupancy > 1) q -= L.saturationPenalty;
  }
  return round(clamp(q, 0, 1), 4);
}

/** Nível 1–5 pelos cortes, com histerese em relação ao nível anterior. */
function levelFor(q, prev, L) {
  if (q == null) return null;
  const raw = 1 + L.cuts.filter((c) => q >= c).length;
  if (prev == null) return raw;
  let l = prev;
  if (raw > prev) while (l < 5 && q >= L.cuts[l - 1] + L.hysteresis) l++;
  else if (raw < prev) while (l > 1 && q < L.cuts[l - 2] - L.hysteresis) l--;
  return l;
}

/** Meses de qualidade guardados por prédio (tendência do painel RPG, A3). */
const QUALITY_TRAIL = 4;

const envelopeUsers =(env, model) => MANAGED.filter((sec) => defOf(model, sec)?.envelope === env);

/** Alertas de um setor de gestão (o hospital soma os dele). IDs estáveis. */
function sectorAlerts(sector, snapshot, state, decisions, model) {
  const D = defOf(model, sector);
  const out = [];
  const month = state.month;
  if (sector === "saude") out.push(...healthAlerts(snapshot, state, decisions, model, healthLoad(snapshot, state, model)));
  const env = D?.envelope;
  const floor = model.FLOORS[env];
  const share = decisions?.shares?.[env];
  const base = snapshot.base[env]?.share;
  if (sector !== "saude" && floor != null && share != null && share < Math.min(floor, base) - 1e-9) {
    out.push({ id: `${sector}.piso`, severity: "critico", title: `Abaixo do piso da ${env === "educacao" ? "educação" : env}`,
      cause: `${round(share, 1)}% da receita; o piso do jogo é ${round(Math.min(floor, base), 1)}%`, deadline_month: month + 1 });
  } else if (share != null && base > 0 && share < base * 0.8 - 1e-9 && !(sector === "saude" && floor != null && share < Math.min(floor, base) - 1e-9)) {
    out.push({ id: `${sector}.verba_cortada`, severity: "aviso", title: "Verba bem abaixo do retrato",
      cause: `${round(share, 1)}% da receita contra ${round(base, 1)}% no retrato`, deadline_month: null });
  }
  if (sector !== "saude") {
    for (const k of D?.metrics || []) {
      const i = snapshot.indicators[k];
      const v = num(state.values?.[k]);
      if (colorOf(i, v) === "red") {
        out.push({ id: `${sector}.${k}`, severity: "aviso", title: `${CATALOG[k]?.label || k} no vermelho`,
          cause: `Valor ${round(v, 1)} (verde a partir de ${i.rule.green})`, deadline_month: null });
      }
    }
  }
  const C = model.CONSERVATION;
  const c = num(state.conservation?.[BUILDING_OF[sector]]);
  if (C && c != null && c < C.critical) {
    out.push({ id: `${sector}.deteriorado`, severity: "critico", title: "Prédio e rede deteriorados",
      cause: `Conservação em ${Math.round(c)} de 100: falta manutenção`, deadline_month: null });
  } else if (C && c != null && c < C.low) {
    out.push({ id: `${sector}.conservacao_baixa`, severity: "aviso", title: "Conservação baixa",
      cause: `Conservação em ${Math.round(c)} de 100`, deadline_month: month + Math.ceil((c - C.critical) / C.decay) });
  }
  if (!out.length && sectorQuality(sector, snapshot, state, model) == null) {
    out.push({ id: `${sector}.sem_dados`, severity: "info", title: "Sem dado deste setor",
      cause: "O retrato oficial não traz indicador deste setor para a cidade", deadline_month: null });
  }
  const sev = { critico: 0, aviso: 1, info: 2 };
  return out.sort((a, b) => sev[a.severity] - sev[b.severity] || (a.id < b.id ? -1 : 1));
}

/**
 * Fecha o mês dos prédios (2027.2+, chamado pelo motor no fim de cada passo):
 * grava o nível com histerese e desde quando cada alerta está aberto.
 * Alerta cuja condição melhorou some (resolução automática).
 */
function commitMonth(snapshot, s, decisions, model) {
  if (!model.CONSERVATION) return;
  const levels = s.levels || {};
  const since = s.alertSince || {};
  const next = {};
  // RPG A3 (ampliação do 2027.2 antes de ser jogado): qualidade do fim de cada
  // mês, últimos QUALITY_TRAIL meses, só para a "tendência" do painel. Não entra na nota.
  const trail = s.qualityTrail || {};
  const devRows = [];
  for (const sec of MANAGED) {
    const b = BUILDING_OF[sec];
    const q = sectorQuality(sec, snapshot, s, model);
    trail[b] = [...(trail[b] || []), q].slice(-QUALITY_TRAIL);
    const prev = levels[b]?.level ?? null;
    const lv = levelFor(q, prev, model.LEVELS);
    levels[b] = { level: lv, since: lv === prev ? levels[b]?.since ?? s.month : s.month };
    devRows.push({ building: b, q, trail: trail[b], qLevel: lv });
    for (const a of sectorAlerts(sec, snapshot, s, decisions, model)) {
      const k = `${b}:${a.id}`;
      next[k] = since[k] ?? s.month;
    }
  }
  s.levels = levels;
  s.alertSince = next;
  s.qualityTrail = trail;
  // RPG A4 (ampliação do 2027.2 antes de 31/12/2026): pontos de desenvolvimento
  // por resultado. Não entra na nota nem no nível de qualidade acima.
  Development.commit(s, devRows, model);
}

/** Nível, estado e alertas de um prédio de gestão, como o jogador vê. */
function buildingState(sector, snapshot, state, decisions, model) {
  const b = BUILDING_OF[sector];
  const q = sectorQuality(sector, snapshot, state, model);
  const level = state.levels ? state.levels[b]?.level ?? null : levelFor(q, null, levelsOf(model));
  const alerts = sectorAlerts(sector, snapshot, state, decisions, model).map((a) => ({
    ...a, since_month: state.alertSince?.[`${b}:${a.id}`] ?? null,
  }));
  let status;
  if (sector === "saude") {
    const load = healthLoad(snapshot, state, model);
    status = healthStatus(load, alerts);
  } else if (level == null) status = "sem_dados";
  else status = alerts.some((a) => a.severity === "critico" || a.severity === "aviso") ? "atencao" : "ok";
  return { level, status, quality: q, alerts };
}

function conservationView(building, snapshot, state, model) {
  const v = num(state.conservation?.[building]);
  if (v == null || !model.CONSERVATION) return null;
  const C = model.CONSERVATION;
  return { value: round(v, 1), start: initConservation(snapshot, model)[building], origin: "estimado",
    decay_per_month: C.decay, low: C.low, critical: C.critical };
}

// ─── Bairros sintéticos ──────────────────────────────────────────────────────
// Divisão da cidade em N bairros FICTÍCIOS ("Bairro 1"…), sem nome nem lugar
// real: só para o mapa ter variação. Garantia: a população soma o total e a
// média de cada indicador ponderada pela população é EXATAMENTE a da cidade.
// O desvio de cada bairro é fixo por cidade × temporada (semente), não por mês.
const fnv = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const NB_METRICS = Object.freeze(["san.agua", "san.esgoto", "san.lixo", "ass.pobreza"]);
const NB_DEFAULT = Object.freeze({ perPop: 25000, min: 3, max: 8, spreadBands: 0.6 });

function neighborhoods(snapshot, state, model) {
  const N = model.NEIGHBORHOODS || NB_DEFAULT;
  const pop = Math.round(snapshot.pop);
  const n = clamp(Math.round(pop / N.perPop), N.min, N.max);
  const r = rng(fnv(`${state.seed ?? 0}:${snapshot.cod ?? ""}:bairros`));
  const w = Array.from({ length: n }, () => 0.5 + r());
  const wsum = w.reduce((a, b) => a + b, 0);
  const pops = w.map((x) => Math.floor((x / wsum) * pop));
  pops[n - 1] += pop - pops.reduce((a, b) => a + b, 0);
  const share = pops.map((p) => p / pop);
  const items = pops.map((p, i) => ({ id: `bairro_${i + 1}`, label: `Bairro ${i + 1}`, pop: p, values: {} }));
  const recon = { pop_total: pop, pop_sum: pops.reduce((a, b) => a + b, 0), metrics: {} };
  for (const k of NB_METRICS) {
    const i = snapshot.indicators[k];
    const V = num(state.values?.[k]);
    const dev = Array.from({ length: n }, () => r() * 2 - 1); // sorteia sempre: a sequência não depende de quais existem
    if (!i || V == null) { items.forEach((it) => { it.values[k] = null; }); recon.metrics[k] = null; continue; }
    const bw = Math.abs(i.rule.green - i.rule.yellow) || 1;
    let d = dev.map((x) => x * N.spreadBands * bw);
    const mean = d.reduce((a, x, j) => a + x * share[j], 0);
    d = d.map((x) => x - mean);
    const [lo, hi] = [0, 100];
    let k2 = 1;
    for (const x of d) { if (x > 0) k2 = Math.min(k2, (hi - V) / x); else if (x < 0) k2 = Math.min(k2, (V - lo) / -x); }
    const vals = d.map((x) => V + Math.max(0, k2) * x);
    vals.forEach((v, j) => { items[j].values[k] = round(v, 4); });
    recon.metrics[k] = { city: round(V, 4), weighted_mean: round(vals.reduce((a, v, j) => a + v * share[j], 0), 4) };
  }
  const L = levelsOf(model);
  for (const it of items) {
    const qs = NB_METRICS.map((k) => quality(snapshot.indicators[k], it.values[k])).filter((q) => q != null);
    it.quality = qs.length ? round(qs.reduce((a, b) => a + b, 0) / qs.length, 4) : null;
    it.level = levelFor(it.quality, null, L);
    it.origin = "simulado";
  }
  return { items, reconciliation: recon, note: "Bairros fictícios: divisão sintética que reconcilia com o total da cidade. Não indicam lugar real." };
}

/** Métrica sem régua (contexto): valor do retrato, sem cor. */
function infoMetric(key, snapshot) {
  const cat = CATALOG[key];
  const v = num(snapshot.raw?.[key]);
  const { period, source } = sourceOf(key, snapshot);
  return { key, label: cat?.label || key, unit: cat?.unit || null, value: round(v, 2), origin: v == null ? null : "oficial", color: "gray", period, source };
}

/** GET /me/sector/:sector (sem os campos da sessão). Setor que não abriu = null. */
/** Praça (A8): nível e estado pela popularidade; sem dado (2027.1 ou cidade sem régua) = sem_dados. */
function plazaState(state, model) {
  const p = state.pop?.now?.popularity;
  if (!model.POPULATION || p == null) return { level: null, status: "sem_dados" };
  return { level: levelFor(p / 100, null, levelsOf(model)), status: p < model.POPULATION.lowPopularity ? "atencao" : "ok" };
}

const POP_LABEL = Object.freeze({ popularity: "Popularidade", trust: "Confiança", governability: "Governabilidade",
  business_credibility: "Credibilidade empresarial", efficiency: "Eficiência", reputation: "Reputação histórica" });

/** Painel da população (praça): atributos, alvos e de onde vem cada número. */
function populationPanel(state, model) {
  const pop = state.pop;
  if (!model.POPULATION || !pop) return { available: false, attributes: [], components: [], note: "População e confiança chegam com o modelo 2027.2." };
  const P = model.POPULATION;
  const t = pop.parts || {};
  return {
    available: true,
    attributes: Object.keys(POP_LABEL).map((k) => ({ key: k, label: POP_LABEL[k], value: pop.now?.[k] ?? null, origin: pop.now?.[k] == null ? "sem_dado" : "simulado" })),
    targets: pop.targets || null,
    memory: pop.mem,
    record: pop.record,
    components: [
      { key: "servicos", label: "Serviços", value: t.services == null ? null : round(t.services, 3), origin: t.services == null ? "sem_dado" : "simulado",
        why: `Qualidade média de ${t.services_n ?? 0} setor(es) com dado (peso ${P.popPerQuality} pontos).` },
      { key: "alertas", label: "Alertas abertos", value: t.alerts ?? 0, origin: "simulado", why: `−${P.perAlert} por alerta aberto (até −${P.alertCap}).` },
      { key: "imposto", label: "Imposto", value: t.tax_delta ?? 0, origin: "simulado", why: `−${P.taxUpPerPt} por ponto de aumento (até −${P.taxCap}); corte ajuda ${P.taxDownPerPt} por ponto.` },
      { key: "compromissos", label: "Compromissos", value: t.commitment ?? 0, origin: "simulado", why: "Entregas e leis aprovadas contam a favor; rejeições, contra (confiança)." },
      { key: "fiscal", label: "Penalidades fiscais (12 meses)", value: t.penalties_12m ?? 0, origin: "simulado", why: `−${P.trustPerPenalty} na confiança por penalidade.` },
    ],
    smoothing: { popularity_per_month: P.alphaPop, trust_per_month: P.alphaTrust, memory_decay: P.memDecay, impulse_cap: P.impulseCap, day_cap: P.dayCap },
    note: "População agregada e fictícia: sem pesquisa de opinião real e sem dado pessoal. Ficar sem entrar não pune: os números só andam com a cidade.",
  };
}

function sectorPanel(sector, snapshot, state, decisions, model) {
  if (sector === "lazer") {
    const p = plazaState(state, model);
    return { sector, building: "praca", level: p.level, status: p.status, quality: null, conservation: null,
      population: populationPanel(state, model), metrics: [], info: [], budget: null, actions: [], actions_available: false, alerts: [] };
  }
  if (CONTEXT[sector]) {
    return { sector, building: BUILDING_OF[sector], level: null, status: contextOff(sector, model) ? "sem_dados" : "funcional", quality: null, conservation: null,
      context: CONTEXT[sector], metrics: [], info: [], budget: null, actions: [], actions_available: false, alerts: [] };
  }
  if (!MANAGED.includes(sector)) return null;
  if (sector === "saude") return { ...healthSector(snapshot, state, decisions, model), info: [] };
  const D = defOf(model, sector);
  const b = buildingState(sector, snapshot, state, decisions, model);
  const env = D.envelope;
  const share = decisions?.shares?.[env] ?? snapshot.base[env].share;
  const floor = model.FLOORS[env];
  return {
    sector, building: D.building, level: b.level, status: b.status, quality: b.quality,
    conservation: conservationView(D.building, snapshot, state, model),
    metrics: D.metrics.map((k) => metric(k, snapshot, state)),
    info: (D.info || []).map((k) => infoMetric(k, snapshot)),
    budget: {
      envelope: env, share_pct: round(share, 2), base_share_pct: round(snapshot.base[env].share, 2),
      floor_pct: floor == null ? null : round(Math.min(floor, snapshot.base[env].share), 2),
      monthly_cents: Math.round((share / 100) * (snapshot.receita / 12) * 100), base_estimated: !!snapshot.base[env].estimated,
      shared_with: envelopeUsers(env, model).filter((x) => x !== sector),
    },
    actions: sectorActions(sector, snapshot, state, decisions, model),
    actions_available: !!model.ACTIONS,
    alerts: b.alerts,
    ...(sector === "habitacao" ? { neighborhoods: neighborhoods(snapshot, state, model) } : {}),
  };
}

/** Os 15 prédios para GET /me/city. */
function cityBuildings(snapshot, state, decisions, model) {
  return BUILDINGS.map((b) => {
    if (MANAGED.includes(b.sector)) {
      const x = buildingState(b.sector, snapshot, state, decisions, model);
      return { id: b.id, sector: b.sector, level: x.level, status: x.status, alerts: x.alerts };
    }
    if (b.sector === "lazer") return { id: b.id, sector: b.sector, ...plazaState(state, model), alerts: [] };
    if (CONTEXT[b.sector]) {
      return { id: b.id, sector: b.sector, level: null, status: contextOff(b.sector, model) ? "sem_dados" : "funcional", alerts: [] };
    }
    return { id: b.id, sector: b.sector, level: null, status: "em_breve", opens_in: LATER[b.sector] || null, alerts: [] };
  });
}

module.exports = {
  BUILDINGS, SECTOR_IDS, MANAGED, CONTEXT, READY, LATER, BUILDING_OF, DISPLAY_DEFAULTS,
  fraction, healthLoad, capacityFactor, healthSector, cityBuildings, healthAlerts, quality, colorOf,
  initConservation, stepConservation, sectorQuality, levelFor, sectorAlerts, commitMonth, buildingState,
  neighborhoods, sectorPanel, plazaState, populationPanel, QUALITY_TRAIL,
};
