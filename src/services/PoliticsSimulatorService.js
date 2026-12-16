// src/services/PoliticsSimulatorService.js
// Simulador de Governo — a temporada do jogador (mig 751).
//
// O motor (`politics/simulator/engine.js`) é puro; aqui fica só o que toca o
// banco: inscrever, alcançar o mês da temporada e guardar decisões.
// O TIQUE DA MEIA-NOITE (fatia A5) é quem anda o jogo: por sessão, congela e
// vota o protocolado até ontem, executa, avança a economia até o mês-alvo e
// anota os alertas; depois o ranking e a publicação. Lote do dia em
// tb_pol_sim_tick_run (mig 755) com lease. LER não mexe em nada: enquanto o
// tique não passou pela sessão, as leituras mostram `pending_results: true`.
// ESCREVER (inscrever, decidir, propor, protocolar) roda antes o mesmo passo
// idempotente, para a ação cair no dia certo sem corrida.

const pool = require("../databases");
const PoliticsStorage = require("../storages/PoliticsStorage");
const SimStorage = require("../storages/PoliticsSimStorage");
const PoliticsService = require("./PoliticsService");
const Engine = require("../politics/simulator/engine");
const Rules = require("../politics/simulator/rules");
const Sectors = require("../politics/simulator/sectors");
const Legis = require("../politics/simulator/legislative");
const Market = require("../politics/simulator/market");
const Population = require("../politics/simulator/population");
const Press = require("../politics/simulator/press");
const Ethics = require("../politics/simulator/ethics");
const Career = require("../politics/simulator/career");
const Regional = require("../politics/simulator/regional");
const Invariants = require("../politics/simulator/invariants");
const RpgHud = require("../politics/simulator/hud");
const WorldEvents = require("../politics/simulator/worldEvents");
const SectorSummary = require("../politics/simulator/sectorSummary");
const Attributes = require("../politics/simulator/attributes");
const ProposalUi = require("../politics/simulator/proposalUi");
const Development = require("../politics/simulator/development");
const Wardrobe = require("../politics/simulator/wardrobe");
const siconfi = require("../integrations/politics/siconfi");
const { seasonOf, targetMonth, localDayIndex, localParts, localMidnight } = require("../politics/simulator/season");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PoliticsSimulatorService");

