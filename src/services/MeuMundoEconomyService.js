// src/services/MeuMundoEconomyService.js — Runas v2 F8 (10/12/2026): painel de economia do admin.
//
// Só números do banco, nada estimado: população de personagens por espécie/raridade/origem/estado (ativos,
// congelados, anunciados, mortos, misturados), donos, invocados, transferências do mercado, fragmentos e
// moedas em circulação, runas, peças gastas e os eventos de auditoria recentes. Personagens de teste do admin
// (origem admin_test) aparecem à parte e ficam fora dos totais "reais".
"use strict";

const pool = require("../databases");
const Chars = require("../utils/meuMundoCharacters");
const D = require("../utils/mmItems/rules/durability");

const CURRENCIES = Object.freeze(["faisca_eter", "ticket_faisca", "po_runico", "marco_mercado"]);
const FRAG_PREFIX = "frag_personagem_";
const n = (v) => Number(v) || 0;

const rarityOf = (species) => {
  const d = species ? Chars.speciesById(species) : null;
  return d ? d.kind : "unknown";
};

function bump(map, key, field, by) {
  const row = map[key] || (map[key] = { alive: 0, capsule: 0, listed: 0, dead: 0, fused: 0, total: 0 });
  row[field] += by;
  if (field !== "listed") row.total += by;
}

