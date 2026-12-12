// src/services/PoliticsSimulatorService.js
// Simulador de Governo — a temporada do jogador (mig 751).
//
// O motor (`politics/simulator/engine.js`) é puro; aqui fica só o que toca o
// banco: inscrever, alcançar o mês da temporada e guardar decisões.
// O relógio é PREGUIÇOSO e idempotente: ler ou decidir leva a sessão até o
// mês-alvo da temporada (linha travada com FOR UPDATE; mês já jogado não roda
// de novo). O tique (`tick`, a cada 10 min) faz o mesmo para quem não abre o
// jogo e fecha as temporadas encerradas.

const pool = require("../databases");
const PoliticsStorage = require("../storages/PoliticsStorage");
const SimStorage = require("../storages/PoliticsSimStorage");
const PoliticsService = require("./PoliticsService");
const Engine = require("../politics/simulator/engine");
const Rules = require("../politics/simulator/rules");
const Sectors = require("../politics/simulator/sectors");
const Legis = require("../politics/simulator/legislative");
const { seasonOf, targetMonth, localDayIndex } = require("../politics/simulator/season");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PoliticsSimulatorService");

const UFS = new Set("AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" "));
const SEASON_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const RANK_CACHE_MS = 60_000;
const rankCache = new Map(); // chave da consulta → { at, rows }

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
  const limit = Math.min(100, Math.max(1, Number.parseInt(q.limit, 10) || 50));
  const page = Math.min(1000, Math.max(1, Number.parseInt(q.page, 10) || 1));
  return { scope, season, uf, cod, limit, page, offset: (page - 1) * limit };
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

/** Proposta como a API devolve (a revisão mais nova é o documento vigente). */
function proposalView(p) {
  const rev = p.revisions[p.revisions.length - 1] || null;
  return {
    id: p.id, number: p.number, code: p.code, kind: p.kind, sector: p.sector, status: p.status, changes: p.changes,
    document: rev ? rev.document : null, document_hash: rev ? rev.hash : null, revision: rev ? rev.revision : 0,
    revisions: p.revisions.map((r) => ({ revision: r.revision, hash: r.hash, at: r.at })),
    amendment: p.amendment, opinion: p.opinion, trail: p.trail,
    cost_initial_cents: Number(p.cost_initial_cents), cost_monthly_cents: Number(p.cost_monthly_cents),
    created_month: p.created_month, executed_month: p.executed_month,
    submitted_at: p.submitted_at, voted_at: p.voted_at, created_at: p.created_at,
  };
}

function seasonDates(season) {
  return { startsAt: new Date(season.starts_at), endsAt: new Date(season.ends_at) };
}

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
      penalties: session.state.penalties,
      economy: { pib_index: session.state.pibIdx, trend_index: session.state.trendIdx },
      result,
    },
  };
}

class PoliticsSimulatorService {
  /** A tabela pública do modelo (o jogador vê de onde sai cada número). */
  static model() {
    const { VERSION, ENVELOPES, FLOORS, LIMITS, RELATIONSHIPS, ECONOMY, PROGRAMS, EVENTS, SCORE_MAP, SCORE_WEIGHTS, SCORE, calibrationNotes, ACTIONS, SECTORS, LEGISLATIVE } = Rules.modelFor(Rules.CURRENT);
    return { version: VERSION, envelopes: ENVELOPES, floors: FLOORS, limits: LIMITS, relationships: RELATIONSHIPS, economy: ECONOMY,
      programs: PROGRAMS, events: EVENTS, score_map: SCORE_MAP, score_weights: SCORE_WEIGHTS, score: SCORE, calibration_notes: calibrationNotes,
      actions: ACTIONS || [], sectors: SECTORS || {}, legislative: LEGISLATIVE || null };
  }

