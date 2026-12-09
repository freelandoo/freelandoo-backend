// src/storages/MeuMundoRuneStorage.js — RUNAS v2 (mig 484): runas-entidade e o histórico delas.
// Só SQL. Quem chama está dentro de `withLife` (advisory lock da pessoa) e confere dono no WHERE.

const runeOut = (x) => x && ({
  id: x.id_rune, key: x.key, secondary: x.secondary_key, grade: Number(x.grade), level: Number(x.level),
  refine: Number(x.refine), awaken: Number(x.awaken), set: x.set_id, instance: x.id_instance || null,
  socket: x.id_instance && x.socket != null ? Number(x.socket) : null, locked: !!x.locked, status: x.status,
  origin: x.origin, version: Number(x.version), createdAt: x.created_at ? new Date(x.created_at).toISOString() : null,
});

class MeuMundoRuneStorage {
  /** Runas ativas da pessoa (soltas e engastadas). */
  static async list(c, idUser) {
    const r = await c.query(`SELECT * FROM tb_mm_rune WHERE id_user = $1 AND status = 'active' ORDER BY grade DESC, level DESC, created_at`, [idUser]);
    return r.rows.map(runeOut);
  }

  /** Runas engastadas numa lista de cópias → { id_instance: [runa] }. */
  static async byInstances(c, idUser, ids) {
    const out = {};
    if (!ids.length) return out;
    const r = await c.query(`SELECT * FROM tb_mm_rune WHERE id_user = $1 AND status = 'active' AND id_instance = ANY($2::uuid[]) ORDER BY socket`, [idUser, ids]);
    for (const row of r.rows) (out[row.id_instance] = out[row.id_instance] || []).push(runeOut(row));
    return out;
  }

  /** Trava as runas pedidas (ordem fixa de id evita impasse). Só as ativas da pessoa. */
  static async lockMany(c, idUser, ids) {
    const sorted = [...new Set(ids)].sort();
    if (!sorted.length) return [];
    const r = await c.query(`SELECT * FROM tb_mm_rune WHERE id_user = $1 AND id_rune = ANY($2::uuid[]) AND status = 'active' ORDER BY id_rune FOR UPDATE`, [idUser, sorted]);
    return r.rows.map(runeOut);
  }

  static async lock(c, idUser, id) {
    return (await MeuMundoRuneStorage.lockMany(c, idUser, [id]))[0] || null;
  }

  /** Quem ocupa a casa (cópia, índice), travado. */
  static async lockSocket(c, idUser, idInstance, socket) {
    const r = await c.query(`SELECT * FROM tb_mm_rune WHERE id_user = $1 AND id_instance = $2 AND socket = $3 AND status = 'active' FOR UPDATE`, [idUser, idInstance, socket]);
    return runeOut(r.rows[0]);
  }

  static async create(c, idUser, r) {
    const q = await c.query(`INSERT INTO tb_mm_rune (id_user, key, secondary_key, grade, level, refine, awaken, set_id, seed, origin)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [idUser, r.key, r.secondary || null, r.grade, r.level || 1, r.refine || 0, r.awaken || 0, r.set || null, r.seed || 0, r.origin || "loot"]);
    return runeOut(q.rows[0]);
  }

  /** Muda campos de uma runa ativa da pessoa (version + 1). Devolve a linha nova ou null. */
  static async update(c, idUser, id, f) {
    const cols = { level: "level", refine: "refine", awaken: "awaken", locked: "locked", status: "status" };
    const sets = [];
    const vals = [idUser, id];
    for (const [k, col] of Object.entries(cols)) if (f[k] !== undefined) { vals.push(f[k]); sets.push(`${col} = $${vals.length}`); }
    if (f.instance !== undefined) {
      vals.push(f.instance); sets.push(`id_instance = $${vals.length}`);
      vals.push(f.instance == null ? null : f.socket); sets.push(`socket = $${vals.length}`);
    }
    if (!sets.length) return null;
    const q = await c.query(`UPDATE tb_mm_rune SET ${sets.join(", ")}, version = version + 1, updated_at = NOW()
      WHERE id_user = $1 AND id_rune = $2 AND status = 'active' RETURNING *`, vals);
    return runeOut(q.rows[0]);
  }

  static async event(c, idUser, idRune, kind, detail = {}) {
    await c.query(`INSERT INTO tb_mm_rune_event (id_rune, id_user, kind, detail) VALUES ($1, $2, $3, $4::jsonb)`, [idRune, idUser, kind, JSON.stringify(detail)]);
  }

  static async history(c, idUser, idRune) {
    const r = await c.query(`SELECT kind, detail, created_at FROM tb_mm_rune_event WHERE id_user = $1 AND id_rune = $2 ORDER BY id_event`, [idUser, idRune]);
    return r.rows.map((x) => ({ kind: x.kind, detail: x.detail, at: new Date(x.created_at).toISOString() }));
  }
}

MeuMundoRuneStorage.runeOut = runeOut;
module.exports = MeuMundoRuneStorage;