class MeuMundoEconomyService {
  static async overview(db = pool) {
    const [chars, listedChars, owners, ownerMoves, listings, recentSales, frags, coins, runes, worn, events, lastEvents] = await Promise.all([
      db.query(`SELECT species, status, origin, COUNT(*)::int AS n FROM tb_mm_character GROUP BY 1, 2, 3`),
      db.query(
        `SELECT ch.species, ch.origin, COUNT(*)::int AS n FROM tb_mm_market_listing l
           JOIN tb_mm_character ch ON ch.id_character = l.id_character
          WHERE l.status = 'open' GROUP BY 1, 2`
      ),
      db.query(
        `SELECT COUNT(DISTINCT id_user)::int AS holders,
                COUNT(DISTINCT id_user) FILTER (WHERE status = 'alive')::int AS active_holders
           FROM tb_mm_character WHERE status IN ('alive', 'capsule') AND origin <> 'admin_test'`
      ),
      db.query(`SELECT reason, COUNT(*)::int AS n FROM tb_mm_character_owner GROUP BY 1`),
      db.query(`SELECT status, COUNT(*)::int AS n, COALESCE(SUM(price), 0)::bigint AS price, COALESCE(SUM(fee), 0)::bigint AS fee FROM tb_mm_market_listing GROUP BY 1`),
      db.query(
        `SELECT COUNT(*) FILTER (WHERE closed_at > NOW() - INTERVAL '7 days')::int AS d7,
                COUNT(*) FILTER (WHERE closed_at > NOW() - INTERVAL '30 days')::int AS d30
           FROM tb_mm_market_listing WHERE status = 'sold'`
      ),
      db.query(
        `SELECT item_id, SUM(qty)::bigint AS qty, COUNT(*)::int AS holders FROM tb_mm_gear
          WHERE item_id LIKE $1 AND qty > 0 GROUP BY 1 ORDER BY 2 DESC`,
        [`${FRAG_PREFIX}%`]
      ),
      db.query(`SELECT item_id, SUM(qty)::bigint AS qty, COUNT(*)::int AS holders FROM tb_mm_gear WHERE item_id = ANY($1) AND qty > 0 GROUP BY 1`, [CURRENCIES]),
      db.query(
        `SELECT status, grade, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE id_instance IS NOT NULL)::int AS socketed
           FROM tb_mm_rune GROUP BY 1, 2`
      ),
      db.query(
        `SELECT COUNT(*)::int AS pieces,
                COUNT(*) FILTER (WHERE LEAST(edge, wear) < $1)::int AS below_floor,
                COALESCE(AVG(LEAST(edge, wear)), 100)::float AS avg_condition
           FROM tb_mm_gear_instance`,
        [D.DESIGN.floor]
      ),
      db.query(`SELECT kind, COUNT(*)::int AS n FROM tb_mm_character_event WHERE at > NOW() - INTERVAL '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 40`),
      db.query(
        `SELECT e.kind, e.at, ch.species, ch.serial FROM tb_mm_character_event e
           JOIN tb_mm_character ch ON ch.id_character = e.id_character
          WHERE e.kind IN ('market_listed', 'market_sold', 'market_canceled', 'capsule_in', 'capsule_out', 'fused', 'summoned', 'death')
          ORDER BY e.at DESC LIMIT 25`
      ),
    ]);

    const bySpecies = {};
    const byRarity = {};
    const byOrigin = {};
    const totals = { alive: 0, capsule: 0, listed: 0, dead: 0, fused: 0, total: 0 };
    const test = { alive: 0, capsule: 0, listed: 0, dead: 0, fused: 0, total: 0 };
    let summoned = 0;
    const summonedBySpecies = {};
    for (const r of chars.rows) {
      const status = ["alive", "capsule", "dead", "fused"].includes(r.status) ? r.status : "dead";
      if (r.origin === "admin_test") {
        test[status] += r.n;
        test.total += r.n;
        continue;
      }
      const sp = r.species || "unknown";
      bump(bySpecies, sp, status, r.n);
      bump(byRarity, rarityOf(r.species), status, r.n);
      bump(byOrigin, r.origin, status, r.n);
      totals[status] += r.n;
      totals.total += r.n;
      if (r.origin === "summon") {
        summoned += r.n;
        summonedBySpecies[sp] = (summonedBySpecies[sp] || 0) + r.n;
      }
    }
    for (const r of listedChars.rows) {
      if (r.origin === "admin_test") {
        test.listed += r.n;
        continue;
      }
      bump(bySpecies, r.species || "unknown", "listed", r.n);
      bump(byRarity, rarityOf(r.species), "listed", r.n);
      bump(byOrigin, r.origin, "listed", r.n);
      totals.listed += r.n;
    }

    const market = { open: 0, sold: 0, canceled: 0, volume: 0, feesBurned: 0, sold7d: n(recentSales.rows[0]?.d7), sold30d: n(recentSales.rows[0]?.d30) };
    for (const r of listings.rows) {
      market[r.status] = r.n;
      if (r.status === "sold") {
        market.volume = n(r.price);
        market.feesBurned = n(r.fee);
      }
    }

    const runeStats = { active: 0, socketed: 0, spent: 0, byGrade: [0, 0, 0, 0, 0] };
    for (const r of runes.rows) {
      if (r.status === "active") {
        runeStats.active += r.n;
        runeStats.socketed += r.socketed;
        if (r.grade >= 1 && r.grade <= 5) runeStats.byGrade[r.grade - 1] += r.n;
      } else runeStats.spent += r.n;
    }

    const w = worn.rows[0] || {};
    return {
      at: new Date().toISOString(),
      population: { totals, test, bySpecies, byRarity, byOrigin },
      owners: {
        holders: n(owners.rows[0]?.holders),
        activeHolders: n(owners.rows[0]?.active_holders),
        moves: Object.fromEntries(ownerMoves.rows.map((r) => [r.reason, r.n])),
      },
      summoned: { total: summoned, bySpecies: summonedBySpecies },
      market,
      fragments: frags.rows.map((r) => ({ species: r.item_id.slice(FRAG_PREFIX.length), qty: n(r.qty), holders: r.holders })),
      currencies: Object.fromEntries(CURRENCIES.map((id) => {
        const r = coins.rows.find((x) => x.item_id === id);
        return [id, { qty: n(r?.qty), holders: n(r?.holders) }];
      })),
      runes: runeStats,
      wear: { pieces: n(w.pieces), belowFloor: n(w.below_floor), avgCondition: Math.round((Number(w.avg_condition) || 100) * 10) / 10, floor: D.DESIGN.floor },
      events30d: Object.fromEntries(events.rows.map((r) => [r.kind, r.n])),
      recentEvents: lastEvents.rows.map((r) => ({ kind: r.kind, at: new Date(r.at).toISOString(), species: r.species, serial: r.serial == null ? null : Number(r.serial) })),
    };
  }
}

module.exports = MeuMundoEconomyService;