const UFS = new Set("AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" "));
const SEASON_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const RANK_CACHE_MS = 60_000;
const TICK_LEASE_S = 180;
const TICK_DEADLINE_H = 2; // prazo de processamento: 02:00 de São Paulo
// A12: sessões processadas ao mesmo tempo no lote (o pool do banco tem 25; sobra para as rotas).
const TICK_CONCURRENCY = Math.max(1, Math.min(8, Number.parseInt(process.env.POLITICS_SIM_TICK_CONCURRENCY || "4", 10) || 4));
const TICK_OWNER = `${process.env.RAILWAY_REPLICA_ID || require("node:os").hostname()}:${process.pid}`;
const rankCache = new Map(); // chave da consulta → { at, rows }
const ENTE_STALE_MS = 30 * 86_400_000; // retrato estadual/federal: SICONFI do ente, revisto a cada 30 dias
const ENTE_RETRY_MS = 3_600_000;       // falhou: tenta de novo depois de 1 h
const enteInflight = new Map();        // cod → Promise (uma busca por ente de cada vez)
const ROLE_RE = /^(prefeito|governador|presidente)$/;
// A12: link de imagem que sai em rota pública só http(s) ou caminho do próprio site (nunca javascript:/data:).
const safeUrl = (u) => (typeof u === "string" && /^(https?:\/\/|\/(?!\/))[^\s"'<>]*$/i.test(u) ? u : null);

/** O cargo da sessão (A11): esfera, casa legislativa, tributo e o ente governado. */
function officeOf(s) {
  const role = s.role || "prefeito";
  const ente = role === "prefeito"
    ? { cod: s.cod_municipio, uf: s.snapshot.uf, nome: s.snapshot.nome, esfera: "M" }
    : Regional.enteOf(s.cod_ente);
  return Regional.officeOf(role, ente);
}

/** Matriz pública de competências por cargo (o que cada esfera NÃO decide, com rótulo). */
function competences(model) {
  const label = (list, key) => { const x = (list || []).find((i) => i.key === key); return (x && (x.label || x.name)) || key; };
  const areas = Object.fromEntries(require("../politics/simulator/contracts").LEVELS.map((l) => [l.key, l.competences]));
  return Regional.ROLE_ORDER.map((role) => {
    const o = Regional.officeOf(role, role === "governador" ? Regional.UF_BY_SIGLA.get("SP") : role === "presidente" ? Regional.UNIAO : null);
    return {
      role, label: o.label, esfera: o.esfera, areas: areas[role] || [],
      casa: role === "governador" ? "Assembleia Legislativa do estado (no DF, Câmara Legislativa)" : o.casa,
      ato: o.ato.label, tributo: o.tributo.label, market: o.market, restricoes: o.restricoes,
      forbidden_actions: o.forbidden.actions.map((k) => ({ key: k, label: label(model.ACTIONS, k) })),
      forbidden_programs: o.forbidden.programs.map((k) => ({ key: k, label: label(model.PROGRAMS, k) })),
      ...(role === "governador" ? { df: "O DF acumula as competências de estado e de município (CF art. 32 §1º): nada bloqueado; tributo ICMS, IPVA, ISS e IPTU." } : {}),
    };
  });
}

const enteView = (e) => e && ({ cod: e.cod, uf: e.uf, nome: e.nome, label: Regional.enteName(e), esfera: e.esfera });

const officeView = (o) => ({ role: o.role, label: o.label, esfera: o.esfera, ente: o.ente, casa: o.casa, autor: o.cargo,
  ato: o.ato.label, tributo: o.tributo.label, market: o.market, restricoes: o.restricoes, selo: Regional.SELO });

/** Valida os filtros do ranking. Devolve { error } ou a consulta normalizada. */
function rankingQuery(q = {}, currentSeasonId) {
  const scope = q.scope || "nacional";
  if (!["nacional", "uf", "cidade"].includes(scope)) return { error: "scope inválido (nacional, uf ou cidade).", statusCode: 400 };
  const season = q.season || currentSeasonId;
  if (!SEASON_RE.test(season)) return { error: "season inválida (AAAA-MM).", statusCode: 400 };
  let uf = null;
  let cod = null;
  if (scope === "uf") {
    uf = String(q.uf || "").toUpperCase();
    if (!UFS.has(uf)) return { error: "uf inválida.", statusCode: 400 };
  }
  if (scope === "cidade") {
    cod = Number(q.ibge);
    if (!Number.isInteger(cod) || cod < 1000000 || cod > 9999999) return { error: "ibge inválido (7 dígitos).", statusCode: 400 };
  }
  const role = q.role == null || q.role === "" ? "prefeito" : String(q.role);
  if (!ROLE_RE.test(role)) return { error: "role inválido (prefeito, governador ou presidente).", statusCode: 400 };
  const limit = Math.min(100, Math.max(1, Number.parseInt(q.limit, 10) || 50));
  const page = Math.min(1000, Math.max(1, Number.parseInt(q.page, 10) || 1));
  return { scope, season, uf, cod, role, limit, page, offset: (page - 1) * limit };
}

/** O modelo congelado da sessão (rulesVersion da temporada em que ela nasceu). */
function modelOf(session) {
  return Rules.modelFor(session.model_version);
}

/** O que o motor recebe ao jogar um mês: as decisões guardadas, menos a
 * resposta de imprevisto que não é mais do imprevisto pendente. */
function decisionsFor(session, state) {
  const d = { ...session.decisions };
  if (!state.pending || d.eventChoice == null) d.eventChoice = null;
  const v = Engine.validateDecisions(d, session.snapshot, state, modelOf(session));
  return v.error ? Engine.defaultDecisions(session.snapshot) : v.decisions;
}

/** Leva a sessão (já travada) até `target`. Devolve a sessão atualizada. */
function advance(session, target) {
  let state = session.state;
  let decisions = session.decisions;
  const model = modelOf(session);
  while (state.month < target) {
    const d = decisionsFor({ ...session, decisions }, state);
    const hadPending = !!state.pending;
    state = Engine.stepMonth(session.snapshot, state, d, model);
    // A resposta vale para UM imprevisto: depois de resolvido, sai.
    if (hadPending && decisions.eventChoice != null) decisions = { ...decisions, eventChoice: null };
  }
  return { ...session, state, decisions, month: state.month };
}

/**
 * Proposta como a API devolve (a revisão mais nova é o documento vigente).
 * `ui` (RPG A6) = { effects, effects_months, approval_chance, implementation_months, result }.
 */
function proposalView(p, ui = null) {
  const rev = p.revisions[p.revisions.length - 1] || null;
  return {
    id: p.id, number: p.number, code: p.code, kind: p.kind, sector: p.sector, status: p.status, changes: p.changes,
    document: rev ? rev.document : null, document_hash: rev ? rev.hash : null, revision: rev ? rev.revision : 0,
    revisions: p.revisions.map((r) => ({ revision: r.revision, hash: r.hash, at: r.at })),
    amendment: p.amendment, opinion: p.opinion, trail: p.trail,
    cost_initial_cents: Number(p.cost_initial_cents), cost_monthly_cents: Number(p.cost_monthly_cents),
    created_month: p.created_month, executed_month: p.executed_month,
    submitted_at: p.submitted_at, voted_at: p.voted_at, created_at: p.created_at,
    ...(ui || {}),
  };
}

/** RPG A6: até quantas propostas abertas por resposta ganham projeção e chance (o resto vem null). */
const UI_PROJECT_MAX = 8;

function seasonDates(season) {
  return { startsAt: new Date(season.starts_at), endsAt: new Date(season.ends_at) };
}

/** Soma as contagens desta passada às já gravadas no lote do dia. */
function mergeCounts(prev = {}, add = {}) {
  const out = { ...prev };
  for (const k of ["advanced", "closed", "touched", "voted", "locked", "failed", "resolved", "seasons_closed"]) out[k] = (Number(prev[k]) || 0) + (Number(add[k]) || 0);
  out.passes = (Number(prev.passes) || 0) + 1;
  return out;
}

/** Dia civil de São Paulo ("AAAA-MM-DD") e a meia-noite que o abriu (corte do protocolo). */
function tickDay(now) {
  const p = localParts(now);
  const date = `${p.y}-${String(p.m + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
  return { date, cutoff: localMidnight(p.y, p.m, p.d) };
}

/** Alertas do dia (aviso/crítico), um por prédio + id. */
function tickAlerts(s) {
  const out = [];
  for (const b of Sectors.cityBuildings(s.snapshot, s.state, s.decisions, modelOf(s))) {
    for (const a of b.alerts || []) if (a.severity !== "info") out.push({ building: b.id, id: a.id, severity: a.severity, title: a.title });
  }
  return out;
}

/** Alertas abertos com o "desde" e a causa (A8: base das reclamações). Só os já gravados pelo tique (com since_month). */
function openAlerts(s) {
  const out = [];
  for (const b of Sectors.cityBuildings(s.snapshot, s.state, s.decisions, modelOf(s))) {
    for (const a of b.alerts || []) {
      if (a.severity === "info" || a.since_month == null) continue;
      out.push({ building: b.id, id: a.id, severity: a.severity, title: a.title, cause: a.cause || null, since_month: a.since_month });
    }
  }
  return out;
}

/** Evento como a API devolve. */
function eventView(e) {
  return {
    id: String(e.id), key: e.dedup_key, kind: e.kind, sector: e.sector, building: e.building, priority: e.priority,
    title: e.title, cause: e.cause, status: e.status, month: e.month, date: e.tick_date,
    resolved_month: e.resolved_month ?? null, resolved_date: e.resolved_date ?? null,
    facts: e.facts, resolve_when: e.resolve_when ?? null, source: e.source ?? null, effects: e.effects ?? null, selo: Press.SELO,
  };
}

/** A9: dilema na API. O sorteio da auditoria nunca sai daqui. */
function dilemmaView(d) {
  return {
    id: String(d.id), key: d.dkey, template: d.template, sector: d.sector, building: d.building, status: d.status,
    month: d.month, deadline_month: d.deadline_month, offer: d.offer, effects: d.effects ?? null,
    answered_month: d.answered_month ?? null, answered_at: d.answered_at ?? null, selo: Ethics.SELO,
  };
}

/** A9: registro de responsabilização na API (sem o sorteio). */
function accountabilityView(a) {
  return {
    id: String(a.id), season_id: a.season_id, dilemma_id: a.dilemma_id, status: a.status,
    benefit_cents: Number(a.benefit_cents), public_cost_cents: Number(a.public_cost_cents), probability: a.probability,
    accepted_month: a.accepted_month, audit_month: a.audit_month, sanctions: a.sanctions ?? null,
    resolved_month: a.resolved_month ?? null, resolved_at: a.resolved_at ?? null, selo: Ethics.SELO,
  };
}

const walletEntryView = (e) => ({ id: e.id, kind: e.kind, class: e.class, cents: Number(e.cents), month: e.month, season_id: e.season_id, meta: e.meta, created_at: e.created_at });

/** Regras públicas da fiscalização (transparentes, sem estratégia de impunidade). */
function ethicsRules(E) {
  return {
    selo: Ethics.SELO, disclaimer: Ethics.DISCLAIMER,
    detection: { base: E.detectBase, per_prior_accept: E.detectPerPrior, max: E.detectMax, audit_lag_months: [E.auditLagMin, E.auditLagMax] },
    sanctions: { restitution: "o benefício irregular inteiro", fine_mult: E.fineMult, fine_from: "patrimônio legítimo, até zerar (o resto fica pendente)", ineligible_seasons: E.ineligibleSeasons, trust: -E.detectTrust, popularity: -E.detectPop },
    irregular: "congelado: não se gasta, não entra em ranking, não vira legítimo; o registro nunca é apagado pelo fim da temporada",
    public_cost: `custo certo para a cidade = ${E.publicCostMult} × o benefício, pago no mês seguinte`,
    refuse: "recusar (ou deixar o prazo vencer) preserva a verba da cidade",
  };
}

/** Quantos bairros sintéticos a cidade tem (para o morador fictício do jornal). */
function neighborhoodCount(snapshot, model) {
  const N = model.NEIGHBORHOODS;
  if (!N) return 3;
  return Math.min(N.max, Math.max(N.min, Math.round((Number(snapshot.pop) || 0) / N.perPop)));
}

const NEWS_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Situação da janela de um projeto agora. */
function windowOf(p, now) {
  const status = now < new Date(p.opens_at) ? "em_breve" : now < new Date(p.closes_at) && p.status === "open" ? "aberta" : "encerrada";
  return { opens_at: p.opens_at, closes_at: p.closes_at, status };
}

/** Candidatura como a API devolve (só do próprio jogador). */
function bidView(b) {
  return {
    id: String(b.id), project_id: String(b.project_id), status: b.status, offer: b.offer, revision: b.revision,
    evaluation: b.evaluation, feedback: b.feedback, invited: b.invited, requires_law: b.requires_law,
    slot: b.slot ?? null, reason: b.reason ?? null, submitted_at: b.submitted_at, resolved_at: b.resolved_at ?? null,
    applied_month: b.applied_month ?? null,
  };
}

/** Oferta vazia (o que a empresa vê sem pacote): base do convite e da compatibilidade exibida. */
const BASE_OFFER = Object.freeze({ infra_cents: 0, training_monthly_cents: 0, iss_cut_pts: 0, iptu_years: 0, land: false, local_hiring_pct: 0 });

function view(season, session, now) {
  const model = modelOf(session);
  const result = Engine.scoreState(session.snapshot, session.state, model);
  const pending = session.state.pending
    ? { ...session.state.pending, options: model.EVENTS.find((e) => e.key === session.state.pending.key).options.map((o) => o.key) }
    : null;
  return {
    season: { id: season.id, starts_at: season.starts_at, ends_at: season.ends_at, model_version: season.model_version },
    session: {
      id: session.id,
      cod_municipio: session.cod_municipio,
      municipio: { nome: session.snapshot.nome, uf: session.snapshot.uf },
      role: session.role || "prefeito",
      office: officeView(officeOf(session)),
      month: session.state.month,
      target_month: targetMonth(seasonDates(season), now, model.months),
      months: model.months,
      model_version: session.model_version,
      budget: session.snapshot.base,
      decisions: session.decisions,
      indicators: Object.entries(session.snapshot.indicators).map(([key, i]) => ({
        key, start: i.value, now: session.state.values[key], color: i.color, direction: i.direction, rule: i.rule,
      })),
      programs: session.state.programs,
      pending_event: pending,
      events: session.state.events,
      pending_results: !!session.pending_results,
      last_tick: session.last_tick || null,
      penalties: session.state.penalties,
      economy: { pib_index: session.state.pibIdx, trend_index: session.state.trendIdx },
      result,
    },
  };
}

/** O mercado na tabela pública do modelo (A7): setores, tipos, catálogo fictício e regras legais. */
/** Parâmetros da carreira: a carreira é do USUÁRIO, então vale a do modelo atual. */
function careerModel() {
  return Rules.modelFor(Rules.CURRENT).CAREER;
}

const xpView = (e) => ({ id: e.id, kind: e.kind, code: e.code, xp: e.xp, season_id: e.season_id, month: e.month, label: e.meta?.label || null, meta: e.meta, created_at: e.created_at });
const promoView = (p) => p && ({ id: p.id, season_id: p.season_id, for_season: p.for_season, category: p.category, status: p.status,
  position: p.position, score: p.score, skipped_ineligible: p.skipped_ineligible, rule: p.rule, note: p.note, created_at: p.created_at });

function marketModel(model) {
  if (!model.MARKET) return null;
  return {
    sectors: Market.SECTORS.map((k) => ({ key: k, label: Market.SECTOR_LABEL[k] })),
    factors: Market.FACTORS,
    types: Market.TYPES.map((t) => ({ key: t.key, label: t.label, sector: t.sector, building: t.building, capex_mi: t.capex, eliminatory: t.elim,
      weights: t.weights, min_score: t.minScore, slots: t.slots, months: { licenciamento: t.months[0], obra: t.months[1], rampa: t.months[2] }, needs_land: t.needsLand })),
    companies: Market.CATALOG,
    legal: model.MARKET.legal,
    limits: { max_open_bids: model.MARKET.maxOpenBids, max_revisions: model.MARKET.maxRevisions },
    score: { w_fit: model.MARKET.wFit, net_ref_capex_pct: model.MARKET.netRefCapexPct, invite_bonus: model.MARKET.inviteBonus, renuncia_max_pct_own: model.MARKET.renunciaMaxPctOwn },
    note: "Empresas e projetos fictícios, gerados por modelo + semente. Nenhuma marca real, nenhum investimento real.",
  };
}

class PoliticsSimulatorService {
  /** A tabela pública do modelo (o jogador vê de onde sai cada número). */
  static model() {
    const { VERSION, ENVELOPES, FLOORS, LIMITS, RELATIONSHIPS, ECONOMY, PROGRAMS, EVENTS, SCORE_MAP, SCORE_WEIGHTS, SCORE, calibrationNotes, ACTIONS, SECTORS, LEGISLATIVE } = Rules.modelFor(Rules.CURRENT);
    return { version: VERSION, envelopes: ENVELOPES, floors: FLOORS, limits: LIMITS, relationships: RELATIONSHIPS, economy: ECONOMY,
      programs: PROGRAMS, events: EVENTS, score_map: SCORE_MAP, score_weights: SCORE_WEIGHTS, score: SCORE, calibration_notes: calibrationNotes,
      actions: ACTIONS || [], sectors: SECTORS || {}, legislative: LEGISLATIVE || null, market: marketModel(Rules.modelFor(Rules.CURRENT)),
      population: Rules.modelFor(Rules.CURRENT).POPULATION || null,
      ethics: Rules.modelFor(Rules.CURRENT).ETHICS ? { ...Rules.modelFor(Rules.CURRENT).ETHICS, templates: Ethics.TEMPLATES, options: Ethics.OPTIONS,
        cosmetics: Ethics.COSMETICS, rules: ethicsRules(Rules.modelFor(Rules.CURRENT).ETHICS) } : null,
      career: Rules.modelFor(Rules.CURRENT).CAREER ? { ...Rules.modelFor(Rules.CURRENT).CAREER, rules: Career.rules(Rules.modelFor(Rules.CURRENT).CAREER) } : null,
      regional: { ...Regional.rules(), competences: competences(Rules.modelFor(Rules.CURRENT)) } };
  }

  static async enroll(user, body = {}, { now = new Date() } = {}) {
    if (body instanceof Date || (body && body.now && !("role" in body))) { now = body.now || body; body = {}; }
    return runWithLogs(log, "enroll", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const existing = await SimStorage.getSession(pool, season.id, user.id_user);
      if (existing) return this.me(user, { now });

      const asked = body && body.role != null ? String(body.role) : null;
      if (asked != null && !ROLE_RE.test(asked)) return { error: "role inválido (prefeito, governador ou presidente).", statusCode: 400, code: "role_invalido" };
      const rf = await this._roleOf(pool, season, user.id_user);
      const role = asked || rf.role;
      if (!rf.available.includes(role)) return { error: `O cargo ${role} não está disponível para você nesta temporada.`, statusCode: 403, code: "cargo_indisponivel", available: rf.available };
      if (role !== "prefeito") return this._enrollOffice(user, season, role, rf, now);

      const { residence } = await PoliticsStorage.cityOfUser(pool, user.id_user);
      if (!residence) {
        return { error: "Informe Estado e Município no Editar perfil para jogar na sua cidade.", statusCode: 409, code: "sem_cidade" };
      }
      const status = await PoliticsService.getMunicipio(residence.cod_municipio);
      if (status.error) return status;
      const model = Rules.modelFor(season.model_version);
      const snapshot = Engine.snapshotFromStatus(status, model);
      if (snapshot.error) return { error: snapshot.error, statusCode: 422, code: snapshot.code };

      const seed = Engine.seedFor(season.id, snapshot.cod);
      const state = Engine.initState(snapshot, seed, model);
      await SimStorage.insertSession(pool, {
        seasonId: season.id, idUser: user.id_user, cod: snapshot.cod, seed, modelVersion: season.model_version,
        snapshot, state, decisions: Engine.defaultDecisions(snapshot), month: 0,
      });
      await this._withSession(season, user.id_user, now, (x) => x, { write: true });
      return this.me(user, { now });
    });
  }

  /** A sessão do jogador na temporada atual, já no mês-alvo. */
  static async me(user, { now = new Date() } = {}) {
    return runWithLogs(log, "me", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const session = await this._withSession(season, user.id_user, now, (s) => s);
      if (!session) {
        const { residence } = await PoliticsStorage.cityOfUser(pool, user.id_user);
        const rf = await this._roleOf(pool, season, user.id_user);
        return { season, session: null, can_enroll: !!residence || rf.role !== "prefeito", starting_municipio: residence,
          role: { default: rf.role, available: rf.available, granted: rf.granted, ente: rf.ente } };
      }
      return view(season, session, now);
    });
  }

  /** Decisões que valem a partir do próximo mês. */
  static async decide(user, body, { now = new Date() } = {}) {
    return runWithLogs(log, "decide", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let invalid = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        if (s.state.month >= modelOf(s).months) { invalid = { error: "A temporada já terminou para esta cidade.", statusCode: 409 }; return s; }
        const legis = !!modelOf(s).LEGISLATIVE;
        const v = Engine.validateDecisions(legis ? { ...s.decisions, ...body } : body, s.snapshot, s.state, modelOf(s));
        if (v.error) { invalid = { error: v.error, statusCode: 400 }; return s; }
        // 2027.2+: orçamento, imposto, programa e ação só mudam pelo Legislativo (A4);
        // aqui fica só a resposta ao imprevisto, que é instantânea.
        const core = (d) => Legis.canonical({ shares: d.shares, taxDelta: d.taxDelta, programs: d.programs, actions: d.actions || [] });
        if (legis && core(v.decisions) !== core(s.decisions)) {
          invalid = { error: "Nesta temporada orçamento, imposto, programas e ações passam pelo Legislativo: use POST /me/proposals.", statusCode: 409, code: "exige_proposta" };
          return s;
        }
        await SimStorage.saveDecisions(client, s.id, v.decisions);
        return { ...s, decisions: v.decisions };
      }, { write: true });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      if (invalid) return invalid;
      return view(season, session, now);
    });
  }

  /**
   * O TIQUE DA MEIA-NOITE (fatia A5). Roda a cada 10 min; o lote é por dia de
   * São Paulo (`tb_pol_sim_tick_run`, chave única temporada × dia) e só uma
   * instância o processa por vez (lease na própria linha; vencido, outra
   * retoma). Fases: `sessoes` (por sessão, uma transação: congelar → votar →
   * executar → economia → alertas; as das temporadas encerradas fecham
   * primeiro) → `ranking` → `publicado`. Sessão que falha ou está ocupada
   * fica para a próxima passada e o lote não publica até ela passar (não
   * inventa resultado). Repetir o tique não refaz nada: o passo é idempotente
   * pelo estado (mês alcançado, proposta já votada).
   */
  static async tick({ now = new Date(), limit = 200, budgetMs = 60_000, owner = TICK_OWNER } = {}) {
    const out = { advanced: 0, closed: 0, touched: 0, voted: 0, locked: 0, failed: 0, resolved: 0, busy: false, published: false, pending: true };
    let run = null;
    try {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const day = tickDay(now);
      run = await SimStorage.acquireTickRun(pool, { seasonId: season.id, tickDate: day.date, owner, leaseSeconds: TICK_LEASE_S });
      if (!run) { out.busy = true; return out; }
      const months = Rules.modelFor(season.model_version).months;
      const target = targetMonth(seasonDates(season), now, months);
      // A7: o mercado resolve ANTES das sessões (o ganho entra no passo desta mesma noite).
      await this._ensureMarket(pool, season);
      out.resolved = await this._resolveMarket(now);
      const skip = [];
      const t0 = Date.now();
      let more = true;
      while (more && Date.now() - t0 <= budgetMs) {
        const ids = await SimStorage.dueSessionIds(pool, {
          seasonId: season.id, target, months, limit, queued: Legis.QUEUED, cutoff: day.cutoff, skip,
        });
        if (!ids.length) { more = false; break; }
        // A12: algumas sessões ao mesmo tempo (cada uma na própria transação e
        // com a linha travada; sessões não dividem estado). Carga medida em
        // `scripts/politics-sim-load.js`.
        let next = 0;
        const worker = async () => {
          while (next < ids.length && Date.now() - t0 <= budgetMs) {
            const id = ids[next++];
            const res = await this._processById(id, season.id, target, now);
            if (res.kind === "locked" || res.kind === "failed") skip.push(id);
            out[res.kind] += 1;
            out.voted += res.voted || 0;
          }
        };
        await Promise.all(Array.from({ length: Math.min(TICK_CONCURRENCY, ids.length) }, worker));
        const ok = await SimStorage.touchTickRun(pool, run.id, owner, { leaseSeconds: TICK_LEASE_S, counts: mergeCounts(run.counts, out) });
        if (!ok) { out.busy = true; return out; } // outra instância assumiu
      }
      const pending = more || skip.length > 0;
      out.pending = pending; // PF5b: o relógio diário tenta de novo em 10 min só se sobrou sessão
      if (!pending && run.status !== "done") {
        await SimStorage.touchTickRun(pool, run.id, owner, { leaseSeconds: TICK_LEASE_S, phase: "ranking", counts: mergeCounts(run.counts, out) });
        rankCache.clear();
        // A10: temporadas encerradas → ranking congelado, conquistas de colocação e promoção.
        out.seasons_closed = (await this._closeSeasons(now)).length;
        await SimStorage.touchTickRun(pool, run.id, owner, { leaseSeconds: TICK_LEASE_S, phase: "publicado", status: "done", counts: mergeCounts(run.counts, out) });
        out.published = true;
      }
      if (out.advanced || out.closed || out.voted || out.failed || out.resolved || out.published) log.info("tick.run", { season: season.id, date: day.date, target, ...out });
      return out;
    } catch (e) {
      log.error("tick.fail", { error: e.message });
      if (run) await SimStorage.touchTickRun(pool, run.id, owner, { leaseSeconds: TICK_LEASE_S, error: e.message.slice(0, 500) }).catch(() => {});
      return out;
    } finally {
      if (run && !out.busy) await SimStorage.touchTickRun(pool, run.id, owner, { leaseSeconds: TICK_LEASE_S, release: true }).catch(() => {});
    }
  }

  /** Uma sessão do lote, na sua própria transação. */
  static async _processById(id, currentSeasonId, target, now) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const s = await SimStorage.lockSessionById(client, id);
      if (!s) { await client.query("ROLLBACK"); return { kind: "locked" }; }
      const closing = s.season_id !== currentSeasonId;
      const done = await this._step(client, s, now, closing ? modelOf(s).months : target, { closing });
      await client.query("COMMIT");
      // A12: alarme (só registra; não bloqueia o lote nem corrige nada).
      const bad = Invariants.ledger(done.state);
      if (bad.length) log.error("tick.invariant", { id, violations: bad.slice(0, 3) });
      // RPG A10: desenvolvimento e atributos (mesmo alarme: só registra).
      const m = modelOf(done);
      const rpg = [...Invariants.development(done.state, m), ...Invariants.attributes(done.snapshot, done.state, m)];
      if (rpg.length) log.error("tick.invariant.rpg", { id, violations: rpg.slice(0, 3) });
      const t = done.last_tick;
      const voted = t ? t.voted.length : 0;
      return { kind: closing ? "closed" : (t && t.to_month > t.from_month ? "advanced" : "touched"), voted };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      log.warn("tick.session.fail", { id, error: err.message });
      return { kind: "failed" };
    } finally {
      client.release();
    }
  }

  /**
   * O PASSO de uma sessão já travada: congelar + votar (o protocolado antes
   * de hoje) → economia até `goal` → executar (implantações vencidas) →
   * alertas → resumo do dia. Idempotente: sem nada devido, não grava nada.
   */
  static async _step(client, s, now, goal, { closing = false } = {}) {
    const from = s.state.month;
    const before = tickAlerts(s);
    const popPrev = s.state.pop?.now || null;
    const devBefore = Development.levelsOf(s.state); // RPG A4
    let x = await this._legislate(client, s, now);
    const voted = x._voted || [];
    delete x._voted;
    const won = await this._applyWins(client, x);
    if (won.length) x = { ...x, state: x._state };
    delete x._state;
    let completed = [];
    if (x.state.month < goal) {
      x = advance(x, goal);
      await this._save(client, x);
      completed = await this._complete(client, x, now);
    }
    if (closing) { x = await this._legislate(client, x, now); delete x._voted; }
    if (won.length && x.state.month === from) await this._save(client, x);
    if (x.state.month === from && !voted.length && !completed.length && !won.length) return x;
    const day = tickDay(now);
    const summary = {
      date: day.date, at: now.toISOString(), from_month: from, to_month: x.state.month,
      voted, completed, alerts: tickAlerts(x), closed: closing || x.state.month >= modelOf(x).months,
      market_won: won, // A7: projetos de empresa incorporados neste passo
    };
    // A6: alertas que fecharam sozinhos (a condição melhorou) desde o último passo.
    const open = new Set(summary.alerts.map((a) => `${a.building}:${a.id}`));
    summary.resolved = before.filter((a) => !open.has(`${a.building}:${a.id}`)).map((a) => ({ building: a.building, id: a.id, title: a.title }));
    // A9: salário fictício, dilemas novos, prazos vencidos e auditorias (antes do jornal do dia).
    let ethFresh = [];
    if (modelOf(x).ETHICS && x.state.month > from) {
      const e = await this._ethics(client, x, { from, day });
      x = e.session;
      ethFresh = e.fresh;
      summary.ethics = e.summary;
    }
    // A8: eventos (reclamação/crise/elogio/oportunidade), efeito na popularidade (uma vez por evento) e o jornal do dia.
    if (modelOf(x).POPULATION && x.state.pop) {
      const p = await this._population(client, x, { day, popPrev, voted, completed, won });
      x = p.session;
      summary.events = [...ethFresh, ...p.fresh].map((e) => ({ id: e.id, kind: e.kind, title: e.title, building: e.building }));
      const now2 = x.state.pop.now;
      summary.population = {
        popularity: now2.popularity, trust: now2.trust,
        popularity_delta: popPrev?.popularity != null && now2.popularity != null ? Math.round((now2.popularity - popPrev.popularity) * 10) / 10 : null,
        trust_delta: popPrev?.trust != null ? Math.round((now2.trust - popPrev.trust) * 10) / 10 : null,
      };
      summary.news = { date: day.date, headline: p.edition.headline.title };
    }
    // RPG A4: mudanças de nível de desenvolvimento do passo (toast/efeito da B8) e subidas que viram XP.
    const devAfter = Development.levelsOf(x.state);
    const devUps = Development.ups(devBefore, devAfter);
    if (modelOf(x).DEVELOPMENT) {
      summary.development = Object.entries(devAfter).filter(([b, to]) => devBefore[b] != null && devBefore[b] !== to)
        .map(([b, to]) => ({ building: b, from: devBefore[b], to, dir: to > devBefore[b] ? "sobe" : "cai", cause_key: x.state.dev[b].last?.cause_key || null }));
    }
    // A10: XP por marco validado (chave única + teto por temporada) e conquistas.
    if (modelOf(x).CAREER) summary.career = await this._career(client, x, { from, voted, completed, won, resolved: summary.resolved, devUps });
    await SimStorage.saveTick(client, x.id, day.date, summary);
    return { ...x, last_tick: summary, last_tick_date: day.date };
  }

  /**
   * A9 — o passo ético da sessão (só quando o mês andou): salário fictício do
   * cargo na carteira pessoal (chave por mês de chegada = nunca duas vezes),
   * dilemas do calendário da semente que caíram no intervalo, prazos vencidos
   * (= recusa) e auditorias vencidas. No último mês, tudo o que estava aberto
   * fecha (dilema expira, auditoria sai), e o registro fica com o usuário.
   */
  static async _ethics(client, s, { from, day }) {
    const model = modelOf(s);
    const E = model.ETHICS;
    const to = s.state.month;
    const last = to >= model.months;
    const out = { salary_cents: 0, dilemmas: [], expired: 0, audits: [] };
    const sal = await SimStorage.insertWalletEntry(client, s.id_user, {
      session_id: s.id, season_id: s.season_id, kind: "salario", class: "legitimo", cents: (to - from) * E.salaryCents,
      dedup_key: `salario:${s.id}:${to}`, month: to, meta: { from_month: from, to_month: to, per_month_cents: E.salaryCents },
    });
    if (sal) out.salary_cents = Number(sal.cents);
    const prior = await SimStorage.priorAccepts(client, s.id_user);
    for (const it of Ethics.schedule(s.state.seed, model.months, E)) {
      if (it.month <= from || it.month > to || last) continue;
      const { offer } = Ethics.offerFor({ template: it.template, month: it.month, receitaAnual: s.snapshot.receita, seed: s.state.seed, dkey: it.dkey, priorAccepts: prior }, E);
      const row = await SimStorage.insertDilemma(client, {
        session_id: s.id, id_user: s.id_user, dkey: it.dkey, template: it.template, sector: offer.sector, building: offer.building,
        month: it.month, deadline_month: it.month + E.answerMonths, offer,
      });
      if (row) out.dilemmas.push({ id: row.id, title: offer.title, building: offer.building, deadline_month: row.deadline_month });
    }
    out.expired = (await SimStorage.expireDilemmas(client, s.id, { month: to, all: last })).length;
    const due = await SimStorage.dueAudits(client, s.id, { month: to, all: last });
    const fresh = [];
    let x = s;
    for (const a of due) {
      if (!a.detected) {
        await SimStorage.resolveAccountability(client, a.id, { status: "nao_apurado", sanctions: { note: "A auditoria não reuniu prova neste mandato. O benefício continua congelado como irregular e o registro fica." }, month: to });
        out.audits.push({ id: a.id, status: "nao_apurado" });
        continue;
      }
      await SimStorage.lockWallet(client, s.id_user);
      const bal = Ethics.balances(await SimStorage.walletBalances(client, s.id_user));
      const sc = Ethics.sanctions(a, bal.legitimo_cents, E);
      await SimStorage.insertWalletEntry(client, s.id_user, { session_id: s.id, season_id: s.season_id, kind: "restituicao", class: "irregular",
        cents: -sc.restitution_cents, dedup_key: `restituicao:${a.id}`, month: to, meta: { accountability_id: a.id } });
      if (sc.fine_paid_cents > 0) {
        await SimStorage.insertWalletEntry(client, s.id_user, { session_id: s.id, season_id: s.season_id, kind: "multa", class: "legitimo",
          cents: -sc.fine_paid_cents, dedup_key: `multa:${a.id}`, month: to, meta: { accountability_id: a.id, fine_cents: sc.fine_cents } });
      }
      const { event, ...sanctions } = sc;
      await SimStorage.resolveAccountability(client, a.id, { status: "responsabilizado", sanctions, month: to });
      out.audits.push({ id: a.id, status: "responsabilizado" });
      if (model.POPULATION && x.state.pop) {
        const ev = { ...event, dedup_key: `fiscalizacao:${a.id}`, sector: "fiscalizacao", building: "fiscalizacao", status: "informativo",
          facts: { accountability_id: a.id, benefit_cents: Number(a.benefit_cents), fine_cents: sc.fine_cents },
          source: { kind: "fiscalizacao", ref: a.id, href: "/politics/simulator/me/accountability" } };
        const row = await SimStorage.insertEvent(client, x.id, ev, { month: to, tickDate: day.date });
        if (row) fresh.push({ ...ev, id: row.id });
      }
    }
    if (fresh.length) x = await this._applyPopEvents(client, x, fresh);
    return { session: x, fresh, summary: out };
  }

  /** Aplica na população os eventos recém-inseridos (uma vez cada) e grava. */
  static async _applyPopEvents(client, s, fresh) {
    const r = Population.applyEvents(s.state.pop, fresh, s.snapshot, s.state, modelOf(s));
    const x = { ...s, state: { ...s.state, pop: r.pop } };
    Attributes.eventLedger(s.snapshot, s.state, x.state, fresh, r.applied, modelOf(s)); // RPG A5
    for (let i = 0; i < fresh.length; i++) await SimStorage.setEventEffects(client, fresh[i].id, r.applied[i]);
    await this._save(client, x);
    return x;
  }

  /**
   * A8 — eventos do passo: abre reclamação/crise para cada alerta gravado
   * (uma por episódio), resolve as que fecharam (vira elogio), registra
   * votação, entrega e projeto ganho. Só o evento INSERIDO agora pesa na
   * popularidade (chave única = nunca duas vezes). Depois, a edição do dia.
   */
  static async _population(client, s, { day, popPrev, voted, completed, won }) {
    const model = modelOf(s);
    const month = s.state.month;
    const open = await SimStorage.openAlertEvents(client, s.id);
    const d = Population.deriveEvents({ alerts: openAlerts(s), openComplaints: open, voted, completed, won, month });
    await SimStorage.resolveEvents(client, s.id, d.resolve, { month, tickDate: day.date });
    const fresh = [];
    for (const e of d.add) {
      const row = await SimStorage.insertEvent(client, s.id, e, { month, tickDate: day.date });
      if (row) fresh.push({ ...e, id: row.id });
    }
    let x = s;
    if (fresh.length) {
      const r = Population.applyEvents(s.state.pop, fresh, s.snapshot, s.state, model);
      x = { ...s, state: { ...s.state, pop: r.pop } };
      Attributes.eventLedger(s.snapshot, s.state, x.state, fresh, r.applied, model); // RPG A5
      for (let i = 0; i < fresh.length; i++) await SimStorage.setEventEffects(client, fresh[i].id, r.applied[i]);
      await this._save(client, x);
    }
    const dayEvents = await SimStorage.eventsOfDay(client, x.id, day.date);
    const edition = Press.edition({
      date: day.date, month: x.state.month, city: x.snapshot.nome, seed: x.state.seed, neighborhoods: neighborhoodCount(x.snapshot, model),
      events: dayEvents, pop: x.state.pop.now, popPrev,
    });
    await SimStorage.upsertNews(client, x.id, { tickDate: day.date, month: x.state.month, edition, hash: edition.hash });
    return { session: x, fresh, edition };
  }

  /**
   * GET /me/news — o jornal da cidade (template, selo SIMULAÇÃO): edições
   * mais novas primeiro (`date` = até esse dia; `limit` 1–30, padrão 7),
   * os eventos abertos e os atributos da população. Só lê.
   */
  static async news(user, query = {}, { now = new Date() } = {}) {
    const date = query.date == null || query.date === "" ? null : String(query.date);
    if (date && !NEWS_DATE_RE.test(date)) return { error: "date inválida (AAAA-MM-DD).", statusCode: 400 };
    const limit = query.limit == null || query.limit === "" ? 7 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) return { error: "limit inválido (1–30).", statusCode: 400 };
    return runWithLogs(log, "news", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const model = modelOf(s);
      const base = { model_version: s.model_version, month: s.state.month, selo: Press.SELO, disclaimer: Press.DISCLAIMER, pending_results: !!s.pending_results };
      if (!model.POPULATION) return { ...base, news_available: false, population: null, editions: [], open_events: [] };
      const [rows, openEv] = await Promise.all([
        SimStorage.listNews(pool, s.id, { date, limit }),
        SimStorage.listEvents(pool, s.id, { status: "aberto", limit: 20 }),
      ]);
      return {
        ...base, news_available: true, population: s.state.pop?.now || null,
        editions: rows.map((r) => ({ ...r.edition, date: r.date, month: r.month, hash: r.hash })),
        open_events: openEv.map(eventView),
      };
    });
  }

  // ─── A9: patrimônio virtual, dilemas e fiscalização ───────────────────────
  /** Carteira pessoal do usuário (todas as temporadas): saldos, extrato, bens e registros. */
  static async _walletOf(db, idUser) {
    const [bal, entries, owned, acc] = await Promise.all([
      SimStorage.walletBalances(db, idUser), SimStorage.listWalletEntries(db, idUser, { limit: 30 }),
      SimStorage.ownedCosmetics(db, idUser), SimStorage.listAccountability(db, idUser, { limit: 50 }),
    ]);
    const b = Ethics.balances(bal);
    const ownedSet = new Set(owned.map((o) => o.item));
    const count = (st) => acc.filter((a) => a.status === st).length;
    return {
      balances: { legitimo_cents: b.legitimo_cents, irregular_cents: b.irregular_cents, irregular_frozen: true },
      entries: entries.map(walletEntryView),
      cosmetics: Ethics.COSMETICS.map((c) => ({ ...c, owned: ownedSet.has(c.key) })),
      residence: { building: "residencia", level: Ethics.residenceLevel(ownedSet.size), owned: ownedSet.size },
      accountability: { em_apuracao: count("em_apuracao"), responsabilizado: count("responsabilizado"), nao_apurado: count("nao_apurado"),
        fine_pending_cents: acc.reduce((t, a) => t + (Number(a.sanctions?.fine_pending_cents) || 0), 0) },
      _acc: acc,
    };
  }

  /**
   * GET /me/wallet — patrimônio virtual (fictício, sem conversão real), isolado
   * do tesouro. Funciona sem sessão (a carteira é do usuário). Só lê.
   */
  static async wallet(user, { now = new Date() } = {}) {
    return runWithLogs(log, "wallet", () => ({ id_user: user?.id_user }), async () => {
      const w = await this._walletOf(pool, user.id_user);
      const E = Rules.modelFor(Rules.CURRENT).ETHICS || null;
      delete w._acc;
      return {
        selo: Ethics.SELO, disclaimer: Ethics.DISCLAIMER,
        ethics_available: !!E, salary: E ? { cents_per_month: E.salaryCents, origin: "ficticio" } : null,
        ...w,
        note: "Patrimônio virtual: não vira dinheiro real, não se transfere e não mexe em orçamento, voto, ranking de governo nem nas empresas.",
      };
    });
  }

  /** POST /me/wallet/purchases {item, client_key?} — compra cosmética com o patrimônio legítimo. */
  static async purchase(user, body = {}, { now = new Date() } = {}) {
    const item = typeof body?.item === "string" ? body.item : ""; // RPG A10: só texto (String([x]) virava x)
    const c = Object.hasOwn(Ethics.COSMETIC_BY_KEY, item) ? Ethics.COSMETIC_BY_KEY[item] : null; // A12: nunca herda do protótipo
    if (!c) return { error: "Item desconhecido.", statusCode: 400, code: "item_desconhecido" };
    const extra = Object.keys(body).filter((k) => !["item", "client_key"].includes(k));
    if (extra.length) return { error: `Campo desconhecido: ${extra.join(", ")}.`, statusCode: 400, code: "campo_desconhecido" };
    return runWithLogs(log, "purchase", () => ({ id_user: user?.id_user, item }), async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await SimStorage.lockWallet(client, user.id_user);
        const owned = await SimStorage.ownedCosmetics(client, user.id_user);
        if (owned.some((o) => o.item === item)) {
          await client.query("COMMIT");
          return { item: { ...c, owned: true }, idempotent: true };
        }
        const bal = Ethics.balances(await SimStorage.walletBalances(client, user.id_user));
        if (bal.legitimo_cents < c.price_cents) {
          await client.query("ROLLBACK");
          return { error: "Patrimônio legítimo insuficiente.", statusCode: 409, code: "saldo_insuficiente", balance_cents: bal.legitimo_cents, price_cents: c.price_cents };
        }
        const season = seasonOf(now);
        await SimStorage.insertWalletEntry(client, user.id_user, { season_id: season, kind: "compra", class: "legitimo",
          cents: -c.price_cents, dedup_key: `compra:${item}`, meta: { item, label: c.label } });
        await client.query("COMMIT");
        return { item: { ...c, owned: true }, balance_cents: bal.legitimo_cents - c.price_cents };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  }

  // ─── A8 (RPG): guarda-roupa do personagem ─────────────────────────────────
  /** Estado do guarda-roupa do usuário (vale para todas as temporadas). */
  static async _wardrobeOf(db, idUser, { lock = false } = {}) {
    const [purchased, row, bal] = await Promise.all([
      SimStorage.ownedWardrobe(db, idUser), SimStorage.getWardrobe(db, idUser, { lock }), SimStorage.walletBalances(db, idUser),
    ]);
    const owned = Wardrobe.ownedSet(purchased);
    return { owned, equipped: Wardrobe.sanitizeEquipped(row?.equipped, owned), appearance: Wardrobe.sanitizeAppearance(row?.appearance),
      balance_cents: Ethics.balances(bal).legitimo_cents };
  }

  /** GET /me/wardrobe — catálogo, posse, o que veste e a aparência. Funciona sem sessão. Só lê. */
  static async wardrobe(user) {
    return runWithLogs(log, "wardrobe", () => ({ id_user: user?.id_user }), async () =>
      Wardrobe.wardrobeView(await this._wardrobeOf(pool, user.id_user)));
  }

  /** POST /me/wardrobe/purchases {item, client_key?} — compra com o patrimônio legítimo (preço fixo, idempotente). */
  static async wardrobePurchase(user, body = {}, { now = new Date() } = {}) {
    const item = typeof body?.item === "string" ? body.item : ""; // RPG A10: só texto (String([x]) virava x)
    const it = Wardrobe.itemOf(item);
    if (!it) return { error: "Peça desconhecida.", statusCode: 400, code: "item_desconhecido" };
    const extra = Object.keys(body || {}).filter((k) => !["item", "client_key"].includes(k));
    if (extra.length) return { error: `Campo desconhecido: ${extra.join(", ")}.`, statusCode: 400, code: "campo_desconhecido" };
    if (!it.for_sale) return { error: "A cabeça é aparência: escolha em vestir, não se compra.", statusCode: 400, code: "nao_vende" };
    return runWithLogs(log, "wardrobePurchase", () => ({ id_user: user?.id_user, item }), async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await SimStorage.lockWallet(client, user.id_user);
        const owned = Wardrobe.ownedSet(await SimStorage.ownedWardrobe(client, user.id_user));
        const bal = Ethics.balances(await SimStorage.walletBalances(client, user.id_user));
        if (owned.has(item)) {
          await client.query("COMMIT");
          return { item: { ...it, owned: true }, balance_cents: bal.legitimo_cents, idempotent: true };
        }
        if (bal.legitimo_cents < it.price_cents) {
          await client.query("ROLLBACK");
          return { error: "Patrimônio legítimo insuficiente.", statusCode: 409, code: "saldo_insuficiente", balance_cents: bal.legitimo_cents, price_cents: it.price_cents };
        }
        await SimStorage.insertWalletEntry(client, user.id_user, { season_id: seasonOf(now), kind: "compra", class: "legitimo",
          cents: -it.price_cents, dedup_key: `roupa:${item}`, meta: { item, label: it.label, wardrobe: true, slot: it.slot } });
        await client.query("COMMIT");
        return { item: { ...it, owned: true }, balance_cents: bal.legitimo_cents - it.price_cents };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  }

  /** PUT /me/wardrobe/equipped {slot, item|null} — veste (só peça possuída; acessório pode ficar vazio). */
  static async wardrobeEquip(user, body = {}) {
    return runWithLogs(log, "wardrobeEquip", () => ({ id_user: user?.id_user, slot: body?.slot }), async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await SimStorage.lockWallet(client, user.id_user); // mesma trava da compra: posse e equipado andam juntos
        const w = await this._wardrobeOf(client, user.id_user, { lock: true });
        const v = Wardrobe.validateEquip(body, w.owned);
        if (v.error) { await client.query("ROLLBACK"); return v; }
        const equipped = { ...w.equipped, [v.slot]: v.item };
        await SimStorage.saveWardrobe(client, user.id_user, { equipped, appearance: w.appearance });
        await client.query("COMMIT");
        return { equipped };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  }

  /** PUT /me/appearance {skin?, hair_color?} — aparência (grátis; rosto, cabelo e barba vêm da peça da cabeça). */
  static async setAppearance(user, body = {}) {
    const v = Wardrobe.validateAppearance(body);
    if (v.error) return v;
    return runWithLogs(log, "setAppearance", () => ({ id_user: user?.id_user }), async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await SimStorage.lockWallet(client, user.id_user);
        const w = await this._wardrobeOf(client, user.id_user, { lock: true });
        const appearance = { ...w.appearance, ...v.patch };
        await SimStorage.saveWardrobe(client, user.id_user, { equipped: w.equipped, appearance });
        await client.query("COMMIT");
        return { appearance };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  }

  /** GET /me/dilemmas?status=a,b — dilemas da sessão (mais novo primeiro). Só lê. */
  static async dilemmas(user, query = {}, { now = new Date() } = {}) {
    const VALID = ["aberto", "aceito", "recusado", "comunicado", "expirado"];
    const statuses = query.status ? String(query.status).split(",").map((x) => x.trim()).filter(Boolean) : null;
    if (statuses && statuses.some((x) => !VALID.includes(x))) return { error: `status inválido (${VALID.join(", ")}).`, statusCode: 400 };
    return runWithLogs(log, "dilemmas", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const E = modelOf(s).ETHICS;
      if (!E) return { model_version: s.model_version, month: s.state.month, ethics_available: false, items: [], rules: null };
      const rows = await SimStorage.listDilemmas(pool, s.id, { statuses });
      return { model_version: s.model_version, month: s.state.month, ethics_available: true, pending_results: !!s.pending_results,
        items: rows.map(dilemmaView), rules: ethicsRules(E) };
    });
  }

  static async dilemma(user, id, { now = new Date() } = {}) {
    return runWithLogs(log, "dilemma", () => ({ id_user: user?.id_user, id }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const d = await SimStorage.getDilemma(pool, s.id, id);
      if (!d) return { error: "Dilema não encontrado.", statusCode: 404 };
      return { dilemma: dilemmaView(d) };
    });
  }

  /**
   * POST /me/dilemmas/:id {choice:"recusar"|"comunicar"|"aceitar", client_key?}
   * Decisão instantânea (como o imprevisto), registrada. Aceitar: benefício
   * congelado como irregular, prejuízo certo no caixa no mês seguinte, dano na
   * conservação e registro na fiscalização. Repetir a mesma resposta = idempotente.
   */
  static async answerDilemma(user, id, body = {}, { now = new Date() } = {}) {
    const choice = String(body.choice ?? "");
    if (!Ethics.CHOICES.includes(choice)) return { error: `choice inválida (${Ethics.CHOICES.join(", ")}).`, statusCode: 400 };
    const extra = Object.keys(body).filter((k) => !["choice", "client_key"].includes(k));
    if (extra.length) return { error: `Campo desconhecido: ${extra.join(", ")}.`, statusCode: 400, code: "campo_desconhecido" };
    const key = body.client_key == null ? null : String(body.client_key);
    if (key != null && !/^[\w-]{1,64}$/.test(key)) return { error: "client_key inválida (até 64 letras, números, _ ou -).", statusCode: 400 };
    return runWithLogs(log, "answerDilemma", () => ({ id_user: user?.id_user, id, choice }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const model = modelOf(s);
        const E = model.ETHICS;
        if (!E) { out = { error: "Dilemas éticos não existem no modelo desta temporada.", statusCode: 409, code: "etica_indisponivel_no_modelo" }; return s; }
        const d = await SimStorage.getDilemma(client, s.id, id, { forUpdate: true });
        if (!d) { out = { error: "Dilema não encontrado.", statusCode: 404 }; return s; }
        if (d.status !== "aberto") {
          out = d.effects?.choice === choice && (key == null || d.client_key === key)
            ? { dilemma: dilemmaView(d), idempotent: true }
            : { error: "Este dilema já foi respondido ou expirou.", statusCode: 409, code: "dilema_encerrado", dilemma: dilemmaView(d) };
          return s;
        }
        const month = s.state.month;
        const eff = Ethics.choose(d, choice, E);
        let x = s;
        if (choice === "aceitar") {
          const plan = Ethics.auditPlan({ seed: s.state.seed, dkey: d.dkey, offer: d.offer, month, months: model.months });
          await SimStorage.insertWalletEntry(client, s.id_user, { session_id: s.id, season_id: s.season_id, kind: "dilema", class: "irregular",
            cents: eff.wallet.cents, dedup_key: `dilema:${d.id}`, month, meta: { dilemma_id: d.id, template: d.template } });
          await SimStorage.insertAccountability(client, { id_user: s.id_user, session_id: s.id, season_id: s.season_id, dilemma_id: d.id,
            benefit_cents: eff.wallet.cents, public_cost_cents: eff.public_cost_cents, probability: plan.probability, detected: plan.detected,
            accepted_month: month, audit_month: plan.auditMonth });
          const st = JSON.parse(JSON.stringify(s.state));
          st.ethics = st.ethics || { due: [] };
          st.ethics.due.push({ key: `dilema:${d.id}`, cents: eff.public_cost_cents });
          const b = eff.conservation.building;
          if (st.conservation && st.conservation[b] != null) st.conservation[b] = Math.max(0, Math.round((st.conservation[b] + eff.conservation.pts) * 100) / 100);
          x = { ...s, state: st };
          await this._save(client, x);
        } else if (eff.event && model.POPULATION && s.state.pop) {
          const ev = { ...eff.event, dedup_key: `dilema:${d.id}:comunicado`, sector: "fiscalizacao", building: "fiscalizacao", status: "informativo",
            facts: { dilemma_id: d.id }, source: { kind: "dilema", ref: d.id, href: "/politics/simulator/me/dilemmas" } };
          const row = await SimStorage.insertEvent(client, s.id, ev, { month, tickDate: tickDay(now).date });
          if (row) x = await this._applyPopEvents(client, s, [{ ...ev, id: row.id }]);
        }
        const { wallet: _w, ...effects } = eff;
        const status = { aceitar: "aceito", recusar: "recusado", comunicar: "comunicado" }[choice];
        const row = await SimStorage.answerDilemma(client, d.id, { status, effects, clientKey: key, month });
        out = { dilemma: dilemmaView(row) };
        return x;
      }, { write: true });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /** GET /me/accountability — registros de responsabilização do usuário (todas as temporadas) + regras. */
  static async accountability(user, { now = new Date() } = {}) {
    return runWithLogs(log, "accountability", () => ({ id_user: user?.id_user }), async () => {
      const rows = await SimStorage.listAccountability(pool, user.id_user, { limit: 50 });
      const E = Rules.modelFor(Rules.CURRENT).ETHICS || null;
      return { selo: Ethics.SELO, disclaimer: Ethics.DISCLAIMER, items: rows.map(accountabilityView), rules: E ? ethicsRules(E) : null,
        note: "O registro é do usuário e passa de uma temporada para a outra: o reset do mês não apaga responsabilização." };
    });
  }

  // ─── Carreira (fatia A10) ──────────────────────────────────────────────────
  /**
   * O passo da carreira (dentro da transação do tique): marcos do dia com
   * teto por temporada e chave única por usuário, e as conquistas que eles
   * destravam. Reprocessar não duplica nada (ON CONFLICT na chave).
   */
  static async _career(client, s, { from, voted = [], completed = [], won = [], resolved = [], devUps = [] }) {
    const model = modelOf(s);
    const C = model.CAREER;
    const to = s.state.month;
    const season = s.season_id;
    const cand = Career.stepMilestones({ season, from, to, months: model.months, voted, completed, resolved, won, devUps }, C);
    const counts = await SimStorage.xpSeasonCounts(client, s.id_user, season);
    const items = [];
    for (const m of Career.capMilestones(cand, counts, C)) {
      const row = await SimStorage.insertXp(client, s.id_user, { ...m, session_id: s.id, season_id: season });
      if (row) items.push(row);
    }
    const closedNow = from < model.months && to >= model.months;
    const ach = Career.stepAchievements({
      season, to, closedNow,
      approvedLaw: voted.some((v) => v.result === "approved"),
      wonProject: won.length > 0,
      mandatesDone: closedNow ? await SimStorage.countMandatesDone(client, s.id_user) : 0,
      cashCents: s.state.cashCents ?? null,
      fiscalPenalties: s.state.penalties?.total || 0,
      score: closedNow ? Engine.scoreState(s.snapshot, s.state, model).score : null,
      dilemmas: closedNow && model.ETHICS ? await SimStorage.dilemmaCounts(client, s.id) : null,
    }, C);
    for (const a of ach) {
      const row = await SimStorage.insertXp(client, s.id_user, { ...a, session_id: s.id, season_id: season });
      if (row) items.push(row);
    }
    const lv = Career.levelOf(await SimStorage.xpTotal(client, s.id_user), C);
    return { xp_gained: items.reduce((t, r) => t + r.xp, 0), items: items.map((r) => ({ kind: r.kind, code: r.code, xp: r.xp, label: r.meta?.label || null })), xp: lv.xp, level: lv.level };
  }

  /**
   * Fecho da carreira das temporadas encerradas (fase `ranking` do tique),
   * só quando todas as sessões chegaram ao último mês: congela o ranking
   * (snapshot reproduzível), dá as conquistas de colocação e grava a
   * promoção (top 1 nacional ELEGÍVEL; única por temporada × categoria).
   * Uma transação por temporada; `closed_at` impede refazer.
   */
  static async _closeSeasons(now) {
    const done = [];
    for (const season of await SimStorage.seasonsToClose(pool, now)) {
      const model = Rules.modelFor(season.model_version);
      if (await SimStorage.countUnfinished(pool, season.id, model.months)) continue;
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (!(await SimStorage.lockSeasonClose(client, season.id))) { await client.query("ROLLBACK"); continue; }
        // A11: um ranking congelado por cargo (categoria), cada um com a própria posição/total.
        const byRole = {};
        for (const role of Regional.ROLE_ORDER) byRole[role] = await SimStorage.rankingRows(client, season.id, role);
        const rows = Object.values(byRole).flat();
        const acc = await SimStorage.accountabilityOfUsers(client, [...new Set(rows.map((r) => r.id_user))]);
        const byUser = {};
        for (const a of acc) (byUser[a.id_user] = byUser[a.id_user] || []).push(a);
        const snaps = {};
        for (const [role, list] of Object.entries(byRole)) {
          snaps[role] = list.map((r, i) => {
            const final = r.month >= model.months;
            const el = Career.eligibility(byUser[r.id_user], season.id);
            return { ...r, season_id: season.id, category: role, position: i + 1, total: list.length, final, eligible: final && el.eligible,
              ineligible: !el.eligible ? el : final ? null : { eligible: false, reason: "mandato_incompleto" } };
          });
        }
        const snap = Object.values(snaps).flat();
        await SimStorage.insertSnapshotRows(client, snap); // A12: em lote (10 mil linhas = poucos comandos)
        const promos = [];
        if (model.CAREER) {
          for (const r of snap) {
            if (!r.final) continue;
            for (const a of Career.placementAchievements({ season: season.id, position: r.position, total: r.total, months: model.months }, model.CAREER)) {
              await SimStorage.insertXp(client, r.id_user, { ...a, session_id: r.session_id, season_id: season.id });
            }
          }
          const gov = Career.promote(snaps.prefeito, { category: "governador", season: season.id });
          const g = await SimStorage.insertPromotion(client, { ...gov, note: gov.status === "promovido" ? null : "Nenhum prefeito elegível: o cargo segue NPC." });
          if (g && gov.status === "promovido") {
            await SimStorage.addTitle(client, gov.id_user, { key: `governador:${gov.for_season}`, role: "governador", season: gov.for_season, from_season: season.id, label: `Promovido(a) a governador(a) para a temporada ${gov.for_season}` });
          }
          promos.push(gov);
          // A11: o top 1 ELEGÍVEL de governadores vira presidente (mesma regra de desempate e de elegibilidade).
          const pres = Career.promote(snaps.governador, { category: "presidente", season: season.id });
          const pr = await SimStorage.insertPromotion(client, { ...pres, note: pres.status === "promovido" ? null
            : snaps.governador.length ? "Nenhum governador elegível: a Presidência segue NPC." : "Nenhum governador jogou esta temporada: a Presidência segue NPC." });
          if (pr && pres.status === "promovido") {
            await SimStorage.addTitle(client, pres.id_user, { key: `presidente:${pres.for_season}`, role: "presidente", season: pres.for_season, from_season: season.id, label: `Promovido(a) a presidente para a temporada ${pres.for_season}` });
          }
          promos.push(pres);
        }
        await SimStorage.markSeasonClosed(client, season.id);
        await client.query("COMMIT");
        log.info("season.close", { season: season.id, sessions: rows.length, promotions: promos.map((p) => `${p.category}:${p.status}`) });
        done.push(season.id);
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        log.warn("season.close.fail", { season: season.id, error: err.message });
        throw err;
      } finally {
        client.release();
      }
    }
    return done;
  }

  // ─── A11: governador e presidente ─────────────────────────────────────────
  /** Cargo do usuário numa temporada (promoção para ela ou cargo da anterior) e o ente que governaria. */
  static async _roleOf(db, season, idUser) {
    if (!Rules.modelFor(season.model_version).CAREER) return { role: "prefeito", granted: null, available: ["prefeito"], ente: null, origin: null, prev_session: null };
    const promos = (await SimStorage.promotionsFor(db, { forSeason: season.id, idUser })).filter((p) => p.status === "promovido");
    const prev = await SimStorage.getSession(db, Career.seasonAdd(season.id, -1), idUser);
    const rf = Regional.roleFor({ promos, prev });
    const origin = prev ? prev.cod_municipio : null;
    const ente = rf.role === "prefeito" ? null : Regional.enteFor(rf.role, origin);
    return { ...rf, origin, prev_session: prev ? prev.id : null, ente: enteView(ente) };
  }

  /** Inscrição como governador(a) ou presidente: retrato do SICONFI do próprio ente. */
  static async _enrollOffice(user, season, role, rf, now) {
    let origin = rf.origin;
    if (!origin) {
      const { residence } = await PoliticsStorage.cityOfUser(pool, user.id_user);
      origin = residence ? residence.cod_municipio : null;
    }
    const ente = Regional.enteFor(role, origin);
    if (!ente) return { error: "Sem cidade de origem para definir o estado governado.", statusCode: 409, code: "sem_cidade" };
    const model = Rules.modelFor(season.model_version);
    const data = await this._enteData(ente.cod, { now });
    if (data.error) return data;
    const status = Regional.statusFromEnte({ ente, obs: data.obs, populacao: data.fetch?.populacao, popYear: data.fetch?.pop_year,
      popRef: ente.cod === 1 ? "SICONFI /entes: soma das 27 UFs (população IBGE)" : null, rules: await PoliticsStorage.activeRules(pool) });
    const snapshot = Engine.snapshotFromStatus(status, model);
    const gap = Regional.essentialGap(snapshot);
    if (gap) return gap;
    snapshot.ente = enteView(ente);
    snapshot.assignment = {
      role, by: rf.granted ? rf.granted.by : null, origin_cod_municipio: origin, from_session: rf.prev_session,
      rule: role === "presidente" ? "União (Governo Federal)" : "UF da cidade de origem (a do mandato que promoveu)",
    };
    snapshot.data_year = data.fetch?.year ?? null;
    const seed = Engine.seedFor(season.id, snapshot.cod);
    const state = Engine.initState(snapshot, seed, model);
    await SimStorage.insertSession(pool, {
      seasonId: season.id, idUser: user.id_user, cod: origin, seed, modelVersion: season.model_version,
      snapshot, state, decisions: Engine.defaultDecisions(snapshot), month: 0, role, codEnte: ente.cod,
    });
    await this._withSession(season, user.id_user, now, (x) => x, { write: true });
    return this.me(user, { now });
  }

  /** Retrato fiscal do ente (cache em tb_pol_sim_ente_*; SICONFI quando vencido, uma busca por ente de cada vez). */
  static async _enteData(cod, { now = new Date(), refresh = true } = {}) {
    let f = await SimStorage.enteFetch(pool, cod);
    // Idade do cache no relógio REAL (o dado oficial envelhece no mundo, não no jogo).
    const age = f ? Date.now() - new Date(f.fetched_at).getTime() : Infinity;
    const stale = !f || (f.ok ? age > ENTE_STALE_MS : age > ENTE_RETRY_MS);
    if (refresh && stale) {
      if (!enteInflight.has(cod)) enteInflight.set(cod, this._refreshEnte(cod, now).finally(() => enteInflight.delete(cod)));
      await enteInflight.get(cod);
      f = await SimStorage.enteFetch(pool, cod);
    }
    const obs = await SimStorage.enteFiscal(pool, cod);
    if (!obs.length && f && !f.ok && f.error !== "sem DCA entregue") {
      return { error: "O SICONFI não respondeu para este ente agora. Tente de novo mais tarde.", statusCode: 503, code: "siconfi_indisponivel", fetch: f, obs };
    }
    return { fetch: f, obs };
  }

  static async _refreshEnte(cod, now) {
    try {
      const [res, entes] = await Promise.all([siconfi.fetchEnte(cod, { now }), siconfi.fetchEntes().catch(() => [])]);
      const ufs = entes.filter((e) => e.esfera !== "U");
      // A linha da União no cadastro do SICONFI não traz a população do país: soma das 27 UFs.
      const pop = cod === 1 ? (ufs.length === 27 ? ufs.reduce((a, e) => a + (e.populacao || 0), 0) : null) : entes.find((e) => e.cod === cod)?.populacao ?? null;
      await SimStorage.saveEnte(pool, cod, { observations: res ? res.observations : [], ok: !!res, error: res ? null : "sem DCA entregue",
        populacao: pop, popYear: entes[0]?.year ?? null, year: res ? res.year : null });
    } catch (err) {
      log.warn("ente.fetch.fail", { cod, error: err.message });
      await SimStorage.saveEnte(pool, cod, { ok: false, error: err.message }).catch(() => {});
    }
  }

  /**
   * GET /me/region?uf= — panorama regional: o ente do cargo (UF do governador, União
   * do presidente, UF da cidade do prefeito), o seletor das 27 UFs (o presidente
   * troca os DADOS, não a geometria), a matriz de competências e a cobertura.
   * Só leitura: mudar algo continua sendo pela proposta da própria instância.
   */
  static async region(user, query = {}, { now = new Date() } = {}) {
    return runWithLogs(log, "region", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const model = Rules.modelFor(season.model_version);
      const s = await SimStorage.getSession(pool, season.id, user.id_user);
      let role;
      let own;
      let office;
      if (s) {
        office = officeOf(s);
        role = office.role;
        own = role === "prefeito" ? Regional.ufOfMunicipio(s.cod_municipio) : Regional.enteOf(s.cod_ente);
      } else {
        const rf = await this._roleOf(pool, season, user.id_user);
        role = rf.role;
        own = rf.ente ? Regional.enteOf(rf.ente.cod) : null;
        if (!own) {
          const { residence } = await PoliticsStorage.cityOfUser(pool, user.id_user);
          own = residence ? Regional.ufOfMunicipio(residence.cod_municipio) : null;
        }
        office = Regional.officeOf(role, role === "prefeito" ? null : own);
      }
      let selected = own || Regional.UNIAO;
      if (query.uf != null && query.uf !== "") {
        const sig = String(query.uf).toUpperCase();
        const e = sig === "BR" ? Regional.UNIAO : Regional.UF_BY_SIGLA.get(sig);
        if (!e) return { error: "uf inválida (sigla de UF ou BR).", statusCode: 400 };
        selected = e;
      }
      const data = await this._enteData(selected.cod, { now });
      const status = data.error ? null : Regional.statusFromEnte({ ente: selected, obs: data.obs, populacao: data.fetch?.populacao,
        popYear: data.fetch?.pop_year, popRef: selected.cod === 1 ? "SICONFI /entes: soma das 27 UFs (população IBGE)" : null,
        rules: await PoliticsStorage.activeRules(pool) });
      const [fetches, many] = await Promise.all([SimStorage.enteFetches(pool), SimStorage.enteFiscalMany(pool, ["fis.receita_total", "fis.resultado", "fis.pessoal_rcl"])]);
      const fBy = new Map(fetches.map((x) => [x.cod_ente, x]));
      const vBy = {};
      for (const m of many) (vBy[m.cod_ente] = vBy[m.cod_ente] || {})[m.key] = { value: m.value, period: m.year };
      const ufs = Regional.UFS.map((u) => {
        const f = fBy.get(u.cod);
        const v = vBy[u.cod] || null;
        return { cod: u.cod, uf: u.uf, nome: u.nome, regiao: u.regiao, status: v ? "ok" : f && !f.ok ? "sem_dados" : "nao_carregado",
          populacao: f?.populacao ?? null, receita_total: v?.["fis.receita_total"] || null, resultado: v?.["fis.resultado"] || null,
          pessoal_rcl: v?.["fis.pessoal_rcl"] || null, origin: v ? "oficial" : null, color: v ? undefined : "gray" };
      });
      const governs = role !== "prefeito" && own && selected.cod === own.cod;
      return {
        selo: Regional.SELO,
        disclaimer: "Simulação. Os números do painel são oficiais (SICONFI e IBGE do próprio ente); cargos, decisões e resultados são fictícios. O mapa é simbólico: cidades, rodovias e polos não são geográficos nem prometem localização real.",
        season: season.id, model_version: season.model_version, role, role_label: Regional.ROLE_LABEL[role],
        office: officeView(office), own_ente: enteView(own),
        selected: { ...Regional.panorama(selected, status, { fetchedAt: data.fetch?.fetched_at ?? null, year: data.fetch?.year ?? null }),
          status: data.error ? "indisponivel" : data.obs.length ? "ok" : "sem_dados", ...(data.error ? { error: { code: data.code, message: data.error } } : {}),
          governs, can_act: !!governs },
        selector: { enabled: role === "presidente", note: role === "presidente" ? "Trocar a UF muda os dados do painel, não a cena." : "Painel só de leitura: o seletor de UF é da Presidência.", ufs },
        coverage: s && role !== "prefeito" ? Regional.coverage(s.snapshot, modelOf(s)) : null,
        mutations: { allowed: !!s, scope: office.esfera, note: "Mudanças só pela proposta da própria instância, no Legislativo do cargo." },
        competences: competences(model),
        rules: Regional.rules(),
      };
    });
  }

  /** Quem ocupa governador e presidente numa temporada (jogador promovido ou NPC). */
  static async _offices(db, seasonId) {
    const promos = await SimStorage.promotionsFor(db, { forSeason: seasonId });
    const holder = async (role) => {
      const p = promos.find((x) => x.category === role && x.status === "promovido");
      if (!p) return { ...Career.npcHolder(role, seasonId), from_season: Career.seasonAdd(seasonId, -1) };
      const car = await SimStorage.getCareer(db, p.id_user);
      const u = car && car.visibility === "privado" ? null : await SimStorage.userById(db, p.id_user);
      return {
        npc: false, role, label: Career.ROLES[role], season: seasonId, from_season: p.season_id, position: p.position, score: p.score, selo: Career.SELO,
        player: u ? { username: u.username, display_name: u.display_name || u.username, avatar_url: safeUrl(u.avatar_url) } : { private: true },
      };
    };
    return { season: seasonId, selo: Career.SELO, disclaimer: Career.DISCLAIMER, governador: await holder("governador"), presidente: await holder("presidente") };
  }

  /** GET /offices?season= (público): cargos da temporada e a promoção que os definiu. */
  static async offices(query = {}, { now = new Date() } = {}) {
    const seasonId = query.season || seasonOf(now).id;
    if (!SEASON_RE.test(seasonId)) return { error: "season inválida (AAAA-MM).", statusCode: 400 };
    const out = await this._offices(pool, seasonId);
    const prev = Career.seasonAdd(seasonId, -1);
    out.promotions = (await SimStorage.promotionsFor(pool, { seasonId: prev })).map(promoView);
    out.rules = Career.rules(careerModel()).promotion;
    return out;
  }

  /** Histórico de mandatos do usuário: dados iniciais e finais, fontes, período, cargo, decisões principais. */
  static async _mandates(db, idUser) {
    const sess = await SimStorage.sessionsOfUser(db, idUser);
    const decisions = await SimStorage.mainDecisions(db, sess.map((x) => x.id));
    const out = [];
    for (const x of sess) {
      const model = Rules.modelFor(x.model_version);
      const snap = await SimStorage.snapshotOfSession(db, x.id);
      const sources = [...new Set(Object.values(x.snapshot.meta || {}).map((m) => m.source).filter(Boolean))].sort();
      out.push({
        session_id: x.id, season_id: x.season_id, role: x.role || "prefeito", role_label: Career.ROLES[x.role || "prefeito"],
        period: { starts_at: x.starts_at, ends_at: x.ends_at, months: model.months },
        municipio: { cod: x.cod_municipio, nome: x.snapshot.nome, uf: x.snapshot.uf },
        ...(x.role && x.role !== "prefeito" ? { ente: x.snapshot.ente || null } : {}),
        model_version: x.model_version, final: x.month >= model.months, month: x.month,
        initial: { populacao: x.snapshot.pop ?? null, receita_anual: x.snapshot.receita ?? null, origin: "oficial" },
        result: {
          score: x.score, gross: x.gross, audit_hash: x.audit_hash, cash_cents: x.cash_cents == null ? null : Number(x.cash_cents),
          penalties: x.penalties?.total ?? null, origin: "simulado",
          position: snap ? snap.position : null, total: snap ? snap.total : null, eligible: snap ? snap.eligible : null,
        },
        sources,
        decisions: decisions.filter((d) => String(d.session_id) === String(x.id)).map((d) => ({ id: String(d.id), code: d.code, kind: d.kind, sector: d.sector, status: d.status })),
        selo: Career.SELO,
      });
    }
    return out;
  }

  static async _careerProfile(db, idUser, now) {
    const C = careerModel();
    const lv = Career.levelOf(await SimStorage.xpTotal(db, idUser), C);
    const car = (await SimStorage.getCareer(db, idUser)) || { visibility: "publico", titles: [] };
    const cur = seasonOf(now).id;
    const promos = (await SimStorage.promotionsFor(db, { idUser })).filter((p) => p.status === "promovido");
    const next = promos.find((p) => p.for_season > cur) || null;
    const current = promos.find((p) => p.for_season === cur) || null;
    // A11: o cargo jogável é o da sessão da temporada atual (ou o que a inscrição daria).
    const curSeason = await SimStorage.getSeason(db, cur);
    const sess = await SimStorage.getSession(db, cur, idUser);
    const role = sess ? sess.role || "prefeito" : curSeason && Rules.modelFor(curSeason.model_version).CAREER
      ? (await this._roleOf(db, curSeason, idUser)).role : "prefeito";
    return {
      ...lv, visibility: car.visibility, titles: car.titles || [],
      role, role_label: Career.ROLES[role],
      // Cargo conquistado para a temporada atual (granted) e para uma futura (next).
      granted_role: current ? { role: current.category, season: current.for_season, from_season: current.season_id } : null,
      next_role: next ? { role: next.category, season: next.for_season, from_season: next.season_id } : null,
      mandates_done: await SimStorage.countMandatesDone(db, idUser),
      promotions: promos.map(promoView),
    };
  }

  /** GET /me/career — perfil de carreira, conquistas, XP recente, histórico de mandatos e regras. */
  static async career(user, { now = new Date() } = {}) {
    return runWithLogs(log, "career", () => ({ id_user: user?.id_user }), async () => {
      const C = careerModel();
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await SimStorage.getSession(pool, season.id, user.id_user);
      const profile = await this._careerProfile(pool, user.id_user, now);
      const earned = await SimStorage.listXp(pool, user.id_user, { limit: 500, kinds: ["conquista", "trofeu"] });
      const counts = await SimStorage.xpSeasonCounts(pool, user.id_user, season.id);
      const acc = await SimStorage.accountabilityOfUsers(pool, [user.id_user]);
      return {
        selo: Career.SELO, disclaimer: Career.DISCLAIMER,
        career_available: !!(s ? modelOf(s).CAREER : C),
        profile,
        eligibility: { season: season.id, ...Career.eligibility(acc, season.id) },
        season: {
          id: season.id,
          milestones: Object.entries(C.milestones).map(([code, m]) => ({ code, label: Career.MILESTONE_LABELS[code], xp: m.xp, cap: m.cap, used: counts[code] || 0 })),
        },
        achievements: Career.ACHIEVEMENTS.map((a) => {
          const got = earned.filter((e) => e.code === a.code);
          return { code: a.code, kind: a.kind, scope: a.scope, xp: a.xp, label: a.label, description: a.description,
            earned: got.length > 0, times: got.length, last: got[0] ? { season_id: got[0].season_id, at: got[0].created_at } : null };
        }),
        recent: (await SimStorage.listXp(pool, user.id_user, { limit: 30 })).map(xpView),
        mandates: await this._mandates(pool, user.id_user),
        offices: await this._offices(pool, season.id),
        rules: Career.rules(C),
      };
    });
  }

  /** PUT /me/career {visibility:"publico"|"privado"} — privacidade do perfil público do simulador. */
  static async setCareer(user, body = {}) {
    const extra = Object.keys(body).filter((k) => k !== "visibility");
    if (extra.length) return { error: `Campo desconhecido: ${extra[0]}.`, statusCode: 400, code: "campo_desconhecido" };
    if (!["publico", "privado"].includes(body.visibility)) return { error: "visibility deve ser publico ou privado.", statusCode: 400 };
    const row = await SimStorage.setCareerVisibility(pool, user.id_user, body.visibility);
    return { visibility: row.visibility };
  }

  /** Perfil público da carreira (GET /career/:username). Privado = 404 para os outros. */
  static async publicCareer(username, viewer = null, { now = new Date() } = {}) {
    // A12: username fora do formato (bytes nulos, texto gigante) = 404 sem ir ao banco.
    if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(String(username || ""))) return { error: "Perfil não encontrado.", statusCode: 404 };
    const u = await SimStorage.userByUsername(pool, String(username || ""));
    if (!u) return { error: "Perfil não encontrado.", statusCode: 404 };
    const p = await this._careerProfile(pool, u.id_user, now);
    const own = viewer && viewer.id_user === u.id_user;
    if (p.visibility === "privado" && !own) return { error: "Este perfil de carreira é privado.", statusCode: 404, code: "perfil_privado" };
    const earned = await SimStorage.listXp(pool, u.id_user, { limit: 500, kinds: ["conquista", "trofeu"] });
    const mandates = (await this._mandates(pool, u.id_user)).filter((m) => m.final).map((m) => ({
      season_id: m.season_id, role: m.role, municipio: m.municipio, model_version: m.model_version,
      score: m.result.score, position: m.result.position, total: m.result.total, selo: m.selo,
    }));
    return {
      selo: Career.SELO, disclaimer: Career.DISCLAIMER,
      player: { username: u.username, display_name: u.display_name || u.username, avatar_url: safeUrl(u.avatar_url) },
      xp: p.xp, level: p.level, role: p.role, role_label: p.role_label, titles: p.titles, visibility: p.visibility,
      achievements: earned.map((e) => ({ code: e.code, kind: e.kind, label: e.meta?.label || null, season_id: e.season_id, at: e.created_at })),
      mandates,
    };
  }

  /**
   * POST /me/career/share {kind:"temporada"|"conquista"|"carreira", season?, code?}
   * — o card só nasce por ação do jogador (nada vai para a rede social
   * sozinho) e é rotulado "simulação". Idempotente por usuário × tipo × ref.
   */
  static async share(user, body = {}, { now = new Date() } = {}) {
    const allowed = new Set(["kind", "season", "code"]);
    const extra = Object.keys(body).filter((k) => !allowed.has(k));
    if (extra.length) return { error: `Campo desconhecido: ${extra[0]}.`, statusCode: 400, code: "campo_desconhecido" };
    const kind = body.kind;
    if (!["temporada", "conquista", "carreira"].includes(kind)) return { error: "kind deve ser temporada, conquista ou carreira.", statusCode: 400 };
    const profile = await this._careerProfile(pool, user.id_user, now);
    let ref;
    let payload;
    if (kind === "temporada") {
      if (!SEASON_RE.test(String(body.season || ""))) return { error: "season inválida (AAAA-MM).", statusCode: 400 };
      const m = (await this._mandates(pool, user.id_user)).find((x) => x.season_id === body.season);
      if (!m) return { error: "Você não jogou esta temporada.", statusCode: 404 };
      if (!m.final) return { error: "O card da temporada sai quando o mandato termina.", statusCode: 409, code: "mandato_em_andamento" };
      ref = body.season;
      payload = Career.shareCard({ kind, profile, season: ref, mandate: { municipio: m.municipio, score: m.result.score, position: m.result.position, total: m.result.total } });
    } else if (kind === "conquista") {
      const a = Object.hasOwn(Career.ACH_BY_CODE, String(body.code)) ? Career.ACH_BY_CODE[String(body.code)] : null;
      if (!a) return { error: "Conquista desconhecida.", statusCode: 400 };
      const got = await SimStorage.listXp(pool, user.id_user, { limit: 500, kinds: ["conquista", "trofeu"] });
      const e = got.find((x) => x.code === a.code);
      if (!e) return { error: "Você ainda não tem esta conquista.", statusCode: 409, code: "conquista_nao_obtida" };
      ref = `${a.code}:${e.season_id}`;
      payload = Career.shareCard({ kind, profile, season: e.season_id, achievement: a });
    } else {
      ref = `nivel:${profile.level}`;
      payload = Career.shareCard({ kind, profile });
    }
    const token = Career.tokenFor(user.id_user, kind, ref);
    const row = await SimStorage.insertShareCard(pool, { token, id_user: user.id_user, kind, ref, payload });
    const card = row || (await SimStorage.getShareCard(pool, token));
    return { card: { token: card.token, href: `/politics/simulator/career/cards/${card.token}`, ...card.payload, created_at: card.created_at }, ...(row ? {} : { idempotent: true }) };
  }

  /** GET /career/cards/:token (público). Some se o dono deixou a carreira privada. */
  static async card(token) {
    if (!/^[0-9a-f]{24}$/.test(String(token || ""))) return { error: "Card não encontrado.", statusCode: 404 };
    const c = await SimStorage.getShareCard(pool, token);
    if (!c) return { error: "Card não encontrado.", statusCode: 404 };
    const car = await SimStorage.getCareer(pool, c.id_user);
    if (car && car.visibility === "privado") return { error: "Card não encontrado.", statusCode: 404 };
    const u = await SimStorage.userById(pool, c.id_user);
    return { card: { token: c.token, ...c.payload, created_at: c.created_at,
      player: u ? { username: u.username, display_name: u.display_name || u.username, avatar_url: safeUrl(u.avatar_url) } : null } };
  }

  /** A sessão espera o tique de hoje? (mês atrás do alvo ou proposta protocolada antes de hoje sem voto) */
  static async _pending(db, season, s, now) {
    const model = modelOf(s);
    if (s.state.month < targetMonth(seasonDates(season), now, model.months)) return true;
    if (model.MARKET && (await SimStorage.countUnappliedWins(db, s.id)) > 0) return true;
    if (!model.LEGISLATIVE) return false;
    return (await SimStorage.countDueProposals(db, s.id, { queued: Legis.QUEUED, cutoff: tickDay(now).cutoff })) > 0;
  }

  /**
   * GET /simulator/tick — o lote de hoje: aguardando | processando | publicado,
   * fase, contagens e o prazo (02:00 de SP). Passou do prazo sem publicar =
   * `late: true` (a tela mostra "resultados pendentes", nunca um número inventado).
   */
  static async tickStatus({ now = new Date() } = {}) {
    const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
    const day = tickDay(now);
    const run = await SimStorage.getTickRun(pool, season.id, day.date);
    const deadline = new Date(day.cutoff.getTime() + TICK_DEADLINE_H * 3600_000);
    const status = !run ? "aguardando" : run.status === "done" ? "publicado" : "processando";
    return {
      season_id: season.id, date: day.date, status, phase: run ? run.phase : null,
      started_at: run ? run.started_at : null, finished_at: run ? run.finished_at : null,
      deadline_at: deadline.toISOString(), late: status !== "publicado" && now > deadline,
      counts: run ? run.counts : {},
    };
  }

  /**
   * MODO LABORATÓRIO: relógio acelerado, um tique por dia a partir de `from`
   * (00:05 de SP), por `days` dias. Só fora de produção e com
   * POLITICS_SIM_LAB=1 (testes e calibração); nunca no Railway.
   */
  static async lab({ from, days = 1, ticksPerDay = 1 } = {}) {
    if (process.env.POLITICS_SIM_LAB !== "1" || process.env.NODE_ENV === "production") {
      return { error: "Modo laboratório desligado (POLITICS_SIM_LAB=1, fora de produção).", statusCode: 403 };
    }
    const start = new Date(from);
    const p = localParts(start);
    const log2 = [];
    for (let k = 0; k < days; k++) {
      const t = new Date(localMidnight(p.y, p.m, p.d + k).getTime() + 5 * 60_000);
      for (let i = 0; i < ticksPerDay; i++) log2.push({ at: t.toISOString(), ...(await this.tick({ now: t, budgetMs: 600_000 })) });
    }
    return { ticks: log2 };
  }

  static async _save(client, s) {
    const r = Engine.scoreState(s.snapshot, s.state, modelOf(s));
    await SimStorage.saveProgress(client, s.id, {
      state: s.state, decisions: s.decisions, month: s.state.month, score: r.score, gross: r.gross, auditHash: r.auditHash,
    });
  }

  /**
   * Ranking da temporada (fatia A2): nacional, por UF ou por cidade, paginado.
   * Público e sem dado privado; cache de 60 s por consulta.
   */
  static async ranking(query, { now = new Date() } = {}) {
    const q = rankingQuery(query, seasonOf(now).id);
    if (q.error) return q;
    const key = JSON.stringify([q.season, q.uf, q.cod, q.role, q.limit, q.offset]);
    const hit = rankCache.get(key);
    let rows;
    if (hit && Date.now() - hit.at < RANK_CACHE_MS) rows = hit.rows;
    else {
      rows = await SimStorage.ranking(pool, { seasonId: q.season, uf: q.uf, cod: q.cod, role: q.role, limit: q.limit, offset: q.offset });
      if (rankCache.size > 500) rankCache.clear();
      rankCache.set(key, { at: Date.now(), rows });
    }
    const hasMore = rows.length > q.limit;
    return {
      season: q.season, scope: q.scope, role: q.role, uf: q.uf, ibge: q.cod, page: q.page, limit: q.limit, has_more: hasMore,
      tiebreak: ["score desc", "gross desc", "audit_hash asc"],
      items: rows.slice(0, q.limit).map((r, i) => ({
        position: q.offset + i + 1,
        score: r.score, gross: r.gross, month: r.month, model_version: r.model_version, audit_hash: r.audit_hash,
        municipio: { cod: r.cod_municipio, nome: r.nome, uf: r.uf },
        ...(r.role && r.role !== "prefeito" ? { ente: { cod: r.cod_ente, nome: r.ente_nome, uf: r.cod_ente === 1 ? "BR" : r.uf } } : {}),
        player: { username: r.username, display_name: r.display_name || r.username, avatar_url: safeUrl(r.avatar_url) },
      })),
    };
  }

  /**
   * Resultado do jogador numa temporada (a atual por padrão): nota, componentes,
   * penalidades, selo de auditoria e posição nos 3 recortes. Temporada passada
   * que o relógio ainda não fechou é fechada aqui (48 meses), de forma idempotente.
   */
  static async result(user, query = {}, { now = new Date() } = {}) {
    return runWithLogs(log, "result", () => ({ id_user: user?.id_user }), async () => {
      const current = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const seasonId = query.season || current.id;
      if (!SEASON_RE.test(seasonId)) return { error: "season inválida (AAAA-MM).", statusCode: 400 };
      const season = seasonId === current.id ? current : await SimStorage.getSeason(pool, seasonId);
      if (!season) return { error: "Temporada não encontrada.", statusCode: 404 };
      let s;
      if (season.id === current.id) {
        s = await this._withSession(season, user.id_user, now, (x) => x);
      } else {
        const found = await SimStorage.getSession(pool, season.id, user.id_user);
        if (found && found.state.month < modelOf(found).months) await this._processById(found.id, current.id, 0, now); // mesmo passo do tique (idempotente)
        s = found && (await SimStorage.getSession(pool, season.id, user.id_user));
      }
      if (!s) return { error: "Você não jogou esta temporada.", statusCode: 404 };
      const model = modelOf(s);
      const r = Engine.scoreState(s.snapshot, s.state, model);
      const pos = await SimStorage.positions(pool, { seasonId: season.id, sessionId: s.id });
      return {
        season: { id: season.id, starts_at: season.starts_at, ends_at: season.ends_at, model_version: season.model_version },
        final: s.state.month >= model.months,
        month: s.state.month,
        months: model.months,
        municipio: { cod: s.cod_municipio, nome: s.snapshot.nome, uf: s.snapshot.uf },
        model_version: s.model_version,
        seed: String(s.seed),
        score: r.score,
        gross: r.gross,
        penalty: r.penalty,
        penalties: s.state.penalties,
        components: r.components,
        auditHash: r.auditHash,
        positions: pos
          ? { nacional: pos.nacional, uf: pos.uf, cidade: pos.cidade }
          : { nacional: null, uf: null, cidade: null },
        totals: pos
          ? { nacional: pos.total_nacional, uf: pos.total_uf, cidade: pos.total_cidade }
          : { nacional: 0, uf: 0, cidade: 0 },
      };
    });
  }

  /**
   * GET /me/city (fatia A3): o HUD e os 15 prédios da cidade 3D. Popularidade
   * e confiança chegam na A8, XP/nível na A10 (até lá: nulo / 0 / 1).
   * Caixa = resultado acumulado do mandato (ledger, modelo 2027.2+); nulo nas
   * sessões do 2027.1, que não têm ledger.
   */
  static async city(user, { now = new Date() } = {}) {
    return runWithLogs(log, "city", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { session: null, hud: null, buildings: [] };
      const model = modelOf(s);
      const pos = await SimStorage.positions(pool, { seasonId: season.id, sessionId: s.id });
      // A9: residência (nível pelos bens cosméticos) e dilemas abertos.
      const wealth = model.ETHICS ? await this._walletOf(pool, s.id_user) : null;
      const openDilemmas = model.ETHICS ? (await SimStorage.listDilemmas(pool, s.id, { statuses: ["aberto"] })).length : 0;
      const car = Career.levelOf(await SimStorage.xpTotal(pool, s.id_user), careerModel());
      const u = await SimStorage.userById(pool, s.id_user);
      const office = officeView(officeOf(s));
      const buildings = Sectors.cityBuildings(s.snapshot, s.state, s.decisions, model).map((b) => {
        if (b.id === "residencia" && wealth) return { ...b, level: wealth.residence.level };
        if (b.id === "fiscalizacao" && wealth && wealth.accountability.em_apuracao) return { ...b, status: "atencao" };
        return b;
      });
      return {
        session: {
          id: s.id, cod_municipio: s.cod_municipio, municipio: { nome: s.snapshot.nome, uf: s.snapshot.uf },
          season_id: season.id, model_version: s.model_version,
          role: s.role || "prefeito", office,
          ...(s.role && s.role !== "prefeito" ? { ente: s.snapshot.ente || null, coverage: Regional.coverage(s.snapshot, model) } : {}),
        },
        hud: {
          role: s.role || "prefeito",
          month: s.state.month,
          monthsTotal: model.months,
          treasury_cents: s.state.cashCents ?? null,
          popularity: s.state.pop?.now?.popularity ?? null, // A8 (null no 2027.1)
          trust: s.state.pop?.now?.trust ?? null,
          rank: pos ? pos.nacional : null,
          xp: car.xp, // A10: XP da carreira (do usuário, passa da temporada)
          level: car.level,
          wealth_cents: wealth ? wealth.balances.legitimo_cents : null, // A9: patrimônio virtual legítimo
          open_dilemmas: openDilemmas, // A9
          pending_results: !!s.pending_results,
          // Contrato RPG v1 (A1): acréscimos para o HUD novo; nada acima mudou.
          ...RpgHud.rpgHud({
            car, pos, role: s.role, office, municipio: { nome: s.snapshot.nome, uf: s.snapshot.uf },
            user: u ? { username: u.username, display_name: u.display_name, avatar_url: safeUrl(u.avatar_url) } : null,
            popularity: s.state.pop?.now?.popularity ?? null, trust: s.state.pop?.now?.trust ?? null,
          }),
        },
        buildings,
        market_projects: model.MARKET ? Market.cityProjects(s.state) : [],
        last_tick: s.last_tick || null,
      };
    });
  }

  /**
   * GET /me/world-events (Contrato RPG v1, A2) — os balões sobre os prédios,
   * derivados do estado efetivo: alertas abertos, eventos do tique (votação,
   * entrega, problema resolvido, empresa ganha, fiscalização), pauta da Câmara,
   * dilemas, jornal/popularidade do último tique e convites do mercado. Só lê
   * (não cria projeto do mercado nem anda o jogo). Sem dado = nenhum evento.
   */
  static async worldEvents(user, { now = new Date() } = {}) {
    return runWithLogs(log, "worldEvents", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const model = modelOf(s);
      const month = s.state.month;
      // RPG A10: 3 consultas em paralelo (eventos só da janela; pauta e
      // dilemas só contados; convites numa consulta só, sem a contagem de
      // candidaturas) em vez de 5 + a avaliação completa de cada projeto.
      const [events, counts, invites] = await Promise.all([
        model.POPULATION ? SimStorage.listEvents(pool, s.id, { limit: 60, sinceMonth: month - WorldEvents.EVENT_WINDOW }) : [],
        model.LEGISLATIVE || model.ETHICS
          ? SimStorage.worldCounts(pool, s.id, { queued: model.LEGISLATIVE ? Legis.QUEUED : null, dilemmas: !!model.ETHICS })
          : { queued: 0, dilemmas: 0 },
        this._openInvites(season, s, model, now),
      ]);
      const buildings = Sectors.cityBuildings(s.snapshot, s.state, s.decisions, model);
      return {
        model_version: s.model_version, month, pending_results: !!s.pending_results,
        events: WorldEvents.worldEvents({
          month, buildings, events, queued: counts.queued, dilemmas: counts.dilemmas, lastTick: s.last_tick || null, invites,
          development: Development.recentChanges(s.state, month, WorldEvents.EVENT_WINDOW),
        }),
      };
    });
  }

  /**
   * GET /me/attributes (Contrato RPG v1, A5) — os 7 atributos do mandato
   * (derivados do estado, separados do XP) e o ledger de motivo de cada
   * variação. Só lê: o motor e o tique é que gravam o ledger.
   */
  static async attributes(user, { now = new Date() } = {}) {
    return runWithLogs(log, "attributes", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const model = modelOf(s);
      return { model_version: s.model_version, month: s.state.month, ...Attributes.attributesView(s.snapshot, s.state, model) };
    });
  }

  /**
   * Convites abertos do mercado sem candidatura desta sessão (A2/A3). Só lê:
   * não cria projeto. `building` filtra (null = todos).
   */
  static async _openInvites(season, s, model, now, building = null) {
    if (!model.MARKET || !officeOf(s).market) return [];
    // RPG A10: uma consulta (abertos agora, sem candidatura desta sessão) e só
    // o teste do convite (sem `Market.evaluate`, que a lista não usa).
    const projects = await SimStorage.listOpenProjectsUnbid(pool, season.id, s.id, now);
    const invites = [];
    for (const p of projects) {
      if (building && p.spec?.building !== building) continue;
      if (windowOf(p, now).status !== "aberta") continue;
      if (!Market.invites(p.spec, Market.cityFactors(s.snapshot, s.state, p.spec, { ...BASE_OFFER, land: !!p.spec.needs_land }), model.MARKET)) continue;
      invites.push({ project_id: String(p.id), building: p.spec.building, company: p.spec.company?.name || null, label: p.spec.label || null, closes_at: p.closes_at });
    }
    return invites;
  }

  /** GET /me/sector/:sector — os 10 setores de gestão + o Legislativo (A6). */
  static async sector(user, sector, { now = new Date() } = {}) {
    if (!Sectors.SECTOR_IDS.includes(sector)) return { error: "Setor desconhecido.", statusCode: 400 };
    if (!Sectors.READY.includes(sector)) return { error: "Este setor ainda não abriu no simulador.", statusCode: 404, code: "setor_em_breve", opens_in: Sectors.LATER[sector] || null };
    return runWithLogs(log, "sector", () => ({ id_user: user?.id_user, sector }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const model = modelOf(s);
      const out = { month: s.state.month, model_version: s.model_version, ...Sectors.sectorPanel(sector, s.snapshot, s.state, s.decisions, model) };
      // A11: o que não é da esfera do cargo aparece bloqueado, com o motivo (nunca some).
      const office = officeOf(s);
      out.role = office.role;
      if (Array.isArray(out.actions)) {
        out.actions = out.actions.map((a) => { const c = Regional.allows(office, "action", a.key); return { ...a, competence: c }; });
      }
      // RPG A3: resumo (≤4 indicadores, verba, investido, dívida, tendência,
      // prioridade) e as ações como cards. Só acrescenta; null fora da gestão.
      if (Sectors.MANAGED.includes(sector)) {
        const building = Sectors.BUILDING_OF[sector];
        const invites = building === "polo_industrial" || building === "centro_comercial" ? await this._openInvites(season, s, model, now, building) : [];
        Object.assign(out, SectorSummary.sectorSummary({ sector, panel: out, snapshot: s.snapshot, state: s.state, model, invites }));
      } else {
        out.summary = null;
        out.cards = [];
      }
      // A8: a praça traz os eventos (abertos e recentes); a imprensa, a última manchete.
      if (sector === "lazer") {
        const [openEv, recent] = model.POPULATION
          ? await Promise.all([SimStorage.listEvents(pool, s.id, { status: "aberto", limit: 20 }), SimStorage.listEvents(pool, s.id, { limit: 10 })])
          : [[], []];
        out.events = { open: openEv.map(eventView), recent: recent.map(eventView) };
      }
      // A9: fiscalização (regras + registros) e residência (carteira + dilemas).
      if ((sector === "fiscalizacao" || sector === "patrimonio") && model.ETHICS) {
        const w = await this._walletOf(pool, s.id_user);
        if (sector === "fiscalizacao") {
          out.rules = ethicsRules(model.ETHICS);
          out.accountability = { summary: w.accountability, items: w._acc.map(accountabilityView) };
          if (w.accountability.em_apuracao) out.status = "atencao";
        } else {
          delete w._acc;
          out.level = w.residence.level;
          out.wallet = { selo: Ethics.SELO, disclaimer: Ethics.DISCLAIMER, salary: { cents_per_month: model.ETHICS.salaryCents, origin: "ficticio" }, ...w };
          out.dilemmas = { open: (await SimStorage.listDilemmas(pool, s.id, { statuses: ["aberto"] })).map(dilemmaView) };
        }
      }
      if (sector === "imprensa") {
        const [last] = model.POPULATION ? await SimStorage.listNews(pool, s.id, { limit: 1 }) : [];
        out.latest = last ? { date: last.date, month: last.month, headline: last.edition.headline, selo: Press.SELO } : null;
      }
      return out;
    });
  }

  /**
   * POST /me/preview — projeção contrafactual SEM commit: nada é gravado.
   * Parte do último mês processado pelo tique. Horizonte padrão 12
   * meses, até o fim da temporada.
   */
  static async preview(user, body = {}, { now = new Date() } = {}) {
    return runWithLogs(log, "preview", () => ({ id_user: user?.id_user }), async () => {
      const changes = body.changes;
      if (!changes || typeof changes !== "object" || Array.isArray(changes)) return { error: "Envie { changes: { … } }.", statusCode: 400 };
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const model = modelOf(s);
      const left = model.months - s.state.month;
      if (left <= 0) return { error: "A temporada já terminou para esta cidade.", statusCode: 409 };
      const asked = body.months == null ? 12 : Number.parseInt(body.months, 10);
      if (!Number.isInteger(asked) || asked < 1 || asked > model.months) return { error: `months deve ser inteiro de 1 a ${model.months}.`, statusCode: 400 };
      const comp = Regional.competenceCheck(officeOf(s), changes);
      if (comp) return comp;
      const p = Engine.project(s.snapshot, s.state, s.decisions, changes, { months: Math.min(asked, left), model });
      if (p.error) return { error: p.error, statusCode: 400 };
      return { model_version: s.model_version, ...p };
    });
  }

  // ─── Legislativo (fatia A4) ───────────────────────────────────────────────

  /**
   * POST /me/proposals — gera a proposta e o documento (template, no servidor).
   * Rascunho repetido do mesmo tipo e setor substitui o anterior (não acumula
   * custo). `ato` de rotina é autorizado na hora; `pl`/`orcamento` esperam
   * o protocolo (submit) e a votação da meia-noite. `client_key` = idempotência.
   */
  static async propose(user, body = {}, { now = new Date() } = {}) {
    return runWithLogs(log, "propose", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const model = modelOf(s);
        if (s.state.month >= model.months) { out = { error: "A temporada já terminou para esta cidade.", statusCode: 409 }; return s; }
        const key = body.client_key == null ? null : String(body.client_key);
        if (key != null && !/^[\w-]{1,64}$/.test(key)) { out = { error: "client_key inválida (até 64 letras, números, _ ou -).", statusCode: 400 }; return s; }
        if (key) {
          const ex = await SimStorage.proposalByClientKey(client, s.id, key);
          if (ex) { const [ui] = await this._proposalsUi(client, s, [ex]); out = { proposal: proposalView(ex, ui), idempotent: true }; return s; }
        }
        const kind = String(body.kind || "");
        const sector = String(body.sector || "");
        // A11: competência antes de tudo (o que não é da esfera nem chega a virar documento).
        const office = officeOf(s);
        const comp = Regional.competenceCheck(office, body.changes && typeof body.changes === "object" ? body.changes : {});
        if (comp) { out = comp; return s; }
        const n = Legis.normalizeChanges(kind, sector, body.changes, model);
        if (n.error) { out = { error: n.error, statusCode: n.statusCode || 400, ...(n.code ? { code: n.code } : {}) }; return s; }
        const at = now.toISOString();
        const month = s.state.month;
        for (const old of await SimStorage.listProposals(client, s.id, { status: ["generated"] })) {
          if (old.kind !== kind || old.sector !== sector) continue;
          await SimStorage.updateProposal(client, Legis.transition(old, "cancelled", { at, month, note: "substituida" }));
        }
        const number = await SimStorage.nextProposalNumber(client, s.id, kind);
        const prefix = kind === "ato" ? office.ato.prefix : Legis.KIND_INFO[kind].prefix;
        const code = `${prefix} nº ${number}/${s.season_id}`;
        const cost = Legis.costs(s.snapshot, s.state, s.decisions, n.changes, model);
        const document = Legis.buildDocument(kind, sector, n.changes, cost, {
          code, number, seasonId: s.season_id, month, municipio: { cod: s.cod_municipio, nome: s.snapshot.nome, uf: s.snapshot.uf }, revision: 1,
          office: office.role === "prefeito" ? null : office,
        });
        let p = { kind, status: "generated", trail: [{ from: null, to: "generated", at, month }] };
        let decisions = s.decisions;
        let opinion = null;
        let executedMonth = null;
        if (kind === "ato") {
          const a = Legis.authorizeAct(s.snapshot, s.state, s.decisions, n.changes, model);
          opinion = a.opinion;
          p = Legis.transition(p, a.result, { at, month, note: "ato_rotina" });
          if (a.result === "approved") {
            p = Legis.transition(p, "executing", { at, month });
            decisions = a.decisions;
            executedMonth = month + 1;
          }
        }
        const row = await SimStorage.insertProposal(client, {
          sessionId: s.id, kind, sector, number, code, status: p.status, changes: n.changes,
          revisions: [{ revision: 1, document, hash: Legis.documentHash(document), at }],
          opinion, trail: p.trail, costInitial: cost.cost_initial_cents, costMonthly: cost.cost_monthly_cents,
          magnitude: Legis.magnitude(s.decisions, n.changes), duration: Legis.durationMonths(n.changes, model),
          clientKey: key, createdMonth: month, executedMonth,
        });
        if (decisions !== s.decisions) await SimStorage.saveDecisions(client, s.id, decisions);
        const [ui] = await this._proposalsUi(client, { ...s, decisions }, [row]);
        out = { proposal: proposalView(row, ui) };
        return { ...s, decisions };
      }, { write: true });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /** GET /me/proposals?status=a,b — lista e a reserva de caixa (provisória = protocoladas ainda sem voto). */
  static async proposals(user, query = {}, { now = new Date() } = {}) {
    return runWithLogs(log, "proposals", () => ({ id_user: user?.id_user }), async () => {
      let status = null;
      if (query.status) {
        status = String(query.status).split(",").map((x) => x.trim()).filter(Boolean);
        if (status.some((x) => !Legis.STATUSES.includes(x))) return { error: "status inválido.", statusCode: 400 };
      }
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const model = modelOf(s);
        const rows = await SimStorage.listProposals(client, s.id, { status });
        const queued = status ? await SimStorage.listProposals(client, s.id, { status: Legis.QUEUED }) : rows.filter((r) => Legis.QUEUED.includes(r.status));
        const ui = await this._proposalsUi(client, s, rows, { queued });
        out = {
          model_version: s.model_version,
          legislative_available: !!model.LEGISLATIVE,
          month: s.state.month,
          items: rows.map((r, i) => proposalView(r, ui[i])),
          reserve: model.LEGISLATIVE
            ? { ...Legis.capacity(s.snapshot, s.state, model), provisional_cents: queued.reduce((a, r) => a + Number(r.cost_initial_cents), 0) }
            : null,
        };
        return s;
      });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /** POST /me/proposals/:id/{submit|withdraw|accept-amendment}. */
  static async proposalAction(user, id, action, { now = new Date() } = {}) {
    if (!/^\d{1,18}$/.test(String(id))) return { error: "id inválido.", statusCode: 400 };
    if (!["submit", "withdraw", "accept-amendment"].includes(action)) return { error: "Ação desconhecida.", statusCode: 400 };
    return runWithLogs(log, "proposalAction", () => ({ id_user: user?.id_user, action }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const model = modelOf(s);
        let p = await SimStorage.getProposal(client, s.id, String(id));
        if (!p) { out = { error: "Proposta não encontrada.", statusCode: 404 }; return s; }
        const at = now.toISOString();
        const month = s.state.month;
        try {
          if (action === "submit") {
            if (s.state.month >= model.months) { out = { error: "A temporada já terminou para esta cidade.", statusCode: 409 }; return s; }
            p = { ...Legis.transition(p, "submitted", { at, month, note: "protocolado" }), submitted_at: at };
          } else if (action === "withdraw") {
            if (!Legis.WITHDRAWABLE.includes(p.status)) throw Object.assign(new Error("Depois do congelamento a proposta não pode mais ser retirada."), { statusCode: 409, code: "transicao_invalida" });
            p = Legis.transition(p, "cancelled", { at, month, note: "retirada" });
          } else {
            if (p.status !== "amended" || !p.amendment) throw Object.assign(new Error("Não há emenda para aceitar."), { statusCode: 409, code: "transicao_invalida" });
            const a = p.amendment;
            const cost = Legis.costs(s.snapshot, s.state, s.decisions, a.changes, model);
            p = {
              ...Legis.transition(p, "accepted", { at, month, note: "emenda_aceita" }),
              changes: a.changes,
              revisions: [...p.revisions, { revision: a.document.revisao, document: a.document, hash: a.hash, at }],
              amendment: { ...a, accepted_at: at },
              cost_initial_cents: cost.cost_initial_cents, cost_monthly_cents: cost.cost_monthly_cents,
              magnitude: Legis.magnitude(s.decisions, a.changes),
              submitted_at: at, // nova validação na próxima meia-noite
            };
          }
        } catch (e) {
          if (!e.statusCode) throw e;
          out = { error: e.message, statusCode: e.statusCode, code: e.code };
          return s;
        }
        await SimStorage.updateProposal(client, p);
        const [ui] = await this._proposalsUi(client, s, [p]);
        out = { proposal: proposalView(p, ui) };
        return s;
      }, { write: true });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /**
   * A VOTAÇÃO da meia-noite (fase do tique, idempotente): na sessão já travada,
   * congela e vota o que foi protocolado ANTES do dia de hoje em São Paulo,
   * na ordem de protocolo, e aplica o aprovado às decisões (vale do mês
   * seguinte). Roda antes de avançar o mês. Fim da temporada: o que esperava
   * voto é cancelado. O 2027.1 não tem Legislativo.
   */
  static async _legislate(client, s, now) {
    const model = modelOf(s);
    if (!model.LEGISLATIVE) return s;
    const queued = await SimStorage.listProposals(client, s.id, { status: Legis.QUEUED });
    if (!queued.length) return s;
    const at = now.toISOString();
    const month = s.state.month;
    if (month >= model.months) {
      for (const p of queued) await SimStorage.updateProposal(client, Legis.transition(p, "cancelled", { at, month, note: "temporada_encerrada" }));
      return s;
    }
    const today = localDayIndex(now);
    const due = queued
      .filter((p) => p.submitted_at && localDayIndex(new Date(p.submitted_at)) < today)
      .sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at) || Number(a.id) - Number(b.id));
    if (!due.length) return s;
    const recentMagnitude = await this._recentMagnitude(client, s);
    const r = Legis.vote(s.snapshot, s.state, s.decisions, due.map((p) => ({
      id: p.id, code: p.code, kind: p.kind, sector: p.sector, changes: p.changes, accepted: p.status === "accepted",
    })), { recentMagnitude, model });
    for (const res of r.results) {
      let p = due.find((x) => x.id === res.id);
      p = Legis.transition(p, "frozen", { at, month });
      p = Legis.transition(p, "validating", { at, month });
      p = { ...Legis.transition(p, res.result, { at, month }), opinion: res.opinion, voted_at: at };
      if (res.result === "approved") p = { ...Legis.transition(p, "executing", { at, month }), executed_month: month + 1 };
      if (res.result === "amended") {
        const last = p.revisions[p.revisions.length - 1];
        const cost = Legis.costs(s.snapshot, s.state, s.decisions, res.amendment, model);
        const document = Legis.buildDocument(p.kind, p.sector, res.amendment, cost, {
          code: `${p.code}-E`, number: p.number, seasonId: s.season_id, month,
          municipio: { cod: s.cod_municipio, nome: s.snapshot.nome, uf: s.snapshot.uf },
          revision: (last ? last.revision : 1) + 1, amendmentOf: p.code,
          office: (s.role || "prefeito") === "prefeito" ? null : officeOf(s),
        });
        p.amendment = { changes: res.amendment, document, hash: Legis.documentHash(document), proposed_at: at };
      }
      await SimStorage.updateProposal(client, p);
    }
    const decisions = r.decisions;
    if (Legis.canonical(decisions) !== Legis.canonical(s.decisions)) await SimStorage.saveDecisions(client, s.id, decisions);
    log.info("legislative.vote", { session: s.id, month, voted: r.results.length, approved: r.results.filter((x) => x.result === "approved").length });
    const voted = r.results.map((res) => ({ id: String(res.id), code: due.find((x) => x.id === res.id).code, result: res.result, reason: ProposalUi.reasonOf(res.opinion) }));
    return { ...s, decisions, _voted: voted };
  }

  /** Mudança já aprovada nos últimos 12 meses (entra na nota branda da Câmara). */
  static async _recentMagnitude(client, s) {
    const month = s.state.month;
    const done = await SimStorage.listProposals(client, s.id, { status: ["executing", "completed"] });
    return done.filter((p) => p.executed_month != null && p.executed_month > month - 12).reduce((a, p) => a + Number(p.magnitude), 0);
  }

  /**
   * RPG A6: efeitos (projeção), chance de aprovação, prazo e resultado de cada
   * proposta. Só lê. A chance roda a mesma votação sobre a fila na ordem de
   * protocolo (a proposta entra atrás das que já estão na fila). Propostas
   * abertas além de UI_PROJECT_MAX vêm sem projeção (null).
   */
  static async _proposalsUi(client, s, rows, { queued = null } = {}) {
    const model = modelOf(s);
    const open = rows.filter((r) => ProposalUi.OPEN.includes(r.status));
    if (!model.LEGISLATIVE || !open.length) return rows.map((r) => ProposalUi.proposalUi(r, { model, project: false }));
    const q = (queued || await SimStorage.listProposals(client, s.id, { status: Legis.QUEUED }))
      .filter((p) => p.submitted_at)
      .sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at) || Number(a.id) - Number(b.id));
    const recentMagnitude = await this._recentMagnitude(client, s);
    const ctx = { snapshot: s.snapshot, state: s.state, current: s.decisions, model, recentMagnitude };
    let projected = 0;
    return rows.map((r) => {
      const isOpen = ProposalUi.OPEN.includes(r.status);
      const project = isOpen && projected < UI_PROJECT_MAX;
      if (project) projected += 1;
      const at = q.findIndex((x) => String(x.id) === String(r.id));
      const ahead = (at >= 0 ? q.slice(0, at) : q).filter((x) => String(x.id) !== String(r.id));
      return ProposalUi.proposalUi(r, { ...ctx, ahead, project });
    });
  }

  /** executing → completed quando passa o prazo de implantação da proposta. */
  static async _complete(client, s, now) {
    if (!modelOf(s).LEGISLATIVE) return [];
    const at = now.toISOString();
    const done = [];
    for (const p of await SimStorage.listProposals(client, s.id, { status: ["executing"] })) {
      if (p.executed_month != null && s.state.month >= p.executed_month - 1 + p.duration_months) {
        await SimStorage.updateProposal(client, Legis.transition(p, "completed", { at, month: s.state.month }));
        done.push({ id: String(p.id), code: p.code });
      }
    }
    return done;
  }

  // ─── Mercado de empresas (fatia A7) ───────────────────────────────────────

  /** Cria os 24 projetos da temporada na primeira vez (idempotente). Só modelos com MARKET. */
  static async _ensureMarket(db, season) {
    const model = Rules.modelFor(season.model_version);
    if (!model.MARKET) return;
    if ((await SimStorage.countMarket(db, season.id)) > 0) return;
    const start = new Date(season.starts_at);
    const end = new Date(season.ends_at);
    const days = Math.round((end - start) / 86400000);
    const p = localParts(start);
    const at = (d) => { const t = localMidnight(p.y, p.m, d); return t > end ? end : t; };
    const rows = Market.seasonProjects(season.id, days, model.MARKET).map((x) => ({ ...x, opens_at: at(x.open_day), closes_at: at(x.close_day) }));
    await SimStorage.ensureMarket(db, season.id, rows);
  }

  /** Fatores, nota sem pacote e convite de uma sessão para um projeto. */
  static _baseFit(s, spec, model) {
    const base = { ...BASE_OFFER, land: !!spec.needs_land };
    const factors = Market.cityFactors(s.snapshot, s.state, spec, base);
    const ev = Market.evaluate(spec, factors, base, { market: model.MARKET });
    return { invited: Market.invites(spec, factors, model.MARKET), ev };
  }

  /**
   * GET /me/market — os projetos da temporada com critérios e pesos públicos,
   * a compatibilidade da cidade (sem pacote), o convite, a própria
   * candidatura e, depois da resolução, os municípios contemplados (sem as
   * ofertas: elas são privadas). E os projetos já ganhos, com a fase.
   */
  static async market(user, { now = new Date() } = {}) {
    return runWithLogs(log, "market", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const model = modelOf(s);
        const head = { model_version: s.model_version, season_id: s.season_id, month: s.state.month, months: model.months };
        if (!model.MARKET) { out = { ...head, market_available: false, projects: [], my_projects: [], legal: null, limits: null }; return s; }
        if (!officeOf(s).market) {
          out = { ...head, market_available: false, reason: "mercado_indisponivel_no_cargo", note: "O leilão de projetos de empresas é municipal: governador(a) e presidente não disputam vagas.", projects: [], my_projects: [], legal: null, limits: null };
          return s;
        }
        await this._ensureMarket(client, season);
        const projects = await SimStorage.listProjects(client, season.id);
        const mine = new Map((await SimStorage.listBids(client, { sessionId: s.id })).map((b) => [String(b.project_id), b]));
        out = {
          ...head,
          market_available: true,
          legal: model.MARKET.legal,
          limits: { max_open_bids: model.MARKET.maxOpenBids, max_revisions: model.MARKET.maxRevisions },
          projects: projects.map((p) => {
            const fit = this._baseFit(s, p.spec, model);
            const my = mine.get(String(p.id));
            return {
              id: String(p.id), key: p.key, type: { key: p.type, label: p.spec.label }, sector: p.sector, sector_label: Market.SECTOR_LABEL[p.sector],
              building: p.spec.building, company: p.spec.company, capex_cents: p.spec.capex_cents, jobs: p.spec.jobs, jobs_build: p.spec.jobs_build,
              demands: p.spec.demands, months: p.spec.months, tax_year_cents: p.spec.tax_year_cents, externalities: p.spec.externalities,
              needs_land: p.spec.needs_land, slots: p.slots, window: windowOf(p, now), criteria: p.spec.criteria,
              fit: { score: fit.ev.score, fit: fit.ev.fit, compatible: fit.ev.compatible, eliminated: fit.ev.eliminated, missing: fit.ev.missing, factors: fit.ev.factors },
              invited: fit.invited,
              invitation: fit.invited ? { message: `A ${p.spec.company.name} vê ${s.snapshot.nome} como candidata compatível e convida a cidade a apresentar proposta. O convite não garante a vaga.` } : null,
              bids_count: p.bids_count,
              my_bid: my ? bidView(my) : null,
              result: p.status === "resolved" ? p.resolution : null,
            };
          }),
          my_projects: Market.cityProjects(s.state),
        };
        return s;
      });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /**
   * POST /me/market/bids — candidatura (prospecção ativa) ou revisão da
   * própria, com a janela aberta. Validada por cargo (só tributo municipal)
   * e orçamento (infraestrutura ≤ caixa disponível). A empresa responde na
   * hora com a nota e uma mensagem/contraproposta; o resultado sai só na
   * meia-noite do fecho da janela. `client_key` = idempotência.
   */
  static async bid(user, body = {}, { now = new Date() } = {}) {
    return runWithLogs(log, "marketBid", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const fail = (error, statusCode, code) => { out = { error, statusCode, ...(code ? { code } : {}) }; };
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const model = modelOf(s);
        if (!model.MARKET) { fail("O mercado de empresas começa nas temporadas do modelo 2027.2.", 409, "mercado_indisponivel_no_modelo"); return s; }
        if (!officeOf(s).market) { fail("O leilão de projetos de empresas é municipal: este cargo não disputa vagas.", 409, "mercado_indisponivel_no_cargo"); return s; }
        if (s.state.month >= model.months) { fail("A temporada já terminou para esta cidade.", 409); return s; }
        const key = body.client_key == null ? null : String(body.client_key);
        if (key != null && !/^[\w-]{1,64}$/.test(key)) { fail("client_key inválida (até 64 letras, números, _ ou -).", 400); return s; }
        if (key) {
          const ex = await SimStorage.bidByClientKey(client, s.id, key);
          if (ex) { out = { bid: bidView(ex), idempotent: true }; return s; }
        }
        if (!/^\d{1,18}$/.test(String(body.project_id ?? ""))) { fail("project_id inválido.", 400); return s; }
        await this._ensureMarket(client, season);
        const p = await SimStorage.getProject(client, String(body.project_id));
        if (!p || p.season_id !== s.season_id) { fail("Projeto não encontrado nesta temporada.", 404); return s; }
        const w = windowOf(p, now);
        if (w.status === "em_breve") { fail("A janela de candidatura deste projeto ainda não abriu.", 409, "janela_nao_abriu"); return s; }
        if (w.status === "encerrada") { fail("A janela de candidatura deste projeto já fechou.", 409, "janela_fechada"); return s; }
        const v = Market.validateOffer(body.offer, p.spec, model.MARKET);
        if (v.error) { fail(v.error, 400, v.code); return s; }
        const cap = Legis.capacity(s.snapshot, s.state, model);
        if (v.offer.infra_cents > cap.available_cents) {
          fail("A infraestrutura oferecida passa do caixa disponível (caixa + crédito − reservado).", 409, "sem_caixa"); return s;
        }
        const prev = await SimStorage.bidOf(client, s.id, p.id);
        if (prev && prev.status === "submitted" && prev.revision >= model.MARKET.maxRevisions) {
          fail(`Cada candidatura aceita até ${model.MARKET.maxRevisions} versões.`, 409, "limite_revisoes"); return s;
        }
        if ((!prev || prev.status !== "submitted") && (await SimStorage.countOpenBids(client, s.id)) >= model.MARKET.maxOpenBids) {
          fail(`No máximo ${model.MARKET.maxOpenBids} candidaturas em disputa ao mesmo tempo.`, 409, "limite_candidaturas"); return s;
        }
        const { invited } = this._baseFit(s, p.spec, model);
        const factorsFor = (o) => Market.cityFactors(s.snapshot, s.state, p.spec, o);
        const evaluation = { ...Market.evaluate(p.spec, factorsFor(v.offer), v.offer, { invited, market: model.MARKET }), cost: v.cost, month: s.state.month };
        const feedback = Market.feedback(p.spec, evaluation, v.offer, factorsFor, model.MARKET);
        const at = now.toISOString();
        let row;
        if (prev) {
          row = await SimStorage.updateBid(client, prev.id, {
            status: "submitted", offer: v.offer, evaluation, feedback, invited, requires_law: v.requires_law,
            revision: prev.revision + 1, submitted_at: at,
          });
        } else {
          row = await SimStorage.insertBid(client, {
            projectId: p.id, sessionId: s.id, cod: s.cod_municipio, offer: v.offer, evaluation, feedback, invited,
            requiresLaw: v.requires_law, clientKey: key, at,
          });
        }
        out = { bid: bidView(row) };
        return s;
      }, { write: true });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /** POST /me/market/bids/:id/withdraw — retira a candidatura enquanto a janela está aberta. */
  static async withdrawBid(user, id, { now = new Date() } = {}) {
    if (!/^\d{1,18}$/.test(String(id))) return { error: "id inválido.", statusCode: 400 };
    return runWithLogs(log, "marketWithdraw", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      let out = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        const b = await SimStorage.getBid(client, s.id, String(id));
        if (!b) { out = { error: "Candidatura não encontrada.", statusCode: 404 }; return s; }
        const p = await SimStorage.getProject(client, b.project_id);
        if (b.status !== "submitted" || windowOf(p, now).status !== "aberta") {
          out = { error: "Só dá para retirar candidatura em disputa, com a janela aberta.", statusCode: 409, code: "transicao_invalida" }; return s;
        }
        const row = await SimStorage.updateBid(client, b.id, { ...b, status: "withdrawn" });
        out = { bid: bidView(row) };
        return s;
      }, { write: true });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /**
   * RESOLUÇÃO (fase do tique, antes das sessões): cada projeto com a janela
   * fechada, na própria transação e TRAVADO (lock por projeto; outra
   * instância pula). Fila = compatíveis por nota desc, desempate
   * sha256(semente:id) asc. Cada candidata passa pelos portões do dia:
   * temporada em curso, um município por projeto, caixa (infraestrutura ≤
   * disponível − o já ganho e não incorporado) e Câmara (renúncia acumulada ≤
   * teto da receita própria, quando a oferta exige lei). Caiu num portão =
   * `frustrated` com o motivo, e a vaga vai para a próxima (reclassificação).
   * O banco ainda garante uma instalação por vaga (índice único parcial).
   */
  static async _resolveMarket(now) {
    let resolved = 0;
    for (const id of await SimStorage.dueProjectIds(pool, now)) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const p = await SimStorage.lockProject(client, id);
        if (!p) { await client.query("ROLLBACK"); continue; }
        const season = await SimStorage.getSeason(client, p.season_id);
        const model = Rules.modelFor(season.model_version);
        const M = model.MARKET;
        const bids = await SimStorage.listBids(client, { projectId: p.id, status: ["submitted"] });
        const queue = Market.rankBids(p, bids);
        const winners = [];
        const takenCod = new Set();
        let reclassified = 0;
        const settled = new Set();
        for (const b of queue) {
          if (winners.length >= p.slots) break;
          const s = await SimStorage.sessionById(client, b.session_id);
          let reason = null;
          if (!s || s.state.month >= Rules.modelFor(s.model_version).months) reason = "temporada_encerrada";
          else if (takenCod.has(Number(b.cod_municipio))) reason = "municipio_ja_contemplado";
          else {
            const pend = await SimStorage.unappliedWins(client, s.id);
            const pendInfra = pend.reduce((a, w) => a + (w.offer.infra_cents || 0), 0);
            const cap = Legis.capacity(s.snapshot, s.state, model);
            if (b.offer.infra_cents > cap.available_cents - pendInfra) reason = "sem_caixa";
            else if (b.requires_law) {
              const pendRen = pend.reduce((a, w) => a + Market.renunciaYear(w.project_spec, w.offer, M), 0);
              const total = Market.committedRenunciaCents(s.state, M) + pendRen + Market.renunciaYear(p.spec, b.offer, M);
              if (total > Math.round(s.snapshot.own * 100 * (M.renunciaMaxPctOwn / 100))) reason = "renuncia_sem_compensacao";
            }
          }
          settled.add(b.id);
          if (reason) { reclassified += 1; await SimStorage.settleBid(client, b.id, { status: "frustrated", reason }); continue; }
          const slot = winners.length + 1;
          await SimStorage.settleBid(client, b.id, { status: "won", slot, reason: "vaga" });
          takenCod.add(Number(b.cod_municipio));
          winners.push({ slot, score: b.evaluation.score, municipio: { cod: s.cod_municipio, nome: s.snapshot.nome, uf: s.snapshot.uf } });
        }
        for (const b of bids) {
          if (settled.has(b.id)) continue;
          await SimStorage.settleBid(client, b.id, { status: "lost", reason: b.evaluation?.compatible ? "nota_menor" : "incompativel" });
        }
        await SimStorage.resolveProject(client, p.id, {
          resolved_at: now.toISOString(), slots: p.slots, filled: winners.length, candidates: bids.length,
          compatible: queue.length, reclassified, winners,
          rule: "compatíveis por nota (desempate sha256(semente:id) asc); portões no dia: temporada, município, caixa, Câmara (renúncia)",
        });
        await client.query("COMMIT");
        resolved += 1;
        log.info("market.resolve", { project: p.key, slots: p.slots, candidates: bids.length, filled: winners.length, reclassified });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        log.warn("market.resolve.fail", { id, error: err.message });
      } finally {
        client.release();
      }
    }
    return resolved;
  }

  /** Incorpora os projetos ganhos na sessão travada (começam no mês seguinte). */
  static async _applyWins(client, s) {
    if (!modelOf(s).MARKET) return [];
    const wins = await SimStorage.unappliedWins(client, s.id);
    if (!wins.length) return [];
    const state = { ...s.state, market: { projects: [...(s.state.market?.projects || [])] } };
    const out = [];
    for (const w of wins) {
      const rec = Market.awardRecord({ id: w.project_id, key: w.project_key, spec: w.project_spec }, w, state.month);
      state.market.projects.push(rec);
      await SimStorage.markApplied(client, w.id, state.month);
      out.push({ id: rec.id, key: rec.key, label: rec.label, company: rec.company.name, building: rec.building });
    }
    s._state = state;
    return out;
  }

  static startClock() {
    if (this._timer || process.env.POLITICS_SWEEPER === "off" || process.env.POLITICS_SIM_CLOCK === "off") return;
    // PF5b: o tique é o DIA do jogo (vira o mês das sessões e fecha a temporada):
    // não pode ser semanal. Padrão = acorda à 00:05 de São Paulo e, se o lote do
    // dia não fechou (sessão ocupada/falhou, outra instância), de novo em 10 min.
    // Sessão atrasada não quebra: quem joga roda o passo pendente ao gravar.
    // `POLITICS_SIM_CLOCK=interval` volta aos 10 min fixos de antes.
    if (require("../utils/moduleSchedule").simClockMode() === "daily") {
      this._scheduleDaily(90_000);
      log.info("clock.started", { mode: "daily" });
      return;
    }
    const first = setTimeout(() => void this.tick(), 90_000);
    if (first.unref) first.unref();
    this._timer = setInterval(() => void this.tick(), 10 * 60_000);
    if (this._timer.unref) this._timer.unref();
    log.info("clock.started", { mode: "interval" });
  }

  /** Quanto falta para a próxima 00:05 de São Paulo depois de `now`. */
  static msUntilNextLocalTick(now = new Date()) {
    const p = localParts(now);
    let t = localMidnight(p.y, p.m, p.d).getTime() + 5 * 60_000;
    if (t <= now.getTime()) t = localMidnight(p.y, p.m, p.d + 1).getTime() + 5 * 60_000;
    return t - now.getTime();
  }

  static _scheduleDaily(ms) {
    this._timer = setTimeout(async () => {
      let out = null;
      try {
        out = await this.tick();
      } catch {
        out = null;
      }
      const retry = !out || out.busy || out.pending !== false;
      this._scheduleDaily(retry ? 10 * 60_000 : this.msUntilNextLocalTick());
    }, ms);
    if (this._timer.unref) this._timer.unref();
  }

  /**
   * LER (padrão): só lê e marca `pending_results` se o tique de hoje ainda não
   * passou por ela. ESCREVER (`write: true`): trava a linha, roda antes o
   * passo do tique (mesmo código, idempotente) e depois `fn`, na mesma
   * transação. Sem sessão = null.
   */
  static async _withSession(season, idUser, now, fn, { write = false } = {}) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let s = await SimStorage.getSession(client, season.id, idUser, { forUpdate: write });
      if (!s) { await client.query("ROLLBACK"); return null; }
      if (write) {
        s = await this._step(client, s, now, targetMonth(seasonDates(season), now, modelOf(s).months));
        s.pending_results = false;
      } else {
        s.pending_results = await this._pending(client, season, s, now);
      }
      s = await fn(s, client);
      await client.query("COMMIT");
      return s;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

PoliticsSimulatorService._internal = { advance, decisionsFor, modelOf, rankingQuery, tickDay, mergeCounts };
module.exports = PoliticsSimulatorService;
