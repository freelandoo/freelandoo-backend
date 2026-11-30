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
const { canChangeResidence, parseIbge, CHANGE_COOLDOWN_DAYS } = require("../utils/politicsResidence");
const Catalog = require("../utils/politicsCatalog");
const { buildStatus, validateRule } = require("../utils/politicsStatus");
const sidra = require("../integrations/politics/sidra");
const siconfi = require("../integrations/politics/siconfi");
const transparencia = require("../integrations/politics/transparencia");
const Simulator = require("../politics/simulator/contracts");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("PoliticsService");

const DAY_MS = 24 * 60 * 60 * 1000;
const SICONFI_STALE_DAYS = 30;
const SIDRA_STALE_DAYS = 7;
const RETENTION_YEARS = 5;
const UFS = new Set("AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" "));
const SIDRA_ALL = 0; // tb_pol_fetch.cod_municipio da importação em lote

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

  // ─── Residência ────────────────────────────────────────────────────────────
  static async getResidence(user) {
    const residence = await PoliticsStorage.getResidence(pool, user.id_user);
    const verdict = residence ? canChangeResidence({ current: residence, next: -1 }) : { ok: true };
    return {
      residence,
      can_change: verdict.ok,
      next_change_at: verdict.ok ? null : verdict.next_change_at,
      cooldown_days: CHANGE_COOLDOWN_DAYS,
    };
  }

  static async setResidence(user, body) {
    return runWithLogs(log, "setResidence", () => ({ id_user: user?.id_user }), async () => {
      const cod = parseIbge(body?.cod_municipio);
      if (!cod) return { error: "Escolha um município da lista." };
      const muni = await PoliticsStorage.getMunicipio(pool, cod);
      if (!muni) return { error: "Município não encontrado.", statusCode: 404 };
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Trava a linha da pessoa: duas trocas simultâneas não driblam o intervalo.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('pol_res:' || $1::text))`, [user.id_user]);
        const current = await PoliticsStorage.getResidence(client, user.id_user);
        const verdict = canChangeResidence({ current, next: cod });
        if (!verdict.ok) {
          await client.query("ROLLBACK");
          return {
            error: `Você poderá trocar de município a partir de ${verdict.next_change_at.slice(0, 10)}.`,
            statusCode: 409,
            next_change_at: verdict.next_change_at,
          };
        }
        if (verdict.kind !== "same") {
          await PoliticsStorage.setResidence(client, user.id_user, current?.cod_municipio ?? null, cod);
        }
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
      return this.getResidence(user);
    });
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
      const status = buildStatus({ observations, rules });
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
        await this._refreshBolsaFamilia(cod);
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

  /** Bolsa Família do mês de 2 meses atrás (o Portal publica com atraso). */
  static async _refreshBolsaFamilia(cod) {
    if (transparencia.status() !== "active") return;
    const d = new Date();
    d.setUTCMonth(d.getUTCMonth() - 2);
    const mesAno = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const r = await transparencia.fetchBolsaFamilia(cod, mesAno).catch(() => null);
    if (!r || r.status !== "active") return;
    const year = d.getUTCFullYear();
    const ref = `https://api.portaldatransparencia.gov.br/api-de-dados/novo-bolsa-familia-por-municipio?mesAno=${mesAno}&codigoIbge=${cod}`;
    const rows = [];
    if (r.familias != null) rows.push({ cod, key: "ass.bf_familias", year, value: r.familias, source_ref: ref });
    if (r.valor != null) rows.push({ cod, key: "ass.bf_valor", year, value: r.valor, source_ref: ref });
    await PoliticsStorage.upsertObservations(pool, rows, "portal_transparencia");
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

  /** Emendas do Portal da Transparência de um ano inteiro (precisa da chave). */
  static async importAmendments(year) {
    if (transparencia.status() !== "active") return { status: "needs_key" };
    const index = await PoliticsStorage.ibgeIndex(pool);
    const res = await transparencia.fetchAmendmentsYear(year, (norm, uf) => index.get(`${uf}|${norm}`) || null);
    if (res.status !== "active") return res;
    const n = await PoliticsStorage.upsertObservations(pool, res.observations, "portal_transparencia");
    return { status: "active", rows: n };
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
    const residence = user?.id_user ? await PoliticsStorage.getResidence(pool, user.id_user) : null;
    return {
      status: "em_preparacao",
      name: "Freelandoo — Simulador de Governo",
      season: Simulator.SEASON,
      levels: Simulator.LEVELS,
      promotion: Simulator.PROMOTION,
      score_components: Simulator.SCORE_COMPONENTS,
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
    if (what === "amendments") {
      const year = Number(body?.year) || new Date().getUTCFullYear() - 1;
      return this.importAmendments(year);
    }
    if (what === "city") {
      const cod = parseIbge(body?.cod_municipio);
      if (!cod) return { error: "Código IBGE inválido." };
      await this.refreshSiconfi(cod);
      return { ok: true };
    }
    return { error: "Informe what = sidra | amendments | city." };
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
    this._timer = setInterval(() => void this.tick(), 10 * 60_000);
    if (this._timer.unref) this._timer.unref();
    log.info("sweeper.started", {});
  }
}

module.exports = PoliticsService;
