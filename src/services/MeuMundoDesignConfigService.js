// src/services/MeuMundoDesignConfigService.js — Runas v2 F8 (10/12/2026): config central de design.
//
// Lê a última versão de tb_mm_design_config (mig 489) e aplica por cima do padrão do código
// (rules/designConfig.js). Cada instância do servidor confere a versão a cada minuto, então uma troca feita
// no painel chega em todas sem deploy. Salvar = nova versão com antes/depois e quem mudou; dois admins em cima
// da mesma versão → só um entra (chave primária). Ferramenta de admin interno: textos só em pt-BR.
"use strict";

const pool = require("../databases");
const C = require("../utils/mmItems/rules/designConfig");

const ERRORS = {
  invalid: ["Algum número está fora da faixa ou é inválido", 400],
  nothing: ["Nada mudou", 400],
  ack: ["Esta troca muda a leitura de peças que já existem: confirme para salvar", 409],
  conflict: ["Outra pessoa salvou uma versão nova; recarregue e tente de novo", 409],
  note: ["A nota pode ter no máximo 500 caracteres", 400],
};
const fail = (code, extra = {}) => {
  const [error, statusCode] = ERRORS[code];
  return { error, statusCode, code, ...extra };
};

const REFRESH_MS = 60 * 1000;
let applied = { version: 0, overrides: {} };
let timer = null;

const missingTable = (e) => e && e.code === "42P01";

async function latest(db) {
  const r = await db.query(`SELECT version, overrides FROM tb_mm_design_config ORDER BY version DESC LIMIT 1`);
  return r.rows[0] ? { version: Number(r.rows[0].version), overrides: r.rows[0].overrides || {} } : { version: 0, overrides: {} };
}

function applyRow(row) {
  if (row.version === applied.version) return;
  const { skipped } = C.apply(row.overrides);
  if (skipped.length) console.warn("[mm-design-config] chaves ignoradas na versão", row.version, skipped.join(","));
  applied = row;
}

class MeuMundoDesignConfigService {
  /** Confere a última versão e aplica se mudou. Sem a tabela (mig 489 ainda não rodou) = padrão do código. */
  static async refresh(db = pool) {
    try {
      applyRow(await latest(db));
    } catch (e) {
      if (!missingTable(e)) console.error("[mm-design-config] refresh", e.message);
    }
    return applied.version;
  }

  static start() {
    if (timer) return;
    void this.refresh();
    timer = setInterval(() => void this.refresh(), REFRESH_MS);
    if (timer.unref) timer.unref();
  }

  static appliedVersion() {
    return applied.version;
  }

  /** O painel: registro (padrão × valor de hoje), versão e as últimas trocas com quem fez. */
  static async get(db = pool) {
    await this.refresh(db);
    const h = await db
      .query(
        `SELECT c.version, c.changes, c.note, c.acked, c.created_at, u.username AS user_name
           FROM tb_mm_design_config c LEFT JOIN tb_user u ON u.id_user = c.id_user
          ORDER BY c.version DESC LIMIT 30`
      )
      .catch((e) => (missingTable(e) ? { rows: [] } : Promise.reject(e)));
    return {
      configVersion: C.CONFIG_VERSION,
      version: applied.version,
      families: C.FAMILY_IDS,
      entries: C.view(),
      history: h.rows.map((r) => ({
        version: Number(r.version),
        changes: r.changes || [],
        note: r.note,
        acked: !!r.acked,
        by: r.user_name || null,
        at: new Date(r.created_at).toISOString(),
      })),
    };
  }

  /**
   * Salva uma versão nova. body = { baseVersion, changes: { chave: valor | null }, note?, ack? }.
   * `ack` é obrigatório quando alguma troca é "current" (muda a leitura do que já existe).
   */
  static async save(idUser, body = {}) {
    const note = body.note == null ? null : String(body.note).trim() || null;
    if (note && note.length > 500) return fail("note");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const top = await latest(client);
      if (Number(body.baseVersion) !== top.version) {
        await client.query("ROLLBACK");
        return fail("conflict", { version: top.version });
      }
      applyRow(top);
      const p = C.plan(body.changes || {}, top.overrides);
      if (!p.ok) {
        await client.query("ROLLBACK");
        return fail("invalid", { errors: p.errors });
      }
      if (!p.diff.length) {
        await client.query("ROLLBACK");
        return fail("nothing");
      }
      const current = p.diff.filter((d) => d.effect === "current");
      if (current.length && body.ack !== true) {
        await client.query("ROLLBACK");
        return fail("ack", { keys: current.map((d) => d.key) });
      }
      const version = top.version + 1;
      await client.query(
        `INSERT INTO tb_mm_design_config (version, overrides, changes, note, acked, id_user)
         VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6)`,
        [version, JSON.stringify(p.next), JSON.stringify(p.diff), note, current.length > 0, idUser || null]
      );
      await client.query("COMMIT");
      applyRow({ version, overrides: p.next });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if (e && e.code === "23505") return fail("conflict");
      throw e;
    } finally {
      client.release();
    }
    return this.get();
  }
}

module.exports = MeuMundoDesignConfigService;
