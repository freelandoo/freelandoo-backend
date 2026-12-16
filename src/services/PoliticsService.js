// src/services/PoliticsService.js
// A PLATAFORMA POLÍTICA (migs 474/475). Spec:
// docs/superpowers/specs/2026-11-30-politica-design.md.
//
// O feed, a vitrine (Serviços/Produtos), curtida, comentário e denúncia são a
// máquina de comunidade de sempre — aqui só mora o que é DA Política:
// residência, observatório (Status da Cidade), ranking de indicadores, a área
// do simulador e o varredor que importa os dados oficiais.

const pool = require("../databases");
const PlatformStorage = require("../storages/PlatformStorage");
const PoliticsStorage = require("../storages/PoliticsStorage");
const { TOPICS } = require("../utils/politicsTopics");
const { parseIbge } = require("../utils/politicsResidence");
const Catalog = require("../utils/politicsCatalog");
const { buildStatus, validateRule } = require("../utils/politicsStatus");
const sidra = require("../integrations/politics/sidra");
const siconfi = require("../integrations/politics/siconfi");
const transparencia = require("../integrations/politics/transparencia");
const aps = require("../integrations/politics/aps");
const segurancaEstadual = require("../integrations/politics/segurancaEstadual");
const Simulator = require("../politics/simulator/contracts");
const SimEngine = require("../politics/simulator/engine");
const SimModel = require("../politics/simulator/model");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PoliticsService");

