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
const { seasonOf, targetMonth } = require("../politics/simulator/season");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PoliticsSimulatorService");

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
    const { VERSION, ENVELOPES, FLOORS, LIMITS, RELATIONSHIPS, ECONOMY, PROGRAMS, EVENTS, SCORE_MAP, SCORE_WEIGHTS, SCORE, calibrationNotes } = Rules.modelFor(Rules.CURRENT);
    return { version: VERSION, envelopes: ENVELOPES, floors: FLOORS, limits: LIMITS, relationships: RELATIONSHIPS, economy: ECONOMY,
      programs: PROGRAMS, events: EVENTS, score_map: SCORE_MAP, score_weights: SCORE_WEIGHTS, score: SCORE, calibration_notes: calibrationNotes };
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
      state: s.state, decisions: s.decisions, month: s.state.month, score: r.score, auditHash: r.auditHash,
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

PoliticsSimulatorService._internal = { advance, decisionsFor, modelOf };
module.exports = PoliticsSimulatorService;
