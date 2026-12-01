// src/storages/PoliticsStorage.js
// SQL da plataforma Política (migs 474/475): residência, observações oficiais,
// regras versionadas, retrato calculado e o registro de busca.

const { normCity } = require("../integrations/politics/transparencia");

const MUNI_COLS = `m.cod_municipio, m.nome, m.uf, m.nome_rgi, m.cod_rgi, m.nome_rgint`;

module.exports = {
  // ─── Município (IBGE) ──────────────────────────────────────────────────────
  async getMunicipio(db, cod) {
    const r = await db.query(`SELECT ${MUNI_COLS} FROM public.tb_ibge_municipio m WHERE m.cod_municipio = $1`, [cod]);
    return r.rows[0] || null;
  },

  /**
   * Busca por nome (sem acento) e/ou UF, paginada. Junta a cor do retrato
   * quando existe — a lista não recalcula nada.
   */
  async searchMunicipios(db, { q, uf, limit = 20, offset = 0 }) {
    const term = q ? `%${normCity(q)}%` : null;
    const r = await db.query(
      `SELECT ${MUNI_COLS}, s.overall_color, s.n_green, s.n_yellow, s.n_red, s.computed_at
         FROM public.tb_ibge_municipio m
         LEFT JOIN public.tb_pol_city_status s ON s.cod_municipio = m.cod_municipio
        WHERE ($1::text IS NULL OR m.municipio_norm LIKE $1::text)
          AND ($2::text IS NULL OR m.uf = $2::text)
        ORDER BY (m.municipio_norm = $3::text) DESC, m.nome, m.uf
        LIMIT $4 OFFSET $5`,
      [term, uf || null, q ? normCity(q) : "", limit + 1, offset]
    );
    return r.rows;
  },

  async listUfs(db) {
    const r = await db.query(`SELECT uf, COUNT(*)::int AS n FROM public.tb_ibge_municipio GROUP BY uf ORDER BY uf`);
    return r.rows;
  },

  /** Para casar "CIDADE - UF" do Portal da Transparência com o código IBGE. */
  async ibgeIndex(db) {
    const r = await db.query(`SELECT cod_municipio, uf, municipio_norm FROM public.tb_ibge_municipio`);
    const m = new Map();
    for (const row of r.rows) m.set(`${row.uf}|${normCity(row.municipio_norm)}`, row.cod_municipio);
    return m;
  },

  // ─── Minha cidade ──────────────────────────────────────────────────────────
  // ⚠️ A CIDADE DA PESSOA É A DO PERFIL (pedido do Alex, 2026-12-01): Estado +
  // Município do "Editar perfil" (`tb_user.estado` = UF, `tb_user.municipio`
  // = nome do IBGE). Não existe mais escolha separada na Política — a
  // `tb_user_municipio` da mig 474 ficou sem uso (tabela aplicada não se apaga).
  // Casamento por `fl_norm_city`, o mesmo de academias e regiões.
  /** @returns {Promise<{ residence: {cod_municipio:number,nome:string,uf:string}|null, profile: {estado:string|null,municipio:string|null} }>} */
  async cityOfUser(db, id_user) {
    const r = await db.query(
      `SELECT u.estado, u.municipio, m.cod_municipio, m.nome, m.uf
         FROM public.tb_user u
         LEFT JOIN public.tb_ibge_municipio m
           ON m.uf = UPPER(TRIM(u.estado)) AND m.municipio_norm = fl_norm_city(TRIM(u.municipio))
        WHERE u.id_user = $1
        LIMIT 1`,
      [id_user]
    );
    const row = r.rows[0];
    if (!row) return { residence: null, profile: { estado: null, municipio: null } };
    return {
      residence: row.cod_municipio ? { cod_municipio: row.cod_municipio, nome: row.nome, uf: row.uf } : null,
      profile: { estado: row.estado || null, municipio: row.municipio || null },
    };
  },

  /** Só o código IBGE da cidade do perfil (recorte do feed e carimbo do post). */
  async cityCodeOfUser(db, id_user) {
    return (await this.cityOfUser(db, id_user)).residence?.cod_municipio ?? null;
  },

  // ─── Regras ────────────────────────────────────────────────────────────────
  /** Copia a v1 do catálogo para o banco; nunca sobrescreve (ON CONFLICT). */
  async seedRules(db, indicators) {
    for (const ind of indicators) {
      if (!ind.rule) continue;
      await db.query(
        `INSERT INTO public.tb_pol_rule (indicator_key, version, green, yellow, is_active, note)
         SELECT $1::text, 1, $2::numeric, $3::numeric, TRUE, 'padrão do catálogo'
          WHERE NOT EXISTS (SELECT 1 FROM public.tb_pol_rule WHERE indicator_key = $1::text)`,
        [ind.key, ind.rule.green, ind.rule.yellow]
      );
    }
  },

  async activeRules(db) {
    const r = await db.query(
      `SELECT indicator_key, version, green::float8 AS green, yellow::float8 AS yellow, created_at, note
         FROM public.tb_pol_rule WHERE is_active`
    );
    const out = {};
    for (const row of r.rows) out[row.indicator_key] = row;
    return out;
  },

  async ruleHistory(db, key) {
    const r = await db.query(
      `SELECT version, green::float8 AS green, yellow::float8 AS yellow, is_active, note, created_at
         FROM public.tb_pol_rule WHERE indicator_key = $1 ORDER BY version DESC`,
      [key]
    );
    return r.rows;
  },

  /** Versão nova: desativa a atual e insere a próxima, numa transação. */
  async addRuleVersion(client, { key, green, yellow, id_user, note }) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('pol_rule:' || $1))`, [key]);
    const v = await client.query(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next FROM public.tb_pol_rule WHERE indicator_key = $1`,
      [key]
    );
    await client.query(`UPDATE public.tb_pol_rule SET is_active = FALSE WHERE indicator_key = $1 AND is_active`, [key]);
    const r = await client.query(
      `INSERT INTO public.tb_pol_rule (indicator_key, version, green, yellow, is_active, created_by, note)
       VALUES ($1, $2, $3, $4, TRUE, $5, $6)
       RETURNING version`,
      [key, v.rows[0].next, green, yellow, id_user || null, note || null]
    );
    return r.rows[0].version;
  },

  // ─── Observações ───────────────────────────────────────────────────────────
  /** Upsert em lote (UNNEST): reimportar o mesmo ano ATUALIZA, não duplica. */
  async upsertObservations(db, rows, source_key) {
    if (!rows.length) return 0;
    const CHUNK = 5000;
    let n = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const part = rows.slice(i, i + CHUNK);
      const r = await db.query(
        `INSERT INTO public.tb_pol_observation (cod_municipio, indicator_key, period, value, source_key, source_ref)
         SELECT x.cod, x.key, x.year, x.value, $5, x.ref
           FROM UNNEST($1::int[], $2::text[], $3::smallint[], $4::numeric[], $6::text[])
                AS x(cod, key, year, value, ref)
           JOIN public.tb_ibge_municipio m ON m.cod_municipio = x.cod
         ON CONFLICT (cod_municipio, indicator_key, period) DO UPDATE
           SET value = EXCLUDED.value, source_key = EXCLUDED.source_key,
               source_ref = EXCLUDED.source_ref, fetched_at = NOW()`,
        [
          part.map((o) => o.cod),
          part.map((o) => o.key),
          part.map((o) => o.year),
          part.map((o) => o.value),
          source_key,
          part.map((o) => o.source_ref || null),
        ]
      );
      n += r.rowCount;
    }
    return n;
  },

  async observationsOf(db, cod) {
    const r = await db.query(
      `SELECT indicator_key AS key, period AS year, value::float8 AS value, source_key, source_ref, fetched_at
         FROM public.tb_pol_observation WHERE cod_municipio = $1`,
      [cod]
    );
    return r.rows;
  },

  /** Janela móvel de 5 exercícios. */
  async purgeOld(db, minYear) {
    const r = await db.query(`DELETE FROM public.tb_pol_observation WHERE period < $1`, [minYear]);
    return r.rowCount;
  },

  // ─── Retrato ───────────────────────────────────────────────────────────────
  async saveStatus(db, cod, { color, counts, signature }) {
    await db.query(
      `INSERT INTO public.tb_pol_city_status
         (cod_municipio, overall_color, n_green, n_yellow, n_red, n_gray, rules_signature, computed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (cod_municipio) DO UPDATE
         SET overall_color = EXCLUDED.overall_color, n_green = EXCLUDED.n_green,
             n_yellow = EXCLUDED.n_yellow, n_red = EXCLUDED.n_red, n_gray = EXCLUDED.n_gray,
             rules_signature = EXCLUDED.rules_signature, computed_at = NOW()`,
      [cod, color, counts.green, counts.yellow, counts.red, counts.gray, signature]
    );
  },

  /** Cidades com observação mas sem retrato (ou retrato de regra velha). */
  async citiesNeedingStatus(db, signature, limit) {
    const r = await db.query(
      `SELECT DISTINCT o.cod_municipio
         FROM public.tb_pol_observation o
         LEFT JOIN public.tb_pol_city_status s ON s.cod_municipio = o.cod_municipio
        WHERE s.cod_municipio IS NULL OR s.rules_signature <> $1 OR s.computed_at < o.fetched_at
        LIMIT $2`,
      [signature, limit]
    );
    return r.rows.map((x) => x.cod_municipio);
  },

  /**
   * Ranking de INDICADORES: mais áreas verdes, depois menos vermelhas.
   * Cinza (sem dado suficiente) fica fora — não dá para ranquear o que não se mede.
   */
  async ranking(db, { uf, limit = 50, offset = 0 }) {
    const r = await db.query(
      `SELECT ${MUNI_COLS}, s.overall_color, s.n_green, s.n_yellow, s.n_red, s.n_gray, s.computed_at
         FROM public.tb_pol_city_status s
         JOIN public.tb_ibge_municipio m ON m.cod_municipio = s.cod_municipio
        WHERE s.overall_color <> 'gray'
          AND ($1::text IS NULL OR m.uf = $1::text)
        ORDER BY s.n_green DESC, s.n_red ASC, s.n_yellow DESC, m.nome
        LIMIT $2 OFFSET $3`,
      [uf || null, limit + 1, offset]
    );
    return r.rows;
  },

  // ─── Registro de busca ─────────────────────────────────────────────────────
  async lastFetch(db, cod, source_key) {
    const r = await db.query(
      `SELECT fetched_at, ok, error FROM public.tb_pol_fetch WHERE cod_municipio = $1 AND source_key = $2`,
      [cod, source_key]
    );
    return r.rows[0] || null;
  },

  async markFetch(db, cod, source_key, { ok, error = null }) {
    await db.query(
      `INSERT INTO public.tb_pol_fetch (cod_municipio, source_key, fetched_at, ok, error)
       VALUES ($1, $2, NOW(), $3, $4)
       ON CONFLICT (cod_municipio, source_key) DO UPDATE
         SET fetched_at = NOW(), ok = EXCLUDED.ok, error = EXCLUDED.error`,
      [cod, source_key, ok, error ? String(error).slice(0, 500) : null]
    );
  },

  /** As cidades buscadas há mais tempo (ou nunca) nesta fonte — a fila do varredor. */
  async oldestCities(db, source_key, olderThan, limit) {
    const r = await db.query(
      `SELECT m.cod_municipio
         FROM public.tb_ibge_municipio m
         LEFT JOIN public.tb_pol_fetch f ON f.cod_municipio = m.cod_municipio AND f.source_key = $1
        WHERE f.fetched_at IS NULL OR f.fetched_at < $2
        ORDER BY f.fetched_at NULLS FIRST, m.cod_municipio
        LIMIT $3`,
      [source_key, olderThan, limit]
    );
    return r.rows.map((x) => x.cod_municipio);
  },
};