const DAY_MS = 24 * 60 * 60 * 1000;
const SICONFI_STALE_DAYS = 30;
const SIDRA_STALE_DAYS = 7;
const RETENTION_YEARS = 5;
const UFS = new Set("AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" "));
const SIDRA_ALL = 0; // tb_pol_fetch.cod_municipio da importação em lote
// Portal da Transparência (com chave): Bolsa Família por cidade, emendas por ano.
const BF_SOURCE = "portal_bf";
const BF_STALE_DAYS = 30;
const BF_PER_TICK = 20;
const AMEND_SOURCE = "portal_emendas"; // + _AAAA, cod_municipio = SIDRA_ALL
const AMEND_STALE_DAYS = 7;
// Cobertura da Atenção Primária (API aberta do Ministério): lote mensal.
const APS_SOURCE = "datasus_aps";
const APS_STALE_DAYS = 15;
/** Anos de emenda sendo importados agora. */
const amendInflight = new Map();

/** Cidades sendo buscadas agora (duas aberturas da mesma página = uma busca). */
const inflight = new Map();
const MAX_INFLIGHT = 4;
let rulesSeeded = false;

function parseUf(raw) {
  const s = String(raw || "").trim().toUpperCase();
  return UFS.has(s) ? s : null;
}

function rulesSignature(rules) {
  return Object.keys(rules)
    .sort()
    .map((k) => `${k}:${rules[k].version}`)
    .join(",");
}

class PoliticsService {
  // ─── Plataforma ────────────────────────────────────────────────────────────
  static async getPlatform() {
    return runWithLogs(log, "getPlatform", () => ({}), async () => {
      const platform = await PlatformStorage.getOrCreatePlatform(pool, PlatformStorage.POLITICS_KIND);
      if (!platform) return { error: "Plataforma indisponível.", statusCode: 503 };
      return { community: platform };
    });
  }

  static topics() {
    return { topics: TOPICS };
  }

  // ─── Minha cidade (a do perfil) ────────────────────────────────────────────
  static async getResidence(user) {
    return PoliticsStorage.cityOfUser(pool, user.id_user);
  }

  // ─── Municípios ────────────────────────────────────────────────────────────
  static async searchMunicipios(query) {
    const limit = Math.min(Math.max(Number(query?.limit) || 20, 1), 50);
    const offset = Math.min(Math.max(Number(query?.offset) || 0, 0), 6000);
    const q = String(query?.q || "").trim().slice(0, 80) || null;
    const uf = parseUf(query?.uf);
    if (!q && !uf) return { items: [], has_more: false, ufs: await PoliticsStorage.listUfs(pool) };
    const rows = await PoliticsStorage.searchMunicipios(pool, { q, uf, limit, offset });
    return { items: rows.slice(0, limit), has_more: rows.length > limit };
  }

  /**
   * A PÁGINA UNIVERSAL do município: uma rota para os 5.571, pelo código IBGE.
   * Dado vencido ou ausente → busca agora (com teto de tempo); o que não vier
   * continua cinza e a tela diz que está indisponível.
   */
  static async getMunicipio(rawCod) {
    return runWithLogs(log, "getMunicipio", () => ({ cod: rawCod }), async () => {
      const cod = parseIbge(rawCod);
      if (!cod) return { error: "Código IBGE inválido.", statusCode: 400 };
      const muni = await PoliticsStorage.getMunicipio(pool, cod);
      if (!muni) return { error: "Município não encontrado.", statusCode: 404 };

      if (!rulesSeeded) {
        await PoliticsStorage.seedRules(pool, Catalog.INDICATORS);
        rulesSeeded = true;
      }
      await this._refreshIfStale(cod, { budgetMs: 25_000 });

      const [observations, rules] = await Promise.all([
        PoliticsStorage.observationsOf(pool, cod),
        PoliticsStorage.activeRules(pool),
      ]);
      const status = buildStatus({
        observations,
        rules,
        live: {
          portal_transparencia: transparencia.status(),
          // Roubos/furtos só existem onde o estado publica por município.
          seguranca_estadual: segurancaEstadual.STATES.includes(muni.uf) ? "active" : "no_state_source",
          seguranca_estadual_furtos: segurancaEstadual.FURTO_STATES.includes(muni.uf) ? "active" : "no_state_source",
        },
      });
      await PoliticsStorage.saveStatus(pool, cod, {
        color: status.overall.color,
        counts: status.overall.counts,
        signature: rulesSignature(rules),
      });
      const updatedAt = observations.reduce((max, o) => (!max || o.fetched_at > max ? o.fetched_at : max), null);
      return {
        municipio: muni,
        updated_at: updatedAt,
        ...status,
        disclaimer:
          "Classificação calculada por regras públicas sobre dados oficiais. Não é juízo sobre pessoas nem sobre gestores.",
      };
    });
  }

  /** Busca SICONFI (e SIDRA da cidade, se o lote nunca rodou) quando vencido. */
  static async _refreshIfStale(cod, { budgetMs }) {
    const now = Date.now();
    const jobs = [];
    const fin = await PoliticsStorage.lastFetch(pool, cod, "siconfi");
    const finStale = !fin || now - new Date(fin.fetched_at).getTime() > SICONFI_STALE_DAYS * DAY_MS;
    // Teto de buscas simultâneas no Tesouro: com a fila cheia a página abre
    // com o que tem e o varredor completa depois (nunca enxurrada para fora).
    if (finStale && (inflight.has(cod) || inflight.size < MAX_INFLIGHT)) {
      jobs.push(this.refreshSiconfi(cod));
    }
    const bulk = await PoliticsStorage.lastFetch(pool, SIDRA_ALL, "ibge_sidra");
    const own = await PoliticsStorage.lastFetch(pool, cod, "ibge_sidra");
    if (!bulk?.ok && (!own || now - new Date(own.fetched_at).getTime() > SIDRA_STALE_DAYS * DAY_MS)) {
      jobs.push(this.importSidra(cod));
    }
    if (transparencia.status() === "active") {
      const bf = await PoliticsStorage.lastFetch(pool, cod, BF_SOURCE);
      if (!bf || now - new Date(bf.fetched_at).getTime() > BF_STALE_DAYS * DAY_MS) {
        jobs.push(this._refreshBolsaFamilia(cod).catch((e) => log.warn("bf.fail", { cod, error: e.message })));
      }
    }
    if (!jobs.length) return;
    // Teto de tempo: o que não chegar a tempo continua em segundo plano e
    // aparece na próxima abertura. A página nunca espera para sempre.
    await Promise.race([Promise.allSettled(jobs), new Promise((r) => setTimeout(r, budgetMs))]);
  }

  static async refreshSiconfi(cod) {
    if (inflight.has(cod)) return inflight.get(cod);
    const job = (async () => {
      try {
        const res = await siconfi.fetchCity(cod);
        if (res) {
          await PoliticsStorage.upsertObservations(pool, res.observations.map((o) => ({ ...o, cod })), "siconfi");
        }
        await PoliticsStorage.markFetch(pool, cod, "siconfi", { ok: true, error: res ? null : "sem DCA entregue" });
      } catch (e) {
        log.warn("siconfi.fail", { cod, error: e.message });
        await PoliticsStorage.markFetch(pool, cod, "siconfi", { ok: false, error: e.message }).catch(() => {});
      } finally {
        inflight.delete(cod);
      }
    })();
    inflight.set(cod, job);
    return job;
  }

  /**
   * Bolsa Família do último mês publicado: o Portal publica com atraso, então
   * tenta 1, 2, 3 e 4 meses atrás e fica com o primeiro que vier. Prazo próprio
   * (`BF_SOURCE` em tb_pol_fetch), separado do Tesouro.
   */
  static async _refreshBolsaFamilia(cod) {
    if (transparencia.status() !== "active") return;
    try {
      for (let back = 1; back <= 4; back++) {
        const d = new Date();
        d.setUTCDate(1);
        d.setUTCMonth(d.getUTCMonth() - back);
        const mesAno = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const r = await transparencia.fetchBolsaFamilia(cod, mesAno);
        if (r.status !== "active") return;
        if (r.familias == null && r.valor == null) continue;
        const year = d.getUTCFullYear();
        const ref = `https://api.portaldatransparencia.gov.br/api-de-dados/novo-bolsa-familia-por-municipio?mesAno=${mesAno}&codigoIbge=${cod}`;
        const rows = [];
        if (r.familias != null) rows.push({ cod, key: "ass.bf_familias", year, value: r.familias, source_ref: ref });
        if (r.valor != null) rows.push({ cod, key: "ass.bf_valor", year, value: r.valor, source_ref: ref });
        await PoliticsStorage.upsertObservations(pool, rows, "portal_transparencia");
        await PoliticsStorage.markFetch(pool, cod, BF_SOURCE, { ok: true });
        return;
      }
      await PoliticsStorage.markFetch(pool, cod, BF_SOURCE, { ok: true, error: "sem dado nos últimos 4 meses" });
    } catch (e) {
      await PoliticsStorage.markFetch(pool, cod, BF_SOURCE, { ok: false, error: e.message }).catch(() => {});
      throw e;
    }
  }

  /** SIDRA: `scope` = "all" (lote nacional) ou um código. */
  static async importSidra(scope = "all") {
    const cod = scope === "all" ? SIDRA_ALL : Number(scope);
    try {
      const { observations, errors } = await sidra.fetchAll({ scope });
      const n = await PoliticsStorage.upsertObservations(pool, observations, "ibge_sidra");
      await PoliticsStorage.markFetch(pool, cod, "ibge_sidra", { ok: errors.length === 0, error: errors.join("; ") || null });
      log.info("sidra.imported", { scope, rows: n, errors: errors.length });
      return { rows: n, errors };
    } catch (e) {
      await PoliticsStorage.markFetch(pool, cod, "ibge_sidra", { ok: false, error: e.message }).catch(() => {});
      throw e;
    }
  }

  /**
   * Emendas do Portal da Transparência de um ano inteiro (precisa da chave).
   * ~450 páginas espaçadas pelo limite do Portal: ~6 min. Falhou no meio =
   * nada gravado (o ano entra inteiro ou não entra).
   */
  static async importAmendments(year) {
    if (transparencia.status() !== "active") return { status: "needs_key" };
    const src = `${AMEND_SOURCE}_${year}`;
    try {
      const index = await PoliticsStorage.ibgeIndex(pool);
      const res = await transparencia.fetchAmendmentsYear(year, (norm, uf) => index.get(`${uf}|${norm}`) || null);
      if (res.status !== "active") return res;
      const n = await PoliticsStorage.upsertObservations(pool, res.observations, "portal_transparencia");
      await PoliticsStorage.markFetch(pool, SIDRA_ALL, src, { ok: true });
      log.info("amendments.imported", { year, rows: n });
      return { status: "active", rows: n };
    } catch (e) {
      await PoliticsStorage.markFetch(pool, SIDRA_ALL, src, { ok: false, error: e.message }).catch(() => {});
      throw e;
    }
  }

  /** Cobertura APS da competência mais recente, todas as cidades de uma vez. */
  static async importAps() {
    try {
      const { comp, rows } = await aps.fetchLatest();
      if (!comp) throw new Error("nenhuma competência publicada nos últimos 6 meses");
      const cods = [...(await PoliticsStorage.ibgeIndex(pool)).values()];
      const n = await PoliticsStorage.upsertObservations(pool, aps.toObservations(comp, rows, cods), APS_SOURCE);
      await PoliticsStorage.markFetch(pool, SIDRA_ALL, APS_SOURCE, { ok: true });
      log.info("aps.imported", { comp, rows: n });
      return { comp, rows: n };
    } catch (e) {
      await PoliticsStorage.markFetch(pool, SIDRA_ALL, APS_SOURCE, { ok: false, error: e.message }).catch(() => {});
      throw e;
    }
  }

  /** Dispara o ano em segundo plano (a rota de admin não espera ~6 min). */
  static startAmendmentsImport(year) {
    if (transparencia.status() !== "active") return { status: "needs_key" };
    if (amendInflight.has(year)) return { status: "running", year };
    const job = this.importAmendments(year)
      .catch((e) => log.warn("amendments.fail", { year, error: e.message }))
      .finally(() => amendInflight.delete(year));
    amendInflight.set(year, job);
    return { status: "started", year };
  }

  // ─── Ranking, fontes, simulador ────────────────────────────────────────────
  static async ranking(query) {
    const limit = Math.min(Math.max(Number(query?.limit) || 50, 1), 100);
    const offset = Math.min(Math.max(Number(query?.offset) || 0, 0), 6000);
    const uf = parseUf(query?.uf);
    const rows = await PoliticsStorage.ranking(pool, { uf, limit, offset });
    return {
      items: rows.slice(0, limit).map((r, i) => ({ ...r, position: offset + i + 1 })),
      has_more: rows.length > limit,
      uf,
      disclaimer:
        "Ordem por quantidade de áreas que atendem às regras publicadas, entre as cidades já avaliadas. Não é juízo sobre gestores.",
    };
  }

  static async sources() {
    const rules = await PoliticsStorage.activeRules(pool);
    const live = { portal_transparencia: transparencia.status() };
    return {
      sources: Object.entries(Catalog.SOURCES).map(([key, s]) => ({ key, ...s, status: live[key] || s.status })),
      areas: Catalog.AREAS,
      indicators: Catalog.INDICATORS.map((i) => ({ ...i, active_rule: rules[i.key] || null })),
      spending: Catalog.SPENDING,
    };
  }

  static async simulator(user) {
    const residence = user?.id_user ? (await PoliticsStorage.cityOfUser(pool, user.id_user)).residence : null;
    return {
      status: "em_preparacao",
      name: "Freelandoo — Simulador de Governo",
      season: Simulator.SEASON,
      levels: Simulator.LEVELS,
      promotion: Simulator.PROMOTION,
      score_components: Simulator.SCORE_COMPONENTS,
      model_version: SimModel.VERSION,
      starting_municipio: residence,
      rules: [
        "Todo jogador começa no município onde mora.",
        "Cada jogador administra uma cópia independente da cidade.",
        "As condições iniciais vêm dos indicadores oficiais mais recentes.",
        "Uma temporada dura um mês real e representa quatro anos de gestão.",
        "O jogo nunca altera os dados oficiais do observatório.",
        "A classificação do jogo não comprova competência na gestão pública real.",
      ],
    };
  }

  /**
   * Prévia do motor: 48 meses de uma cidade real "sem mexer em nada" (o
   * orçamento do retrato). Só leitura: não grava nada, nem no observatório.
   */
  static async simulatorPreview(rawCod) {
    return runWithLogs(log, "simulatorPreview", () => ({ cod: rawCod }), async () => {
      const status = await this.getMunicipio(rawCod);
      if (status.error) return status;
      const snapshot = SimEngine.snapshotFromStatus(status);
      if (snapshot.error) return { error: snapshot.error, statusCode: 422 };
      const seed = SimEngine.seedFor("preview", snapshot.cod);
      const run = SimEngine.simulate(snapshot, { seed });
      if (run.error) return { error: run.error, statusCode: 500 };
      const indicators = Object.entries(snapshot.indicators).map(([key, i]) => ({
        key, start: i.value, end: run.state.values[key], color: i.color, direction: i.direction,
      }));
      return {
        model_version: SimModel.VERSION,
        municipio: status.municipio,
        months: run.state.month,
        budget: snapshot.base,
        indicators,
        events: run.state.events,
        penalties: run.state.penalties,
        result: run.result,
        notice: "Prévia sem decisões do jogador: o orçamento do retrato mantido por 4 anos simulados. Não é previsão da cidade real.",
      };
    });
  }

  // ─── Admin ─────────────────────────────────────────────────────────────────
  static async listRules() {
    const rules = await PoliticsStorage.activeRules(pool);
    return {
      rules: Catalog.INDICATORS.filter((i) => i.direction !== "none" && i.rule).map((i) => ({
        key: i.key,
        label: i.label,
        direction: i.direction,
        active: rules[i.key] || null,
      })),
    };
  }

  static async setRule(user, key, body) {
    const v = validateRule(key, body);
    if (v.error) return v;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const version = await PoliticsStorage.addRuleVersion(client, {
        key,
        green: v.green,
        yellow: v.yellow,
        id_user: user.id_user,
        note: String(body?.note || "").slice(0, 300) || null,
      });
      await client.query("COMMIT");
      return { key, version, history: await PoliticsStorage.ruleHistory(pool, key) };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  static async adminImport(body) {
    const what = String(body?.what || "");
    if (what === "sidra") return this.importSidra("all");
    if (what === "aps") return this.importAps();
    if (what === "amendments") {
      const year = Number(body?.year) || new Date().getUTCFullYear() - 1;
      if (year < 2014 || year > new Date().getUTCFullYear()) return { error: "Ano inválido." };
      return this.startAmendmentsImport(year);
    }
    if (what === "city") {
      const cod = parseIbge(body?.cod_municipio);
      if (!cod) return { error: "Código IBGE inválido." };
      await this.refreshSiconfi(cod);
      return { ok: true };
    }
    return { error: "Informe what = sidra | aps | amendments | city." };
  }

  // ─── Varredor ──────────────────────────────────────────────────────────────
  // Um tique a cada 10 min, com trava no banco (duas réplicas não importam o
  // mesmo lote): (1) regras v1; (2) SIDRA nacional se vencido; (3) SICONFI das
  // cidades mais antigas, devagar; (4) retratos com regra velha; (5) janela de
  // 5 anos.
  static async tick() {
    const client = await pool.connect();
    let locked = false;
    try {
      const r = await client.query(`SELECT pg_try_advisory_lock(hashtext('politics_sweeper')) AS ok`);
      locked = !!r.rows[0]?.ok;
      if (!locked) return;
      await PoliticsStorage.seedRules(pool, Catalog.INDICATORS);

      const bulk = await PoliticsStorage.lastFetch(pool, SIDRA_ALL, "ibge_sidra");
      if (!bulk || Date.now() - new Date(bulk.fetched_at).getTime() > SIDRA_STALE_DAYS * DAY_MS) {
        await this.importSidra("all").catch((e) => log.warn("sweep.sidra.fail", { error: e.message }));
      }

      const apsLast = await PoliticsStorage.lastFetch(pool, SIDRA_ALL, APS_SOURCE);
      if (!apsLast || Date.now() - new Date(apsLast.fetched_at).getTime() > APS_STALE_DAYS * DAY_MS) {
        await this.importAps().catch((e) => log.warn("sweep.aps.fail", { error: e.message }));
      }

      const olderThan = new Date(Date.now() - SICONFI_STALE_DAYS * DAY_MS);
      const due = await PoliticsStorage.oldestCities(pool, "siconfi", olderThan, 8);
      for (const cod of due) await this.refreshSiconfi(cod);

      const rules = await PoliticsStorage.activeRules(pool);
      const sig = rulesSignature(rules);
      const stale = await PoliticsStorage.citiesNeedingStatus(pool, sig, 200);
      for (const cod of stale) {
        const status = buildStatus({ observations: await PoliticsStorage.observationsOf(pool, cod), rules });
        await PoliticsStorage.saveStatus(pool, cod, { color: status.overall.color, counts: status.overall.counts, signature: sig });
      }

      await PoliticsStorage.purgeOld(pool, new Date().getUTCFullYear() - RETENTION_YEARS);

      if (transparencia.status() === "active") {
        const bfOlder = new Date(Date.now() - BF_STALE_DAYS * DAY_MS);
        const bfDue = await PoliticsStorage.oldestCities(pool, BF_SOURCE, bfOlder, BF_PER_TICK);
        for (const cod of bfDue) {
          await this._refreshBolsaFamilia(cod).catch((e) => log.warn("sweep.bf.fail", { cod, error: e.message }));
        }
        // Emendas dos dois anos de contas fechadas (o DCA de "especiais" é do
        // ano anterior). Um ano por tique, em segundo plano, por último.
        const y0 = new Date().getUTCFullYear();
        for (const year of [y0 - 1, y0 - 2]) {
          const f = await PoliticsStorage.lastFetch(pool, SIDRA_ALL, `${AMEND_SOURCE}_${year}`);
          if (!f || Date.now() - new Date(f.fetched_at).getTime() > AMEND_STALE_DAYS * DAY_MS) {
            this.startAmendmentsImport(year);
            break;
          }
        }
      }
    } catch (e) {
      log.error("sweep.fail", { error: e.message });
    } finally {
      if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext('politics_sweeper'))`).catch(() => {});
      client.release();
    }
  }

  static startSweeper() {
    if (this._timer || process.env.POLITICS_SWEEPER === "off") return;
    const first = setTimeout(() => void this.tick(), 60_000);
    if (first.unref) first.unref();
    // PF5b: 1×/semana por padrão (decisão do dono); a página do município busca
    // sob demanda, então só o ranking e os lotes (SICONFI 8 cidades/vez) andam devagar.
    const { envMs, WEEK_MS } = require("../utils/moduleSchedule");
    const everyMs = envMs("POLITICS_SWEEPER_EVERY_MS", WEEK_MS);
    this._timer = setInterval(() => void this.tick(), everyMs);
    if (this._timer.unref) this._timer.unref();
    log.info("sweeper.started", { every_ms: everyMs });
  }
}

module.exports = PoliticsService;
