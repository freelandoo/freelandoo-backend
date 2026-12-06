// src/utils/meuMundoClans.js — MEU MUNDO 3D mm3d-58: as CLASSES (mig 318).
//
// Regra do Alex (2026-10-31): duas classes, RAPOSAS (cajado) e VAMPIROS
// (espada). Todo jogador escolhe ao entrar; cada bairro é de UMA classe (20
// casas — encheu, abre outro da mesma classe); o centro mistura todos. Um
// ARTEFATO raro troca a classe (consumido na troca; recarga de 30 dias).
//
// O corpo da classe não se grava: sai da classe, do sexo e da fase da VIDA
// (jovem → adulto, GROWTH em meuMundoLife.js) — espelho em
// features/meu-mundo/classes.ts do front.

const CLANS = Object.freeze(["raposa", "vampiro"]);
const SEXES = Object.freeze(["m", "f"]);

// [classe][sexo][fase] → corpo (id do GLB, pipeline/build_deuses.py)
const BODY = Object.freeze({
  raposa: Object.freeze({ m: { young: "raposa", adult: "raposa_adulto" }, f: { young: "raposa_f", adult: "raposa_adulta" } }),
  vampiro: Object.freeze({ m: { young: "vampiro", adult: "vampiro_adulto" }, f: { young: "vampira", adult: "vampira_adulta" } }),
});
const CLAN_BODIES = Object.freeze(
  CLANS.flatMap((c) => SEXES.flatMap((s) => [BODY[c][s].young, BODY[c][s].adult]))
);

// 25/11: o corpo JOVEM (`<espécie>_jovem`, meuMundoCharacters.js YOUNG_SPECIES) luta e usa as
// armas do adulto — cada lista abaixo leva junto os jovens das espécies dela.
const { YOUNG_SPECIES, YOUNG_SUFFIX, monsterBodiesOfKit, lineSpeciesOfKit, lineClan, adultBody } = require("./meuMundoCharacters");
const withYoung = (list) => Object.freeze([...list, ...list.filter((b) => YOUNG_SPECIES.includes(b)).map((b) => b + YOUNG_SUFFIX)]);

// mm3d-66 (regra do Alex): os personagens que usam espada, além dos vampiros — eles
// lutam com o kit de espada (a pasta de golpes do vampiro) em qualquer conta.
// 04/12: + os monstros v3 de espada (personagem de teste do admin; kit em meuMundoCharacters MONSTER_KIT).
// 05/12: + as linhas de corpo de espada (Vampiro Esguio, Vampira Parruda; meuMundoCharacters LINE_KIT).
const SWORD_BODIES = withYoung(["aurion", "morkhan", "zephyra", ...monsterBodiesOfKit("sword"), ...lineSpeciesOfKit("sword")]);

// mm3d-67 (regra do Alex): Soldado de Pedra (corpo golem), Marú e Kragor lutam com
// os golpes do Brutamontes e usam os machados, martelos e tridentes da aba Hammers.
// O Brutamontes (personagem de teste) é o dono desses golpes e entra na mesma lista.
// 05/12: + os Rochedos (o troncudo que vira gigante, das duas classes).
const HAMMER_BODIES = withYoung(["golem", "maru", "kragor", "brutamontes", ...monsterBodiesOfKit("hammer"), ...lineSpeciesOfKit("hammer")]);

// 04/12: os monstros v3 de cajado lutam como a maga das Raposas.
// 05/12: + as linhas de cajado das Raposas (Esguia, Parruda), com o corpo jovem.
const STAFF_BODIES = withYoung([...monsterBodiesOfKit("staff"), ...lineSpeciesOfKit("staff")]);

// mm3d-69 (regra do Alex): Íris e Aeryn são as arqueiras: usam só os arcos da loja e
// atiram flechas de luz (a regra do tiro é a da maga; o desenho é outro).
const ARCHER_BODIES = withYoung(["iris", "aeryn"]);

// mm3d-70 (regra do Alex): Ciborgue e Noctis usam só as armas de fogo da aba Guns e
// atiram luz (a regra do tiro é a da maga; o desenho é outro).
const GUN_BODIES = withYoung(["ciborgue", "noctis"]);

const ARTIFACT = Object.freeze({ KIND: "troca_classe", COOLDOWN_DAYS: 30 });

const isClan = (v) => CLANS.includes(v);
const isSex = (v) => SEXES.includes(v);

/** Corpo da classe; null sem classe. */
function clanBody(clan, sex, stage) {
  if (!isClan(clan)) return null;
  return BODY[clan][isSex(sex) ? sex : "m"][stage === "adult" ? "adult" : "young"];
}

/** 05/12: a classe de uma linha de corpo (jovem ou adulta); null = não é linha. */
const lineClanOfBody = (body) => lineClan(adultBody(body));

/** O kit que o corpo do personagem impõe (raposa/vampiro); null = o corpo não decide. */
function clanOfBody(body) {
  if (CLAN_BODIES.includes(body)) return String(body).startsWith("raposa") ? "raposa" : "vampiro";
  if (STAFF_BODIES.includes(body)) return "raposa";
  return SWORD_BODIES.includes(body) ? "vampiro" : null;
}

/** Guerreiro = o personagem vampiro ou um personagem de espada. Só ele compra e usa as espadas da loja. */
const usesSword = (body) => clanOfBody(body) === "vampiro";

/** Quem luta com armas pesadas (kit do Brutamontes) e compra na aba Hammers. */
const usesHammer = (body) => HAMMER_BODIES.includes(body);

/** Quem atira com arco e compra na aba Arcos. */
const usesBow = (body) => ARCHER_BODIES.includes(body);

/** Quem atira com arma de fogo e compra na aba Guns. */
const usesGun = (body) => GUN_BODIES.includes(body);

module.exports = { CLANS, SEXES, CLAN_BODIES, SWORD_BODIES, HAMMER_BODIES, ARCHER_BODIES, GUN_BODIES, usesBow, usesGun, ARTIFACT, isClan, isSex, clanBody, clanOfBody, lineClanOfBody, usesSword, usesHammer };