  static async enroll(user, { now = new Date() } = {}) {
    return runWithLogs(log, "enroll", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const existing = await SimStorage.getSession(pool, season.id, user.id_user);
      if (existing) return this.me(user, { now });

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
        return { season, session: null, can_enroll: !!residence, starting_municipio: residence };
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
      });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      if (invalid) return invalid;
      return view(season, session, now);
    });
  }

  /**
   * O RELÓGIO (a cada 10 min, advisory lock próprio): empurra as sessões da
   * temporada atual até o mês-alvo e FECHA as das temporadas encerradas
   * (48 meses + nota final). Uma transação por sessão; linha ocupada fica
   * para o próximo tique. Teto de tempo para não segurar o processo.
   */
  static async tick({ now = new Date(), limit = 500, budgetMs = 60_000 } = {}) {
    const client = await pool.connect();
    let locked = false;
    const out = { advanced: 0, closed: 0, skipped: 0 };
    try {
      const r = await client.query(`SELECT pg_try_advisory_lock(hashtext('politics_simulator_clock')) AS ok`);
      locked = !!r.rows[0]?.ok;
      if (!locked) return out;
      const season = await SimStorage.ensureSeason(client, seasonOf(now), Rules.CURRENT);
      const months = Rules.modelFor(season.model_version).months;
      const target = targetMonth(seasonDates(season), now, months);
      const ids = await SimStorage.dueSessionIds(client, { seasonId: season.id, target, months, limit });
      const t0 = Date.now();
      for (const id of ids) {
        if (Date.now() - t0 > budgetMs) break;
        const res = await this._advanceById(id, season.id, target, now);
        out[res] += 1;
      }
      if (ids.length) log.info("clock.tick", { season: season.id, target, ...out });
      return out;
    } catch (e) {
      log.error("clock.fail", { error: e.message });
      return out;
    } finally {
      if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext('politics_simulator_clock'))`).catch(() => {});
      client.release();
    }
  }

  static async _advanceById(id, currentSeasonId, target, now = new Date()) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const s = await SimStorage.lockSessionById(client, id);
      if (!s) { await client.query("ROLLBACK"); return "skipped"; }
      const closing = s.season_id !== currentSeasonId;
      const goal = closing ? modelOf(s).months : target;
      if (s.state.month >= goal) { await client.query("ROLLBACK"); return "skipped"; }
      const voted = await this._legislate(client, s, now);
      const done = advance(voted, goal);
      await this._save(client, done);
      await this._complete(client, done, now);
      if (closing) await this._legislate(client, done, now);
      await client.query("COMMIT");
      return closing ? "closed" : "advanced";
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      log.warn("clock.session.fail", { id, error: err.message });
      return "skipped";
    } finally {
      client.release();
    }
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
    const key = JSON.stringify([q.season, q.uf, q.cod, q.limit, q.offset]);
    const hit = rankCache.get(key);
    let rows;
    if (hit && Date.now() - hit.at < RANK_CACHE_MS) rows = hit.rows;
    else {
      rows = await SimStorage.ranking(pool, { seasonId: q.season, uf: q.uf, cod: q.cod, limit: q.limit, offset: q.offset });
      if (rankCache.size > 500) rankCache.clear();
      rankCache.set(key, { at: Date.now(), rows });
    }
    const hasMore = rows.length > q.limit;
    return {
      season: q.season, scope: q.scope, uf: q.uf, ibge: q.cod, page: q.page, limit: q.limit, has_more: hasMore,
      tiebreak: ["score desc", "gross desc", "audit_hash asc"],
      items: rows.slice(0, q.limit).map((r, i) => ({
        position: q.offset + i + 1,
        score: r.score, gross: r.gross, month: r.month, model_version: r.model_version, audit_hash: r.audit_hash,
        municipio: { cod: r.cod_municipio, nome: r.nome, uf: r.uf },
        player: { username: r.username, display_name: r.display_name || r.username, avatar_url: r.avatar_url || null },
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
        if (found && found.state.month < modelOf(found).months) await this._advanceById(found.id, current.id, 0, now);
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
      return {
        session: {
          id: s.id, cod_municipio: s.cod_municipio, municipio: { nome: s.snapshot.nome, uf: s.snapshot.uf },
          season_id: season.id, model_version: s.model_version,
        },
        hud: {
          role: "prefeito",
          month: s.state.month,
          monthsTotal: model.months,
          treasury_cents: s.state.cashCents ?? null,
          popularity: null,
          trust: null,
          rank: pos ? pos.nacional : null,
          xp: 0,
          level: 1,
          pending_results: false,
        },
        buildings: Sectors.cityBuildings(s.snapshot, s.state, s.decisions, model),
      };
    });
  }

  /** GET /me/sector/:sector — por enquanto só "saude" (os outros na A6). */
  static async sector(user, sector, { now = new Date() } = {}) {
    if (!Sectors.SECTOR_IDS.includes(sector)) return { error: "Setor desconhecido.", statusCode: 400 };
    if (!Sectors.READY.includes(sector)) return { error: "Este setor ainda não abriu no simulador.", statusCode: 404, code: "setor_em_breve" };
    return runWithLogs(log, "sector", () => ({ id_user: user?.id_user, sector }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), Rules.CURRENT);
      const s = await this._withSession(season, user.id_user, now, (x) => x);
      if (!s) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      const model = modelOf(s);
      return {
        month: s.state.month, model_version: s.model_version,
        ...Sectors.healthSector(s.snapshot, s.state, s.decisions, model),
      };
    });
  }

  /**
   * POST /me/preview — projeção contrafactual SEM commit: nada é gravado além
   * do relógio (que anda sozinho em qualquer leitura). Horizonte padrão 12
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
          if (ex) { out = { proposal: proposalView(ex), idempotent: true }; return s; }
        }
        const kind = String(body.kind || "");
        const sector = String(body.sector || "");
        const n = Legis.normalizeChanges(kind, sector, body.changes, model);
        if (n.error) { out = { error: n.error, statusCode: n.statusCode || 400, ...(n.code ? { code: n.code } : {}) }; return s; }
        const at = now.toISOString();
        const month = s.state.month;
        for (const old of await SimStorage.listProposals(client, s.id, { status: ["generated"] })) {
          if (old.kind !== kind || old.sector !== sector) continue;
          await SimStorage.updateProposal(client, Legis.transition(old, "cancelled", { at, month, note: "substituida" }));
        }
        const number = await SimStorage.nextProposalNumber(client, s.id, kind);
        const code = `${Legis.KIND_INFO[kind].prefix} nº ${number}/${s.season_id}`;
        const cost = Legis.costs(s.snapshot, s.state, s.decisions, n.changes, model);
        const document = Legis.buildDocument(kind, sector, n.changes, cost, {
          code, number, seasonId: s.season_id, month, municipio: { cod: s.cod_municipio, nome: s.snapshot.nome, uf: s.snapshot.uf }, revision: 1,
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
        out = { proposal: proposalView(row) };
        return { ...s, decisions };
      });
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
        out = {
          model_version: s.model_version,
          legislative_available: !!model.LEGISLATIVE,
          month: s.state.month,
          items: rows.map(proposalView),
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
        out = { proposal: proposalView(p) };
        return s;
      });
      if (!session) return { error: "Inscreva-se na temporada primeiro.", statusCode: 404 };
      return out;
    });
  }

  /**
   * A VOTAÇÃO da meia-noite (preguiçosa, idempotente): na sessão já travada,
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
    const done = await SimStorage.listProposals(client, s.id, { status: ["executing", "completed"] });
    const recentMagnitude = done.filter((p) => p.executed_month != null && p.executed_month > month - 12).reduce((a, p) => a + Number(p.magnitude), 0);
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
        });
        p.amendment = { changes: res.amendment, document, hash: Legis.documentHash(document), proposed_at: at };
      }
      await SimStorage.updateProposal(client, p);
    }
    const decisions = r.decisions;
    if (Legis.canonical(decisions) !== Legis.canonical(s.decisions)) await SimStorage.saveDecisions(client, s.id, decisions);
    log.info("legislative.vote", { session: s.id, month, voted: r.results.length, approved: r.results.filter((x) => x.result === "approved").length });
    return { ...s, decisions };
  }

  /** executing → completed quando passa o prazo de implantação da proposta. */
  static async _complete(client, s, now) {
    if (!modelOf(s).LEGISLATIVE) return;
    const at = now.toISOString();
    for (const p of await SimStorage.listProposals(client, s.id, { status: ["executing"] })) {
      if (p.executed_month != null && s.state.month >= p.executed_month - 1 + p.duration_months) {
        await SimStorage.updateProposal(client, Legis.transition(p, "completed", { at, month: s.state.month }));
      }
    }
  }

  static startClock() {
    if (this._timer || process.env.POLITICS_SWEEPER === "off" || process.env.POLITICS_SIM_CLOCK === "off") return;
    const first = setTimeout(() => void this.tick(), 90_000);
    if (first.unref) first.unref();
    this._timer = setInterval(() => void this.tick(), 10 * 60_000);
    if (this._timer.unref) this._timer.unref();
    log.info("clock.started", {});
  }

  /**
   * Trava a sessão, alcança o mês-alvo, grava o progresso e roda `fn`
   * na mesma transação. Sem sessão = null.
   */
  static async _withSession(season, idUser, now, fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let s = await SimStorage.getSession(client, season.id, idUser, { forUpdate: true });
      if (!s) { await client.query("ROLLBACK"); return null; }
      s = await this._legislate(client, s, now);
      const target = targetMonth(seasonDates(season), now, modelOf(s).months);
      if (s.state.month < target) {
        s = advance(s, target);
        await this._save(client, s);
        await this._complete(client, s, now);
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

PoliticsSimulatorService._internal = { advance, decisionsFor, modelOf, rankingQuery };
module.exports = PoliticsSimulatorService;
