// src/services/PoliticsSimulatorService.js
// Simulador de Governo — a temporada do jogador (mig 751).
//
// O motor (`politics/simulator/engine.js`) é puro; aqui fica só o que toca o
// banco: inscrever, alcançar o mês da temporada e guardar decisões.
// O relógio é PREGUIÇOSO e idempotente: ler ou decidir leva a sessão até o
// mês-alvo da temporada (linha travada com FOR UPDATE; mês já jogado não roda
// de novo). A fatia 3 acrescenta o tique diário para quem não abre o jogo.

const pool = require("../databases");
const PoliticsStorage = require("../storages/PoliticsStorage");
const SimStorage = require("../storages/PoliticsSimStorage");
const PoliticsService = require("./PoliticsService");
const Engine = require("../politics/simulator/engine");
const MODEL = require("../politics/simulator/model");
const { seasonOf, targetMonth } = require("../politics/simulator/season");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PoliticsSimulatorService");

/** O que o motor recebe ao jogar um mês: as decisões guardadas, menos a
 * resposta de imprevisto que não é mais do imprevisto pendente. */
function decisionsFor(session, state) {
  const d = { ...session.decisions };
  if (!state.pending || d.eventChoice == null) d.eventChoice = null;
  const v = Engine.validateDecisions(d, session.snapshot, state, MODEL);
  return v.error ? Engine.defaultDecisions(session.snapshot) : v.decisions;
}

/** Leva a sessão (já travada) até `target`. Devolve a sessão atualizada. */
function advance(session, target) {
  let state = session.state;
  let decisions = session.decisions;
  while (state.month < target) {
    const d = decisionsFor({ ...session, decisions }, state);
    const hadPending = !!state.pending;
    state = Engine.stepMonth(session.snapshot, state, d, MODEL);
    // A resposta vale para UM imprevisto: depois de resolvido, sai.
    if (hadPending && decisions.eventChoice != null) decisions = { ...decisions, eventChoice: null };
  }
  return { ...session, state, decisions, month: state.month };
}

function view(season, session, now) {
  const result = Engine.scoreState(session.snapshot, session.state, MODEL);
  const pending = session.state.pending
    ? { ...session.state.pending, options: MODEL.EVENTS.find((e) => e.key === session.state.pending.key).options.map((o) => o.key) }
    : null;
  return {
    season: { id: season.id, starts_at: season.starts_at, ends_at: season.ends_at, model_version: season.model_version },
    session: {
      id: session.id,
      cod_municipio: session.cod_municipio,
      municipio: { nome: session.snapshot.nome, uf: session.snapshot.uf },
      month: session.state.month,
      target_month: targetMonth({ startsAt: new Date(season.starts_at), endsAt: new Date(season.ends_at) }, now, MODEL.months),
      months: MODEL.months,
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
    const { VERSION, ENVELOPES, FLOORS, LIMITS, RELATIONSHIPS, ECONOMY, PROGRAMS, EVENTS, SCORE_MAP, SCORE_WEIGHTS, SCORE, calibrationNotes } = MODEL;
    return { version: VERSION, envelopes: ENVELOPES, floors: FLOORS, limits: LIMITS, relationships: RELATIONSHIPS, economy: ECONOMY,
      programs: PROGRAMS, events: EVENTS, score_map: SCORE_MAP, score_weights: SCORE_WEIGHTS, score: SCORE, calibration_notes: calibrationNotes };
  }

  static async enroll(user, { now = new Date() } = {}) {
    return runWithLogs(log, "enroll", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), MODEL.VERSION);
      const existing = await SimStorage.getSession(pool, season.id, user.id_user);
      if (existing) return this.me(user, { now });

      const { residence } = await PoliticsStorage.cityOfUser(pool, user.id_user);
      if (!residence) {
        return { error: "Informe Estado e Município no Editar perfil para jogar na sua cidade.", statusCode: 409, code: "sem_cidade" };
      }
      const status = await PoliticsService.getMunicipio(residence.cod_municipio);
      if (status.error) return status;
      const snapshot = Engine.snapshotFromStatus(status, MODEL);
      if (snapshot.error) return { error: snapshot.error, statusCode: 422, code: snapshot.code };

      const seed = Engine.seedFor(season.id, snapshot.cod);
      const state = Engine.initState(snapshot, seed, MODEL);
      await SimStorage.insertSession(pool, {
        seasonId: season.id, idUser: user.id_user, cod: snapshot.cod, seed, modelVersion: MODEL.VERSION,
        snapshot, state, decisions: Engine.defaultDecisions(snapshot), month: 0,
      });
      return this.me(user, { now });
    });
  }

  /** A sessão do jogador na temporada atual, já no mês-alvo. */
  static async me(user, { now = new Date() } = {}) {
    return runWithLogs(log, "me", () => ({ id_user: user?.id_user }), async () => {
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), MODEL.VERSION);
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
      const season = await SimStorage.ensureSeason(pool, seasonOf(now), MODEL.VERSION);
      let invalid = null;
      const session = await this._withSession(season, user.id_user, now, async (s, client) => {
        if (s.state.month >= MODEL.months) { invalid = { error: "A temporada já terminou para esta cidade.", statusCode: 409 }; return s; }
        const v = Engine.validateDecisions(body, s.snapshot, s.state, MODEL);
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
   * Trava a sessão, alcança o mês-alvo, grava o progresso e roda `fn`
   * na mesma transação. Sem sessão = null.
   */
  static async _withSession(season, idUser, now, fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let s = await SimStorage.getSession(client, season.id, idUser, { forUpdate: true });
      if (!s) { await client.query("ROLLBACK"); return null; }
      const target = targetMonth({ startsAt: new Date(season.starts_at), endsAt: new Date(season.ends_at) }, now, MODEL.months);
      if (s.state.month < target) {
        s = advance(s, target);
        const r = Engine.scoreState(s.snapshot, s.state, MODEL);
        await SimStorage.saveProgress(client, s.id, {
          state: s.state, decisions: s.decisions, month: s.state.month, score: r.score, auditHash: r.auditHash,
        });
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

PoliticsSimulatorService._internal = { advance, decisionsFor };
module.exports = PoliticsSimulatorService;
