// src/services/MeuMundoPowerService.js — MEU MUNDO 3D: o PODER do personagem.
//
// Fórmula do B7 (decisão do Alex, 2026-11-08): soma simples do permanente —
//   força + velocidade + destreza + inteligência + acurácia + HP máx do nível
//   + equipamento (1% de bônus = 10 pontos). Sem suplemento nem efeito temporário.
// A regra mora no front (features/meu-mundo/power/power.ts) e o back roda a cópia
// GERADA (src/utils/meuMundoPower.js). O HP do nível vem da cópia gerada da luta
// (meuMundoFight.heroLevelScale): a mesma conta do aparelho.
//
// Grava em tb_mm_character.power (mig 334) + power_at (mig 335) só quando muda.

const pool = require("../databases");
const Power = require("../utils/meuMundoPower");
const FightSim = require("../utils/meuMundoFight");
const Adv = require("../utils/meuMundoAdventure");
const MeuMundoStorage = require("../storages/MeuMundoStorage");
const AdvStore = require("../storages/MeuMundoAdventureStorage");
const { rowToState } = require("../storages/MeuMundoLifeStorage");
const { clanOfBody } = require("../utils/meuMundoClans");
const { createLogger } = require("../utils/logger");
const log = createLogger("meuMundo.power");

/** Require tardio: o serviço de equipamento usa o withLife (ciclo). */
const GearService = () => require("./MeuMundoGearService");
const CharacterService = () => require("./MeuMundoCharacterService");
const Chars = require("../utils/meuMundoCharacters");

const attrsOf = (s) => ({
  strength: s.strength,
  speed: s.speed,
  dexterity: s.dexterity,
  intelligence: s.intelligence,
  accuracy: s.accuracy || 0,
  vigor: s.vigor || 0,
});

/**
 * CLASSE (10/12/2026): a classe do indivíduo multiplica os 5 atributos no Poder (rankedStats), igual à ficha
 * e à luta. O withLife põe `s._rank`; fora dele, lê da linha (genetics.rank ou a semente de quem é de antes).
 */
const rankOfRow = (row) => (row ? CharacterService().rankOf(row, row.species) : null);
async function rankFor(c, idCharacter, s) {
  if (s && s._rank) return s._rank;
  if (!idCharacter) return null;
  const r = (await c.query(`SELECT seed, species, genetics FROM tb_mm_character WHERE id_character = $1`, [idCharacter])).rows[0];
  return rankOfRow(r);
}

class MeuMundoPowerService {
  /** Entradas do poder de quem é `idUser`, com o estado `s` da vida. */
  static async inputs(c, idUser, s, rank = s && s._rank) {
    const body = await MeuMundoStorage.getBody(c, idUser);
    const clan = clanOfBody(body) ?? (await MeuMundoStorage.getClan(c, idUser)).clan;
    const level = Adv.levelOf(Number((await AdvStore.getAdventure(c, idUser)).xp) || 0).level;
    const gear = await GearService().fightGear(c, idUser, clan);
    // 2026-11-17: status da classe das peças vestidas (número + %), o mesmo que a luta nova recebe
    const cls = await GearService().fightClassGear(c, idUser, clan);
    return { attrs: Chars.rankedStats(attrsOf(s), rank), level, gear, cls, clan };
  }

  /** Poder com as parcelas: { total, parts }. */
  static async score(c, idUser, s, rank) {
    return Power.powerScore(FightSim, await MeuMundoPowerService.inputs(c, idUser, s, rank));
  }

  static async compute(c, idUser, s, rank) {
    return (await MeuMundoPowerService.score(c, idUser, s, rank)).total;
  }

  /** Grava só quando muda (power_at marca a mudança: desempate do ranking). */
  static async store(c, idCharacter, power) {
    await c.query(
      `UPDATE tb_mm_character SET power = $2, power_at = NOW() WHERE id_character = $1 AND power IS DISTINCT FROM $2`,
      [idCharacter, power]
    );
  }

  /** Recalcula e grava (dentro da transação de quem chama). Devolve o poder. */
  static async refresh(c, idUser, idCharacter, s) {
    return (await MeuMundoPowerService.refreshWith(c, idUser, idCharacter, s)).power;
  }

  /**
   * Recalcula, grava e diz se o Poder TRANSBORDA (Alex, 2026-11-18): passou do teto da faixa do nível
   * (power.ts powerBand/isOverpowered) → `surge` = a raça de quem transborda ("vampiro" faísca vermelha,
   * "raposa" verde); dentro da faixa = null. A sala só repassa o sinal; o desenho é do cliente.
   */
  static async refreshWith(c, idUser, idCharacter, s) {
    const input = await MeuMundoPowerService.inputs(c, idUser, s, await rankFor(c, idCharacter, s));
    const power = Power.powerScore(FightSim, input).total;
    await MeuMundoPowerService.store(c, idCharacter, power);
    return { power, level: input.level, surge: MeuMundoPowerService.surgeOf(power, input.level, input.clan) };
  }

  /** Raça de quem transborda ("vampiro" | "raposa") ou null dentro da faixa do nível. */
  static surgeOf(power, level, clan) {
    if (!Power.isOverpowered(FightSim, power, level)) return null;
    return clan === "raposa" ? "raposa" : "vampiro";
  }

  /** Poder gravado do personagem ATIVO da conta (B3: o vivo; sem vivo, o último morto). */
  static async ofUser(db, idUser) {
    const r = await db.query(
      `SELECT power FROM tb_mm_character WHERE id_user = $1 AND status IN ('alive', 'dead') ORDER BY (status = 'alive') DESC, generation DESC LIMIT 1`,
      [idUser]
    );
    const v = r.rows[0]?.power;
    return v == null ? null : Number(v);
  }

  /**
   * Backfill (migs 334/335): toda linha com power NULL. Usa o estado gravado (não
   * simula a vida até agora — isso fica para o próximo withLife). Idempotente:
   * depois da primeira passada não sobra nada.
   */
  static async backfill({ batch = 200 } = {}) {
    let done = 0;
    for (;;) {
      const r = await pool.query(
        `SELECT * FROM tb_mm_character WHERE power IS NULL ORDER BY id_character LIMIT $1`,
        [batch]
      );
      if (!r.rows.length) break;
      for (const row of r.rows) {
        try {
          const s = rowToState(row);
          const power = await MeuMundoPowerService.compute(pool, row.id_user, s, rankOfRow(row));
          await pool.query(
            `UPDATE tb_mm_character SET power = $2, power_at = NOW() WHERE id_character = $1 AND power IS NULL`,
            [row.id_character, power]
          );
        } catch (err) {
          // linha que não calcula não trava as outras; grava 0 para não repetir para sempre
          log.warn("mm_power_backfill_row", { id: row.id_character, message: err.message });
          await pool.query(`UPDATE tb_mm_character SET power = 0, power_at = NOW() WHERE id_character = $1 AND power IS NULL`, [row.id_character]);
        }
        done++;
      }
    }
    return done;
  }
}

module.exports = MeuMundoPowerService;
