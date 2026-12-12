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
const { seasonOf, targetMonth } = require("../politics/simulator/season");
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
    const { VERSION, ENVELOPES, FLOORS, LIMITS, RELATIONSHIPS, ECONOMY, PROGRAMS, EVENTS, SCORE_MAP, SCORE_WEIGHTS, SCORE, calibrationNotes, ACTIONS, SECTORS } = Rules.modelFor(Rules.CURRENT);
    return { version: VERSION, envelopes: ENVELOPES, floors: FLOORS, limits: LIMITS, relationships: RELATIONSHIPS, economy: ECONOMY,
      programs: PROGRAMS, events: EVENTS, score_map: SCORE_MAP, score_weights: SCORE_WEIGHTS, score: SCORE, calibration_notes: calibrationNotes,
      actions: ACTIONS || [], sectors: SECTORS || {} };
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
        const v = Engine.validateDecisions(body, s.snapshot, s.state, modelOf(s));
        if (v.error) { invalid = { error: v.error, statusCode: 400 }; return s; }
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
        const res = await this._advanceById(id, season.id, target);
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

  static async _advanceById(id, currentSeasonId, target) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const s = await SimStorage.lockSessionById(client, id);
      if (!s) { await client.query("ROLLBACK"); return "skipped"; }
      const closing = s.season_id !== currentSeasonId;
      const goal = closing ? modelOf(s).months : target;
      if (s.state.month >= goal) { await client.query("ROLLBACK"); return "skipped"; }
      await this._save(client, advance(s, goal));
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
        if (found && found.state.month < modelOf(found).months) await this._advanceById(found.id, current.id, 0);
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
      const target = targetMonth(seasonDates(season), now, modelOf(s).months);
      if (s.state.month < target) {
        s = advance(s, target);
        await this._save(client, s);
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
