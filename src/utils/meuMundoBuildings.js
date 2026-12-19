// src/utils/meuMundoBuildings.js — MEU MUNDO 3D, lore v2 F6: prédios por nível do TREINADOR.
//
// ESPELHO de features/meu-mundo/buildings.ts no front (test/unit/meuMundoBuildings
// confere). O SERVIDOR é quem recusa (MeuMundoBuildingService.gate nas rotas de
// cada prédio); o cliente só desenha o cadeado. Administrador passa direto.
//
// G1 (decisão do Alex, 18/12/2026): SÓ o nível do treinador abre coisas, UMA coisa nova
// por nível (planos/PROMPT_CONTINUAR_GUIA_PROGRESSAO.md, decisão 3):
//  1 Laboratório básico, casa, comida, Hospital, Delegacia · 2 Academia · 3 Gincana ·
//  4 arma inicial + luta de treino + monstros da rua · 5 Jetpack · 6 Arsenal (e o Armeiro
//  da Loja) · 7 Corrida, Domínio Floresta, Convocações · 8 Universidade, Escola,
//  Biblioteca · 9 Rolê Noturno · 10 Forja · 11 Boxe, Igreja, Domínio Cânion ·
//  12 Hall (Arena das Lâminas) e Laboratório completo · 13 Paint e 2º acessório ·
//  14 Refino e receitas raras · 15 mercado de personagens. Hospital e Delegacia nunca
//  fecham (a vida leva a pessoa para lá). Ajuste aqui E no front (buildings.ts).
"use strict";

const BUILDING_LEVELS = Object.freeze({
  // 1ª sessão
  criolab: 1,
  supermercado: 1,
  pizzaria: 1,
  hamburgueria: 1,
  hospital: 1,
  delegacia: 1,
  academia: 2,
  gincana: 3,
  jetpack: 5,
  arsenal: 6,
  corrida: 7,
  universidade: 8,
  escola: 8,
  biblioteca: 8,
  noturno: 9,
  forja: 10,
  boxe: 11,
  igreja: 11,
  laminas: 12,
  paint: 13,
});

/** Partes do jogo que abrem por nível sem ser um prédio (o servidor recusa a rota). */
const FEATURE_LEVELS = Object.freeze({
  // luta: arma inicial, luta de treino e monstros da rua (antes disso, sem luta)
  fight: 4,
  // Convocações (gacha)
  gacha: 7,
  // Laboratório completo: a loja de fragmentos (02/12/2026; antes embrião, genética e acelerador)
  lab_full: 12,
  // o 2º acessório (slot "relic"; o 1º é o amuleto)
  accessory_2: 13,
  // refino de arma/runa e receitas raras (as que pedem uma receita aprendida)
  refine: 14,
  // mercado de personagens entre jogadores
  char_market: 15,
});

/** Nunca fecham, qualquer que seja a tabela (casa, comida, Laboratório, hospital, delegacia). */
const ALWAYS_OPEN = Object.freeze(["criolab", "supermercado", "pizzaria", "hamburgueria", "hospital", "delegacia"]);

const minLevelOf = (id) => (ALWAYS_OPEN.includes(id) ? 1 : BUILDING_LEVELS[id] || 1);
const featureLevelOf = (f) => FEATURE_LEVELS[f] || 1;
const isOpen = (id, level, bypass = false) => bypass || Number(level) >= minLevelOf(id);

/**
 * Uma missão curta por prédio quando ele abre, mostrando como funciona.
 * Mesmo motor dos capítulos (check de MeuMundoQuestService.satisfied), guardada
 * em tb_mm_quest com quest_id "pr_<id>". Vale MISSION_XP para o personagem e
 * o treinador (o XP de missão não tem teto do dia).
 */
const MISSION_XP = 30;
const BUILDING_QUESTS = Object.freeze(
  [
    { id: "pr_academia", minLevel: 2, place: "academia", check: "practice:training", xp: MISSION_XP },
    { id: "pr_gincana", minLevel: 3, place: "gincana", check: "game:gincana", xp: MISSION_XP },
    // nível 4: a arma inicial vai para a mochila quando a missão abre (como o passo do capítulo)
    { id: "pr_arma", minLevel: 4, place: "academia", check: "weapon", xp: MISSION_XP, grant: "starter" },
    { id: "pr_treino", minLevel: 4, place: "academia", check: "tutorialFight", xp: MISSION_XP },
    { id: "pr_jetpack", minLevel: 5, place: "jetpack", check: "game:jetpack", xp: MISSION_XP },
    { id: "pr_arsenal", minLevel: 6, place: "arsenal", check: "armory", xp: MISSION_XP },
    { id: "pr_corrida", minLevel: 7, place: "corrida", check: "game:corrida", xp: MISSION_XP },
    { id: "pr_estudo", minLevel: 8, place: "universidade", check: "practice:studying", xp: MISSION_XP },
    { id: "pr_noturno", minLevel: 9, place: "noturno", check: "game:noturno", xp: MISSION_XP },
    { id: "pr_forja", minLevel: 10, place: "forja", check: "forge", xp: MISSION_XP },
    { id: "pr_boxe", minLevel: 11, place: "boxe", check: "game:boxe", xp: MISSION_XP },
    { id: "pr_igreja", minLevel: 11, place: "igreja", check: "practice:praying", xp: MISSION_XP },
    { id: "pr_hall", minLevel: 12, place: "laminas", check: "hallChallenge", xp: MISSION_XP },
    { id: "pr_laboratorio", minLevel: 12, place: "criolab", check: "ack", xp: MISSION_XP },
    { id: "pr_paint", minLevel: 13, place: "paint", check: "game:paint", xp: MISSION_XP },
  ].map((q) => Object.freeze(q))
);
const BUILDING_QUEST_BY_ID = new Map(BUILDING_QUESTS.map((q) => [q.id, q]));

module.exports = { BUILDING_LEVELS, FEATURE_LEVELS, ALWAYS_OPEN, minLevelOf, featureLevelOf, isOpen, BUILDING_QUESTS, BUILDING_QUEST_BY_ID, MISSION_XP };
