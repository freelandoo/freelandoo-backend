// src/politics/simulator/sectors.js
// ESTADO DOS SETORES (SectorState) e o mapa de prédios da cidade 3D. Puro.
//
// Fatia A3: só a SAÚDE (hospital piloto) tem estado de verdade. Os outros
// prédios aparecem com `status: "em_breve"` e nível nulo até a fatia A6:
// sem dado, cinza (nada de nível inventado).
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
const READY = Object.freeze(["saude"]);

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

/** Nível 1–5 do hospital pela régua dos indicadores de saúde (nulo sem dado). */
function healthLevel(snapshot, state, model, load) {
  const qs = healthOf(model).metrics
    .map((k) => quality(snapshot.indicators[k], num(state.values?.[k])))
    .filter((q) => q != null);
  if (!qs.length) return null;
  let q = qs.reduce((a, b) => a + b, 0) / qs.length;
  if (load.occupancy != null && load.occupancy > 1) q -= 0.15;
  return clamp(1 + Math.round(4 * clamp(q, 0, 1)), 1, 5);
}

function healthStatus(load, alerts) {
  if (load.beds == null && !alerts.some((a) => a.severity === "critico")) return "sem_dados";
  if (load.occupancy != null && load.occupancy > 1) return "saturado";
  if (alerts.some((a) => a.severity === "critico" || a.severity === "aviso")) return "atencao";
  return "ok";
}

/** As ações do setor, com custo em centavos e se estão ligadas. */
function sectorActions(sector, snapshot, state, decisions, model) {
  const active = new Set(decisions?.actions || []);
  return (model.ACTIONS || []).filter((a) => a.sector === sector).map((a) => ({
    key: a.key, label: a.label,
    cost_initial_cents: cents(a.setup, snapshot.pop),
    cost_recurring_cents: cents(a.upkeep, snapshot.pop),
    setup_months: a.setupMonths,
    lag_months: Math.min(...a.effects.map((e) => e.lag), a.stay ? a.stay.lag : Infinity),
    effects: [
      ...a.effects.map((e) => ({ metric: e.to, bands: e.bands, lag_months: e.lag, ramp_months: e.ramp, capacity_bound: !!e.capacityBound })),
      ...(a.stay ? [{ metric: "sim.permanencia_media", pct: -a.stay.cut * 100, lag_months: a.stay.lag, ramp_months: a.stay.ramp, capacity_bound: false }] : []),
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
  const alerts = healthAlerts(snapshot, state, decisions, model, load);
  const monthlyRevenue = snapshot.receita / 12;
  const share = decisions?.shares?.saude ?? snapshot.base.saude.share;
  const estimated = !model.SECTORS;
  return {
    sector: "saude",
    building: H.building,
    level: healthLevel(snapshot, state, model, load),
    status: healthStatus(load, alerts),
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
      share_pct: round(share, 2), floor_pct: round(Math.min(model.FLOORS.saude, snapshot.base.saude.share), 2),
      monthly_cents: Math.round((share / 100) * monthlyRevenue * 100), base_estimated: !!snapshot.base.saude.estimated,
    },
    actions: sectorActions("saude", snapshot, state, decisions, model),
    actions_available: !!model.ACTIONS,
    alerts,
  };
}

/** Os 15 prédios para GET /me/city. */
function cityBuildings(snapshot, state, decisions, model) {
  const h = healthSector(snapshot, state, decisions, model);
  return BUILDINGS.map((b) => (b.id === "hospital"
    ? { id: b.id, sector: b.sector, level: h.level, status: h.status, alerts: h.alerts }
    : { id: b.id, sector: b.sector, level: null, status: "em_breve", alerts: [] }));
}

module.exports = {
  BUILDINGS, SECTOR_IDS, READY, DISPLAY_DEFAULTS,
  fraction, healthLoad, capacityFactor, healthSector, cityBuildings, healthAlerts, quality, colorOf,
};
