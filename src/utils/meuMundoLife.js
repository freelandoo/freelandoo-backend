// src/utils/meuMundoLife.js
//
// MEU MUNDO 3D — a VIDA do hóspede (mm3d-13). Fonte única das regras.
//
// ═══ COMO FUNCIONA ═══
// Simulação PREGUIÇOSA e DETERMINÍSTICA: nada roda em segundo plano. Quem lê
// ou age (MeuMundoLifeService) trava a linha do hóspede, chama
// `simulate(state, agora)` — que avança do `simAt` gravado até agora em
// passos de no máximo 15 min, quebrando exatamente nos limites (fim da
// atividade, fim de efeito, fim de janela de refeição, meia-noite) — aplica
// a ação e grava. Simular 10 h de uma vez dá o MESMO resultado que simular
// 10 vezes 1 h (o teste confere). Por isso deixar o personagem estudando e
// fechar o jogo funciona: ao voltar, as horas são contadas.
//
// ═══ RELÓGIO ═══
// O relógio do jogo é o de Brasília (UTC−3 fixo — o Brasil não tem horário
// de verão desde 2019), igual para todo mundo; 1 h de jogo = 1 h real. O fuso
// é do JOGO, não do aparelho nem do lugar: ninguém troca, e cada refeição tem
// id próprio (dia local do horário nominal + hora) — não há como duplicar.
// Refeições (2026-10-24, ver MEALS): 10, 14, 18 e 22 h, aceitas de 2 h antes
// até 2 h depois (inclusive); passou disso, 2 h de penalidade GRADUAL.
//
// ═══ UNIDADES ═══
// Vitais 0–100; inteligência, força e velocidade 0–1000 (ATTR). Taxas "por hora". Tempo em ms (epoch) nas
// fronteiras e em horas (dt) dentro do passo. Massa em kg, energia da comida
// em kcal. As regras por extenso estão no plano
// (MEU MUNDO 3D/planos/2026-10-20-mm3d-13-vida-do-hospede.md) e no REGISTRO.

const HOUR = 3600 * 1000;
const STEP_MS = 15 * 60 * 1000;
const MAX_CATCHUP_MS = 60 * 24 * HOUR; // além disso, o tempo passa sem simular

const DAY = 24 * HOUR;

const CLOCK = Object.freeze({
  OFFSET_MIN: -180, // America/Sao_Paulo
  MEALS: [10, 14, 18, 22],
});

// ═══ AGENDA DAS REFEIÇÕES (2026-10-24) ═══
// Cada refeição aceita comida de BEFORE_H antes a AFTER_H depois do horário
// (10 h: 08–12 h; 22 h: 20–24 h). A tolerância não pune. Terminada a
// tolerância sem a refeição quitada, PENALTY é aplicado aos poucos durante
// PENALTY_H (10 h: 12–14 h), pela fração exata do tempo — às 13 h vai metade,
// às 14 h vai tudo e para. Comer no atraso para o resto (proporcional ao
// crédito que faltava); o que já foi perdido não volta.
//  • Saciedade: no atraso a agenda SUBSTITUI o decaimento natural (vale o mais
//    forte dos dois, nunca a soma) — a mesma fome não é cobrada duas vezes.
//  • Saúde: a penalidade aguda não desce abaixo de HEALTH_FLOOR; dali para
//    baixo é a deterioração prolongada (EXPOSURE), que precisa de tempo.
//  • Crédito: cada item tem `meal` (1 = refeição inteira, fração = lanche,
//    0 = não conta — bebida não quita refeição). Porções se somam dentro da
//    mesma refeição até DONE_AT; a sobra NÃO vai para a próxima.
const MEALS = Object.freeze({
  HOURS: CLOCK.MEALS,
  BEFORE_H: 2,
  AFTER_H: 2,
  PENALTY_H: 2,
  PENALTY: Object.freeze({ satiety: 25, energy: 10, stress: 10, health: 10 }),
  HEALTH_FLOOR: 10,
  DONE_AT: 1,
});

// ═══ SONO ═══ — `awakeH` são as horas acordado (dormir desconta 3 h por
// hora; deitado acordado conta meia). Logout NÃO é dormir: o tempo segue.
const SLEEP = Object.freeze({
  WARN_H: 16, // aviso "Já estou há N horas acordado"
  STRESS_PER_H: 0.12, // estresse extra por hora acima de WARN_H
});

// ═══ EXPOSIÇÃO ACUMULADA ═══ — horas × gravidade (0–1) em que o hóspede
// esteve em estado crítico. Sobe enquanto dura, desce (RECOVER por hora) quando
// passa. É o que separa "um dia ruim" (recuperável) de negligência: o dano de
// fome prolongada, o desgaste da vida e as consequências de longo prazo saem
// daqui, nunca de um limiar cruzado uma vez. A simulação nunca reprocessa um
// intervalo (simAt), então nada é contado duas vezes.
const EXPOSURE = Object.freeze({
  KEYS: ["hunger", "sleep", "stress", "health"],
  RECOVER: Object.freeze({ hunger: 0.5, sleep: 0.5, stress: 0.4, health: 0.25 }),
  HOSPITAL_RECOVER: 3, // internado, a exposição desce 3× mais rápido (tratamento)
  STARVE_AFTER: 8, // horas-críticas de fome antes do dano de inanição
  STARVE_RAMP: 16,
});

// ═══ VIDA ═══ — orçamento de LIFE_DAYS dias equivalentes. Bem cuidado,
// cada dia real gasta 1 (vida nominal = 2 anos reais); em estado crítico o
// desgaste acelera (WEAR × gravidade). Idade cronológica = agora − born_at
// (não entra na conta: o desgaste basal JÁ é 1 dia por dia). Comida e sono
// reduzem o desgaste futuro, nunca devolvem o gasto.
const LIFE = Object.freeze({
  DAYS: 730,
  WEAR: Object.freeze({ hunger: 12, sleep: 10, stress: 6, health: 10 }),
  WARN_LEFT_DAYS: 30,
});

// ═══ IDADE PELA EXPERIÊNCIA (03/12/2026, regra do Alex) ═══ — o personagem fica adulto e
// velho pelo que ele VIVE e pelo que ele LUTA: idade = dias de vida (wearDays, que já corre
// mais rápido quando maltratado) + vitórias ÷ DAY_WINS. "Vitórias" = o XP do personagem
// contado em vitórias de referência do nível (Adv.expWins — o serviço põe em `s._expWins`).
//  • 20 vitórias/dia: adulto em 15 dias e velho em 30; 10/dia: 20 e 40; parado: 30 e 60.
//  • Velho = perto da morte: pode morrer a qualquer momento (DEATH_P por dia, sorteio pela
//    semente) — o aviso pede a criogenia. Chegou a velho com metade da idade vinda das lutas
//    (≥ 20 vitórias/dia) = SELO DE QUALIDADE, que vale mais na mistura (characters/rules.ts).
//  • Quem é de antes da regra começa no ponto em que está, sem pular etapa (ageOff).
const AGE = Object.freeze({ DAY_WINS: 20, ADULT: 30, OLD: 60, DEATH_P: 0.2, LEGACY_YOUNG: 29, LEGACY_ADULT: 45 });

// ═══ SEM ENERGIA (03/12/2026, regra do Alex) ═══ — zerou a energia acordado: não luta nem
// entra em minijogo, vai para casa, anda devagar e não corre; um café dá mais GRACE_FIGHTS
// lutas (uma vez); acordado assim perde HEALTH_H de saúde por hora. Dormir até CLEAR_AT de
// energia tira o estado.
const SPENT = Object.freeze({ GRACE_FIGHTS: 3, CLEAR_AT: 60, HEALTH_H: 3, PACE: 0.35, COFFEE: "cafe" });

// ═══ FÔLEGO DE CORRIDA ═══ — segundos de corrida com o fôlego cheio e
// segundos para encher de novo, pela condição (a sala aplica; ver
// meuMundoMotion.js STAMINA). Energia geral ≠ fôlego: correr não gasta energia.
const STAMINA = Object.freeze({
  BASE_S: 45,
  SPEED_S: 0.06, // + segundos por ponto de velocidade (0–1000)
  MIN_S: 6,
  REFILL_S: 20,
});

// praying (mm3d-37d): rezar na igreja; jail (mm3d-37f): preso na delegacia —
// como o hospital, só a vida/o servidor põe alguém preso.
const ACTIVITIES = Object.freeze(["idle", "lying", "sleeping", "studying", "training", "working", "hospital", "praying", "jail"]);
// Horas que o jogador pode marcar em cada atividade (deitar sem hora = até levantar).
const ACTIVITY_HOURS = Object.freeze({
  studying: [1, 72],
  training: [1, 72],
  working: [1, 72],
  sleeping: [1, 16],
  lying: [1, 24],
  praying: [1, 3],
});

// Por hora: energia, saciedade, estresse e o multiplicador do gasto calórico.
const RATES = Object.freeze({
  idle: { energy: -4.5, satiety: -6.5, stress: -1, kcal: 1.3 },
  lying: { energy: 3, satiety: -5, stress: -4, kcal: 1.0 },
  sleeping: { energy: 12, satiety: -3, stress: -3.5, kcal: 0.9 },
  studying: { energy: -7, satiety: -6.5, stress: 2.2, kcal: 1.4 },
  training: { energy: -11, satiety: -10, stress: -2.5, kcal: 6.0 },
  working: { energy: -6.5, satiety: -7, stress: 3, kcal: 1.6 },
  hospital: { energy: 6, satiety: 0, stress: -2, kcal: 1.0 },
  // Rezar (mm3d-37d): o estresse cai rápido e o humor sobe (ver o humor).
  praying: { energy: -1.5, satiety: -4, stress: -15, kcal: 1.0 },
  // Preso (mm3d-37f): parado na cela, a cabeça pesa.
  jail: { energy: -3, satiety: -5, stress: 2, kcal: 1.0 },
});

// 03/12/2026 (Alex): "os deuses consomem 10% menos de energia em tudo" — todo GASTO de energia (vida, luta,
// minijogo) de quem é deus sai × GOD_ENERGY; a recuperação (dormir, deitar, hospital) não muda. `s._god` é
// marcado pelo MeuMundoLifeService.withLife pela espécie do personagem ativo (não é gravado).
const GOD_ENERGY = 0.9;
/** Gasto de energia (negativo) de quem é deus encolhe 10%; ganho fica igual. */
const energySpend = (s, de) => (de < 0 && s && s._god ? de * GOD_ENERGY : de);

const RULES = Object.freeze({
  BASE_KCAL_H: 70,
  // Na vida real 1 kg de gordura ≈ 7.700 kcal; no jogo o corpo responde 2×
  // mais rápido (uma semana de porcaria tem que aparecer).
  KCAL_PER_KG: 3850,
  FULL_SATIETY: 92, // acima disso a comida é recusada ("está cheio")
  COLLAPSE_AFTER_H: 6, // horas com energia zerada (sem estimulante) até desmaiar
  COLLAPSE_SLEEP_H: 8,
  HOSPITAL_AT: 15, // saúde
  DISCHARGE_AT: 60,
  DISCHARGE_MAX_TOX: 20,
  ADMIT_SEQUEL: 8, // vitalidade perdida por internação
  INFARCT_SEQUEL: 20,
  INFARCT_DAMAGE: 55,
  FATAL_VITALITY: 20, // internado com vitalidade ≤ isto não resiste
  START_COINS: 500,
  WORK_COINS_H: 14,
  // A7: as moedas do jogo são Esmeralda. O trabalho rende no máximo isto por
  // dia de Brasília (teto PRÓPRIO, separado do teto do engajamento). Conta de
  // hoje: 14/h × (0,6 + int/1000) × foco × ~6–8 h úteis ≈ 130–180. O admin
  // muda em emerald_settings.work_daily_cap (chega pela carteira: workCap).
  WORK_COINS_DAY: 150,
  // Recuperação de saúde por hora (só com fome, sono, estresse e toxicidade
  // sob controle); bem alimentado (saciedade > FED_AT e dieta ≥ 0) soma FED.
  // Dormir rende 3/h e o hospital também (pedido do Alex, 2026-10-26: doente
  // todo dia estava chato); multivitamínico ×MULTIVIT, com creatina junto
  // ×MULTIVIT_CREATINE. Comida natural (`heal`) devolve pontos na hora.
  RECOVERY: { idle: 0.25, lying: 0.4, sleeping: 3, hospital: 3, FED: 0.2, FED_AT: 40, MULTIVIT: 1.3, MULTIVIT_CREATINE: 1.7 },
  // Gordo (BODY.FAT_AT): todo dano à saúde pesa 1,2× (pedido do Alex, 2026-10-21).
  FAT_HEALTH_MUL: 1.2,
  // Saúde baixa pesa no resto (pedido do Alex, 2026-10-26: "não pode estar
  // disposto e sem estresse com a saúde grave"). Fator u = 0 com saúde ≥ FROM
  // e 1 com saúde ≤ FULL. Energia: teto 100 − ENERGY_CAP·u; estresse: piso
  // STRESS_FLOOR·u (até STRESS_MAX). Grave (< 35) = no máximo "Bem" e no
  // mínimo "Tenso". Sem gasto extra e com o gasto do dia encolhendo junto
  // com o teto: senão vira ciclo vicioso (energia zera → dano → saúde pior);
  // os limites nunca travam a recuperação (energia > 25 e estresse < 70).
  UNWELL: Object.freeze({ FROM: 60, FULL: 15, ENERGY_CAP: 60, STRESS_FLOOR: 72, STRESS_MAX: 60 }),
});

// ═══ GELADEIRA ═══ — estoque por pessoa (mig 301). O Mercado do STATUS
// compra para cá; comer é na geladeira da casa. Toda pessoa ganha STARTER
// uma vez (para a primeira refeição não depender de ir ao mercado).
const FRIDGE = Object.freeze({
  STARTER: Object.freeze({ prato_feito: 2, frango_salada: 1, iogurte_aveia: 2, bowl_frutas: 1, agua_coco: 2, cafe: 2 }),
  MAX_STACK: 99, // por item
  MAX_BUY: 10, // por compra
});
/** VS5: o kit de chegada na dieta da classe do jogador (sem classe = o de carne). */
const starterFor = (diet) => Object.fromEntries(Object.entries(FRIDGE.STARTER).map(([id, n]) => [forDiet(id, diet), n]));

// ═══ CORPO ═══ — desde 2026-10-21 o tipo físico NÃO se escolhe: sai daqui.
// Todo hóspede nasce MUITO magro (~8–10% de gordura); a comida soma gordura
// (kcal), o gasto do dia tira, e só o TREINO soma massa magra. Comer sem
// atividade física só engorda. `bodyHint` é só a leitura do físico (o corpo do personagem padrão,
// que seguia ela, saiu em 2026-11-14).
const BODY = Object.freeze({
  SLIM_BELOW: 13, // % de gordura
  FAT_AT: 25,
  STRONG_MAX_FAT: 20,
  STRONG_FFMI: 20, // massa magra / altura² (nasce ~16,5)
  STRONG_STRENGTH: 600,
});

// ═══ ATRIBUTOS (sem teto, regra do Alex em 2026-11-06) ═══ — progressão longa:
// com o ritmo máximo de todo dia, 800 leva ~1 ano e 900 ~2 anos.
//  • Ganho por hora ÚTIL = base × (1 − v/CURVE_AT)² × multiplicadores, nunca menos
//    que CURVE_MIN do base: depois de ~950 sobe devagar, mas não para.
//  • Só as primeiras USEFUL_H horas do dia rendem (o músculo/a cabeça precisa
//    recuperar); passando disso, OVER_FACTOR.
//  • Permanência: cada atributo guarda o maior valor já alcançado (`peaks`) e
//    nunca cai abaixo de FLOOR × pico; abaixo do pico ganha REGAIN× (memória).
//  • O hóspede nasce na casa das dezenas (15–35) — mig 298.
const ATTR = Object.freeze({
  // MAX é só a escala (salário, faixa da barra): não é teto
  MAX: 1000,
  CURVE_AT: 1100,
  CURVE_MIN: 0.02,
  // B10: trainAcc = o saco de pancada treina a acurácia (B7).
  GAIN_H: { studyInt: 1.6, trainStr: 2.0, trainSpd: 1.4, workInt: 0.2, trainAcc: 1.6 },
  USEFUL_H: { studying: 5, training: 4 },
  OVER_FACTOR: 0.05,
  REGAIN: 2,
  FLOOR: { intelligence: 0.9, strength: 0.6, speed: 0.6, dexterity: 0.6, accuracy: 0.6, vigor: 0.6 },
  // Sem praticar, cai por dia (2026-11-03, pedido do Alex): força, velocidade
  // e destreza 5 pontos (até 60% do pico); inteligência 1 (até 90%). Só cai
  // depois de DECAY_AFTER_H sem praticar aquele atributo — quem treina todo
  // dia não perde nas horas em que não está treinando.
  // B7 (2026-11-08): acurácia segue a regra de força/velocidade/destreza.
  DECAY_DAY: { intelligence: 1, strength: 5, speed: 5, dexterity: 5, accuracy: 5, vigor: 5 },
  DECAY_AFTER_H: 24,
  // mm3d-59: ORÇAMENTO DIÁRIO (pontos-base, ANTES da curva, dia de Brasília).
  // Todas as fontes do mesmo atributo (academia, universidade, minijogos,
  // lutas) gastam o mesmo saldo; os multiplicadores (disciplina, suplementos,
  // anabolizante, universidade) aumentam o base e por isso batem o teto antes,
  // nunca passam dele. Trocar de jogo/classe/personagem ou reconectar não reinicia.
  BUDGET: { strength: 12, intelligence: 12, dexterity: 12, speed: 8, accuracy: 12, vigor: 12 },
});
/** Os três que crescem com o adulto (+20%) e entram na régua do crescer. */
const TRAINED = Object.freeze(["intelligence", "strength", "speed"]);
/**
 * Os atributos de prática (mm3d-59: + destreza; B7, 2026-11-08: + ACURÁCIA). A acurácia nasce
 * em 0 e ainda nada a treina (o B10 faz o saco de pancada treiná-la); entra no Poder
 * (meuMundoPower.js). Não confundir com o rótulo "Acuracidade" que a tela dá à chave
 * `strength` desde 2026-11-06.
 */
// 2026-12-03 (Alex): + VIGOR — os pontos de HP que os minijogos dão (cada ponto = +1 de vida máxima na luta;
// a tela soma no HP da Ficha). Nasce em 0 e cai sem praticar como força/velocidade/destreza.
const ATTRS = Object.freeze(["strength", "intelligence", "dexterity", "speed", "accuracy", "vigor"]);
/** Destreza de quem nasce (e o backfill da mig 320): pela semente, sem sortear de novo. */
const birthDexterity = (seed) => 15 + (Math.abs(Number(seed) || 0) % 16);

// ═══ CRESCER (mm3d-58; regra nova do Alex em 2026-11-02) ═══ — o hóspede
// nasce JOVEM e vira ADULTO pelo que ele CONQUISTA, não só pelo tempo:
//  • idade mínima MIN_DAYS (1 mês de jogo: é quando o jovem termina de
//    crescer — 1,40 m → 1,70/1,65, ver meuMundoHeights.js GROW);
//  • e FORÇA e INTELIGÊNCIA subiram TARGET desde que nasceu (pelo pico: uma
//    semana parado não desfaz o caminho).
// O alvo é a MÉDIA entre o máximo do mês (tudo no talo: disciplina alta,
// whey + pré-treino + creatina + anabolizante, universidade + estimulante —
// força +502, inteligência +358) e o jogador bom sem suplemento (força +226,
// inteligência +261): força +350, inteligência +300. No talo, vira adulto com
// 1 mês; bom sem suplemento, ~55 dias; metade do treino, ~4 meses e meio —
// e quem é maltratado gasta a vida mais rápido (LIFE.WEAR) e pode morrer
// jovem. Virou adulto: +20% em cada atributo e saúde 100.
const GROWTH = Object.freeze({
  MIN_DAYS: 30,
  TARGET: Object.freeze({ strength: 350, intelligence: 300 }),
  /** Quem nasceu antes da regra nova: o ponto de partida (o hóspede nasce com 15–30). */
  LEGACY_BASE: 25,
  BONUS: 0.2,
});
const GROWN = Object.freeze(["strength", "intelligence"]);

// ═══ LUGARES (mm3d-37b) ═══ — treino e estudo só dentro do prédio do centro
// (pedido do Alex). A atividade guarda o lugar; a universidade cobra a hora de
// aula (moedas do jogo, na largada) e rende mais; biblioteca e escola são de
// graça. Trabalhar continua em qualquer lugar.
const PLACES = Object.freeze({
  training: Object.freeze(["academia"]),
  studying: Object.freeze(["universidade", "biblioteca", "escola"]),
  // mm3d-37d: rezar é na igreja.
  praying: Object.freeze(["igreja"]),
});
const PLACE_RULES = Object.freeze({
  academia: Object.freeze({ mul: 1, feeH: 0 }),
  universidade: Object.freeze({ mul: 1.5, feeH: 8 }),
  biblioteca: Object.freeze({ mul: 1, feeH: 0 }),
  escola: Object.freeze({ mul: 1, feeH: 0 }),
  igreja: Object.freeze({ mul: 1, feeH: 0 }),
});
// ═══ APARELHOS E CURSOS POR NÍVEL (B10, 2026-11-08; decisão pela recomendação da FILA) ═══
// Dentro do prédio a pessoa escolhe ONDE treina/estuda. Cada aparelho tem níveis
// travados pelo próprio atributo (só pega o nível com o mínimo) e rende mais por hora
// quanto mais alto (`mul` multiplica o ganho-base; o orçamento do dia continua igual,
// então quem treina pesado bate o teto antes — nunca passa dele).
//  • pesos   → força         · esteira → velocidade (velocidade máxima travada pela velocidade)
//  • saco    → velocidade + acurácia (um nível só; o atributo novo do B7)
//  • curso (universidade) e livro (biblioteca/escola) → inteligência; a escola vai até o nível 2
// Sem aparelho (servidor/tela antigos) = o treino de sempre (força + velocidade).
const TIER_MIN = Object.freeze([0, 150, 300, 500, 750]);
const TIER_MUL = Object.freeze([1, 1.15, 1.3, 1.45, 1.6]);
const STATIONS = Object.freeze({
  weights: Object.freeze({ kind: "training", attr: "strength", places: Object.freeze(["academia"]), maxTier: 5 }),
  treadmill: Object.freeze({ kind: "training", attr: "speed", places: Object.freeze(["academia"]), maxTier: 5 }),
  bag: Object.freeze({ kind: "training", attr: null, places: Object.freeze(["academia"]), maxTier: 1 }),
  course: Object.freeze({ kind: "studying", attr: "intelligence", places: Object.freeze(["universidade"]), maxTier: 5 }),
  book: Object.freeze({ kind: "studying", attr: "intelligence", places: Object.freeze(["biblioteca", "escola"]), maxTier: 5, placeMax: Object.freeze({ escola: 2 }) }),
});
/** "weights:3" → { id, tier }; inválido = null. */
function parseStation(raw) {
  const m = /^([a-z]+)(?::([1-9]))?$/.exec(String(raw || ""));
  if (!m || !STATIONS[m[1]]) return null;
  return { id: m[1], tier: m[2] ? Number(m[2]) : 1 };
}
/** Pode usar o aparelho/curso? Devolve o código do erro ou null. */
function stationBlock(s, kind, place, raw) {
  if (raw == null || raw === "") return null;
  const st = parseStation(raw);
  if (!st) return "station";
  const def = STATIONS[st.id];
  if (def.kind !== kind || !def.places.includes(place)) return "station";
  const max = Math.min(def.maxTier, (def.placeMax && def.placeMax[place]) || def.maxTier);
  if (st.tier > max) return "station";
  if (def.attr && (Number(s[def.attr]) || 0) < TIER_MIN[st.tier - 1]) return "tier";
  return null;
}
const stationMul = (st) => TIER_MUL[(st ? st.tier : 1) - 1] || 1;

// Cardápio dos restaurantes do centro (mm3d-37c): pede no balcão e come na
// hora (vale a refeição como qualquer prato). Comprar para a geladeira é só
// no supermercado.
// VS5: o prédio `pizzaria` é o BANCO DE SANGUE e o `hamburgueria` é o AÇOUGUE (ids da planta iguais).
const MENUS = Object.freeze({
  pizzaria: Object.freeze(["pao_sangue", "torta_sangue", "espeto_morcela", "bolinho_sangue", "soda_sangue", "agua_coco"]),
  hamburgueria: Object.freeze(["hamburguer", "pizza", "cachorro_quente", "coxinha", "refrigerante", "agua_coco"]),
});
const MARKET_PLACE = "supermercado";

// ═══ CRIMES (mm3d-37f) ═══ — pedido do Alex: dirigir na praça e atropelar
// alguém levam à delegacia. A sala do centro vê o crime; aqui mora a pena.
//  - praça: a 1ª vez no dia é multa (até o que tiver); a reincidência, prisão;
//  - atropelamento: prisão.
// Preso = atividade "jail" por alguns MINUTOS (tempo de verdade), na cela;
// nada de estudar, treinar, trabalhar ou rezar até sair.
const CRIME = Object.freeze({ PLAZA_FINE: 50, PLAZA_JAIL_MIN: 15, HIT_JAIL_MIN: 30 });

// Lesão (efeito "injury", deixado pelo boxe antigo, mm3d-43): fora do
// hospital a saúde volta pela metade até ele vencer.
const INJURY_RECOVERY = 0.5;

/** Moedas para marcar `hours` de `kind` em `place` (0 = de graça). */
function placeFee(kind, place, hours) {
  if (!PLACES[kind] || !PLACE_RULES[place]) return 0;
  return Math.round(PLACE_RULES[place].feeH * Number(hours || 0));
}

// ═══ ROTINA ═══ — estudar/treinar/trabalhar por horas não é maratona: o
// hóspede dorme quando a energia acaba, descansa quando o estresse estoura e
// come nas janelas (comprando com as moedas do jogo), depois volta à tarefa.
const ROUTINE = Object.freeze({
  KINDS: ["studying", "training", "working"],
  SLEEP_AT_ENERGY: 12,
  SLEEP_H: 8,
  REST_AT_STRESS: 80,
  REST_H: 3,
  MIN_LEFT_H: 1, // com menos que isso sobrando, ele só termina
  // Bateu as horas úteis do dia (estudo/treino): descansa deitado até a hora
  // de dormir, dorme e retoma de manhã.
  BED_AT: 23,
  WAKE_AT: 7,
  MEALS: ["prato_integral", "prato_feito", "miojo"], // o melhor que a carteira paga (carne; o Vampiro come os pares)
});

// Ritmo de caminhada pelo estado do corpo (a sala aplica; o cliente espelha
// em engine/motion.ts — paceSpeeds).
const PACE = Object.freeze({ NORMAL: 1, TIRED: 0.7, EXHAUSTED: 0.42 });

// ═══ CATÁLOGO ═══ — preços em moedas do jogo (não é Polén nem saldo).
// Saudável é caro, porcaria é barata (pedido do Alex).
// kcal, sat (saciedade), sugar/sodium 0–10, nutri −10…+10 (qualidade),
// protein (g), mood (prazer por 2 h), energy/stress instantâneos, tox
// (toxicidade), effect = [id, horas], meal = crédito de refeição (MEALS:
// 1 quita, fração é lanche, 0 não conta), heal = saúde na hora (comida
// natural, mais cara; nunca passa da vitalidade).
// VS1 (2026-11-14): `name` = o nome da tela em pt (apresentação 06: Empório, tônicos, elixires,
// comida de taverna); os ids ficam (despensa, recibos, fotos). A tela traduz por `item_<id>`.
// VS7 (2026-11-15): a cozinha da Raposa mágica = povo do Sol, terra de Lúmen (caça pequena, javali,
// mel de girassol, frutas do bosque; o prato mais caro é assado na Chama do Sol).
// VS5 (2026-11-15, pedido do Alex: "bolsa de sangue ao invés de salmão"): cada CLASSE come o seu.
// `diet` = "carne" (Raposa: Açougue, caça, mel e frutas) ou "sangue" (Vampiro: Banco de Sangue);
// null = de todos (água da fonte, café, tônicos, elixires). Deus, Sergio, Ekaterina e os
// especiais comem tudo. Cada comida da Raposa tem um PAR do Vampiro com os MESMOS números
// (preço, saciedade, kcal, nutrição, crédito de refeição): a economia não muda. A Raposa ficou
// com os ids de antes (despensa, recibos, alma e fotos); o Vampiro tem ids novos (PAIR).
// Plano: MEU MUNDO 3D/planos/2026-11-15-mercado-sangue-e-acougue.md.
// 03/12/2026 (Alex): os DEUSES ganham comida própria — `diet` = "deus" (o banquete do Céu), de novo um
// PAR de cada comida da Raposa com os mesmos números (GOD_PAIRS). Quem come o quê agora é por espécie
// (DIETS): Raposa e os humanos (Sergio, Ekaterina) = carne; Vampiro e os monstros (Ciborgue, Cavaleiro,
// Golem, Dama das Garras, Brutamontes) = sangue; os deuses = deus. Ninguém mais "come tudo".
// O Empório tem um caixa por dieta (centro: supermercado, `diet` no checkout).
const I = (id, kind, name, price, o = {}) =>
  Object.freeze({ id, kind, name, price, currency: "coins", diet: null, meal: 0, kcal: 0, sat: 0, sugar: 0, sodium: 0, nutri: 0, protein: 0, mood: 0, energy: 0, stress: 0, tox: 0, heal: 0, effect: null, ...o });

const BASE_ITEMS = [
  // Comida saudável (cara)
  I("salmao_legumes", "food", "Truta dourada assada na Chama do Sol", 75, { diet: "carne", meal: 1, kcal: 520, sat: 45, sodium: 3, nutri: 10, protein: 38, mood: 6, heal: 3 }),
  I("frango_salada", "food", "Coelho do campo com ervas de Lúmen", 55, { diet: "carne", meal: 1, kcal: 430, sat: 40, sodium: 3, nutri: 9, protein: 40, mood: 4, heal: 3 }),
  I("prato_integral", "food", "Prato da toca (grãos, carne de caça e folhas)", 34, { diet: "carne", meal: 1, kcal: 560, sat: 48, sodium: 3, nutri: 8, protein: 24, mood: 4 }),
  I("bowl_frutas", "food", "Cesto de amoras e frutas de Lúmen", 38, { diet: "carne", meal: 0.5, kcal: 260, sat: 22, sugar: 4, nutri: 7, protein: 3, mood: 6, heal: 3 }),
  I("omelete_legumes", "food", "Ovos de codorna na frigideira", 26, { diet: "carne", meal: 0.8, kcal: 330, sat: 30, sodium: 3, nutri: 7, protein: 22, mood: 3 }),
  I("iogurte_aveia", "food", "Mingau de aveia com mel de girassol", 24, { diet: "carne", meal: 0.5, kcal: 280, sat: 25, sugar: 2, nutri: 7, protein: 14, mood: 3 }),
  I("sopa_legumes", "food", "Sopa de raízes do bosque", 32, { diet: "carne", meal: 0.7, kcal: 220, sat: 28, sodium: 4, nutri: 7, protein: 8, mood: 3, heal: 3 }),
  I("agua_coco", "drink", "Água da fonte", 12, { meal: 0.1, kcal: 60, sat: 4, sugar: 2, nutri: 4, energy: 3 }),
  // Comida do dia a dia
  I("prato_feito", "food", "Prato do caçador (carne assada, feijão e batata)", 18, { diet: "carne", meal: 1, kcal: 850, sat: 50, sodium: 6, nutri: 1, protein: 32, mood: 7 }),
  // Porcaria (barata)
  I("hamburguer", "food", "Empadão de caça", 12, { diet: "carne", meal: 1, kcal: 1100, sat: 45, sugar: 3, sodium: 8, nutri: -7, protein: 28, mood: 12 }),
  I("pizza", "food", "Costela de javali na brasa", 10, { diet: "carne", meal: 1, kcal: 900, sat: 40, sugar: 2, sodium: 8, nutri: -6, protein: 30, mood: 12 }),
  I("cachorro_quente", "food", "Linguiça de javali no espeto", 8, { diet: "carne", meal: 0.7, kcal: 620, sat: 32, sugar: 2, sodium: 8, nutri: -6, protein: 16, mood: 9 }),
  I("coxinha", "food", "Bolinho de caça frito", 5, { diet: "carne", meal: 0.4, kcal: 380, sat: 20, sodium: 6, nutri: -6, protein: 9, mood: 8 }),
  I("chocolate", "food", "Favo de mel de girassol", 5, { diet: "carne", meal: 0.2, kcal: 540, sat: 12, sugar: 9, nutri: -6, protein: 5, mood: 14 }),
  I("miojo", "food", "Caldo de osso da toca", 4, { diet: "carne", meal: 0.6, kcal: 380, sat: 22, sodium: 10, nutri: -7, protein: 7, mood: 5 }),
  I("salgadinho", "food", "Pele de galinha frita", 4, { diet: "carne", meal: 0.2, kcal: 450, sat: 12, sodium: 9, nutri: -8, protein: 5, mood: 9 }),
  I("biscoito_recheado", "food", "Biscoito de amora", 3, { diet: "carne", meal: 0.2, kcal: 480, sat: 12, sugar: 9, nutri: -8, protein: 4, mood: 10 }),
  I("refrigerante", "drink", "Sidra de maçã do sol", 3, { diet: "carne", kcal: 150, sat: 3, sugar: 10, nutri: -7, mood: 7, energy: 2 }),
  // Suplementos (VS7, 2026-11-15: do mundo — Leite de Mamute, Hidromel da Forja de Kragor, Sal da Pedraverde)
  I("albumina", "supplement", "Leite de Mamute", 15, { meal: 0.2, kcal: 110, sat: 6, nutri: 3, protein: 25, effect: ["albumin", 4] }),
  I("whey", "supplement", "Hidromel da Forja", 45, { meal: 0.2, kcal: 130, sat: 8, sugar: 1, nutri: 4, protein: 25, effect: ["whey", 4] }),
  I("pre_treino", "supplement", "Tônico de faísca", 30, { energy: 15, tox: 5, effect: ["preworkout", 3] }),
  I("creatina", "supplement", "Sal da Pedraverde", 35, { nutri: 1, effect: ["creatine", 24] }),
  I("multivitaminico", "supplement", "Elixir das sete ervas", 25, { nutri: 2, effect: ["multivit", 24] }),
  // Remédios
  // apresentação 05 (D9, 2026-11-11): Metformina e Losartana saíram junto com o diabetes e a
  // pressão alta (mig 443 devolve as moedas de quem tinha na despensa).
  I("calmante", "medicine", "Chá de Brasa Mansa", 25, { stress: -30, energy: -10, tox: 3, effect: ["calm", 8] }),
  // Estimulantes (para não dormir)
  I("cafe", "stimulant", "Café", 2, { kcal: 5, energy: 8, tox: 1, effect: ["coffee", 2] }),
  I("energetico", "stimulant", "Vapor engarrafado", 6, { kcal: 110, sugar: 7, energy: 15, tox: 4, mood: 4, effect: ["energy_drink", 3] }),
  I("estimulante", "stimulant", "Pó de Faísca", 40, { energy: 35, tox: 22, stress: 5, effect: ["stim", 8] }),
  // Anabolizante
  I("anabolizante", "anabolic", "Elixir de Ferro", 120, { tox: 15, mood: 4, effect: ["anabolic", 7 * 24] }),
  // G2 (18/12/2026, decisão do Alex): COMIDA FRACA que cai (50% em toda vitória na rua e nos minijogos; o passo
  // "fome" do capítulo 1 dá 1). ~15 de saciedade (o prato normal dá 40–50), sem humor nem cura; nenhuma loja vende
  // (`shop: false`: o servidor recusa comprar/pedir). Vai direto para a geladeira (catalog/loot.js WEAK_FOOD_IDS).
  I("carne_seca", "food", "Carne seca", 0, { diet: "carne", meal: 0.3, kcal: 200, sat: 15, sodium: 4, protein: 8, shop: false, weak: true }),
];
/** id da Raposa → [id do Vampiro, nome]. O par herda todos os números. */
const VAMPIRE_PAIRS = Object.freeze({
  salmao_legumes: ["bolsa_sangue", "Bolsa de sangue fresco"],
  frango_salada: ["sangue_cervo", "Taça de sangue de cervo"],
  prato_integral: ["caldo_sangue_graos", "Caldo de sangue com grãos"],
  bowl_frutas: ["ameixas_sangue", "Ameixas curtidas em sangue"],
  omelete_legumes: ["chourico", "Chouriço de sangue"],
  iogurte_aveia: ["pudim_sangue", "Pudim de sangue"],
  sopa_legumes: ["sopa_sangue", "Sopa escura de sangue"],
  prato_feito: ["prato_madrugada", "Prato da madrugada (sangue morno e pão preto)"],
  hamburguer: ["torta_sangue", "Torta de sangue"],
  pizza: ["pao_sangue", "Pão preto embebido em sangue"],
  cachorro_quente: ["espeto_morcela", "Espeto de morcela"],
  coxinha: ["bolinho_sangue", "Bolinho de sangue frito"],
  chocolate: ["bala_sangue", "Bala de sangue doce"],
  miojo: ["caldo_ralo", "Caldo ralo de sangue"],
  salgadinho: ["lascas_sangue", "Lascas de sangue seco"],
  biscoito_recheado: ["biscoito_sangue", "Biscoito de sangue doce"],
  refrigerante: ["soda_sangue", "Sangue gaseificado"],
  carne_seca: ["sangue_velho", "Sangue velho"],
});
/** 03/12/2026: id da Raposa → [id do deus, nome]. O banquete do Céu; o par herda todos os números. */
const GOD_PAIRS = Object.freeze({
  salmao_legumes: ["ambrosia_dourada", "Ambrosia dourada do banquete do Céu"],
  frango_salada: ["faisao_celeste", "Faisão celeste com ervas de nuvem"],
  prato_integral: ["prato_salao_dourado", "Prato do salão dourado (grãos de ouro, assado e folhas do Céu)"],
  bowl_frutas: ["figos_ouro", "Cesto de figos e uvas de ouro"],
  omelete_legumes: ["ovos_fenix", "Ovos de fênix na frigideira de ouro"],
  iogurte_aveia: ["creme_nuvem", "Creme de nuvem com mel do Céu"],
  sopa_legumes: ["sopa_estrelas", "Sopa de estrelas"],
  prato_feito: ["prato_banquete", "Prato do banquete (cordeiro dourado, pão de mel e uvas)"],
  hamburguer: ["torta_celeste", "Torta celeste de carne e mel"],
  pizza: ["pernil_celeste", "Pernil dourado na brasa do Céu"],
  cachorro_quente: ["espeto_trovao", "Espeto do trovão"],
  coxinha: ["bolinho_ambrosia", "Bolinho de ambrosia frito"],
  chocolate: ["doce_ouro", "Doce de ouro em folha"],
  miojo: ["caldo_nuvem", "Caldo de nuvem"],
  salgadinho: ["lascas_ouro", "Lascas de pão de ouro"],
  biscoito_recheado: ["biscoito_estrela", "Biscoito de estrela"],
  refrigerante: ["espumante_uva_ouro", "Espumante de uva dourada"],
  carne_seca: ["migalhas_banquete", "Migalhas do banquete"],
});
/** Pares por dieta: id da Raposa → [id do par, nome]. */
const DIET_PAIRS = Object.freeze({ sangue: VAMPIRE_PAIRS, deus: GOD_PAIRS });
// Classe de raridade da comida (17/11/2026, pedido do Alex: "comida também tem classe"). Mesma escala
// das armas (E…Divina, `mmItems/rules/rank.js`); sai da FUNÇÃO e da qualidade que a comida já tem — dentro
// de cada função a classe maior é a que mais ajuda e mais custa. O par do Vampiro herda a do par da Raposa.
// Plano: MEU MUNDO 3D/planos/2026-11-17-itens-classe-cartoes-npcs.md §1.
const FOOD_RANK = Object.freeze({
  miojo: "E", cachorro_quente: "E", pizza: "E", hamburguer: "E", biscoito_recheado: "E", salgadinho: "E", chocolate: "E", coxinha: "E", refrigerante: "E", cafe: "E",
  prato_feito: "D", agua_coco: "D", energetico: "D", albumina: "D",
  omelete_legumes: "C", sopa_legumes: "C", prato_integral: "C", iogurte_aveia: "C", multivitaminico: "C", pre_treino: "C",
  frango_salada: "B", bowl_frutas: "B", creatina: "B", calmante: "B", estimulante: "B",
  salmao_legumes: "A", whey: "A",
  anabolizante: "S",
  carne_seca: "E",
});
const ITEMS = Object.freeze(
  BASE_ITEMS.flatMap((base) => {
    const it = Object.freeze({ ...base, rank: FOOD_RANK[base.id] || "E" });
    const out = [it];
    for (const [diet, pairs] of Object.entries(DIET_PAIRS)) {
      const p = pairs[it.id];
      if (p) out.push(Object.freeze({ ...it, id: p[0], name: p[1], diet }));
    }
    return out;
  }),
);
const ITEM_BY_ID = new Map(ITEMS.map((it) => [it.id, it]));
/** Par da carne ↔ sangue (nos dois sentidos). */
const PAIR = Object.freeze(Object.fromEntries(Object.entries(VAMPIRE_PAIRS).flatMap(([a, [b]]) => [[a, b], [b, a]])));
/** Qualquer par (sangue ou deus) → o id da Raposa. */
const BASE_OF = Object.freeze(Object.fromEntries(Object.values(DIET_PAIRS).flatMap((pairs) => Object.entries(pairs).map(([a, [b]]) => [b, a]))));
/** O "lugar" da comida no cardápio (o id da Raposa): a alma gosta pelo par. */
const slotOf = (id) => BASE_OF[id] || id;
/** O item equivalente na dieta (sem par ou de todos = o mesmo). */
const forDiet = (id, diet) => {
  const it = ITEM_BY_ID.get(id);
  if (!it || !it.diet || !diet || it.diet === diet) return id;
  const base = BASE_OF[id] || id;
  if (diet === "carne") return base;
  const p = DIET_PAIRS[diet] && DIET_PAIRS[diet][base];
  return p ? p[0] : id;
};
/** Dieta da espécie do personagem (null = espécie desconhecida, come tudo). 03/12: deuses = "deus",
 * monstros = sangue, humanos = carne (ids das espécies em utils/meuMundoCharacters.js). */
const DIETS = Object.freeze({
  raposa: "carne", sergio: "carne", ekaterina: "carne",
  vampiro: "sangue", ciborgue: "sangue", cavaleiro: "sangue", golem: "sangue", garras: "sangue", brutamontes: "sangue",
  aurion: "deus", morkhan: "deus", kragor: "deus", zephyra: "deus", maru: "deus", iris: "deus", noctis: "deus", aeryn: "deus", varkos: "deus",
});
// 04/12: os monstros dos Domínios v3 (personagem de teste do admin) também bebem sangue.
// 05/12: as linhas de corpo das classes comem como a classe (vampir* = sangue, raposa* = carne).
const { MONSTER_KIT, lineClan } = require("./meuMundoCharacters");
const dietOf = (species) => DIETS[species] || (MONSTER_KIT[species] ? "sangue" : lineClan(species) ? DIETS[lineClan(species)] : null);
const canEat = (it, diet) => !it || !it.diet || !diet || it.diet === diet;

// ═══ UTILIDADES ═══
const clamp = (v, lo = 0, hi = 100) => (v < lo ? lo : v > hi ? hi : v);
/** Quanto a saúde baixa pesa (0–1; ver RULES.UNWELL). */
const unwellOf = (s) => clamp((RULES.UNWELL.FROM - s.health) / (RULES.UNWELL.FROM - RULES.UNWELL.FULL), 0, 1);
/** Teto da energia e piso do estresse pela saúde. */
function applyUnwell(s) {
  const u = unwellOf(s);
  if (!u) return;
  const U = RULES.UNWELL;
  s.energy = Math.min(s.energy, 100 - U.ENERGY_CAP * u);
  s.stress = Math.max(s.stress, Math.min(U.STRESS_MAX, U.STRESS_FLOOR * u));
}
const r2 = (v) => Math.round(v * 100) / 100;
const r4 = (v) => Math.round(v * 10000) / 10000;

/** PRNG determinístico (mulberry32) — personalidade sai da semente. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Partes do relógio do jogo: dia (AAAA-MM-DD) e hora local (fracionária). */
function localParts(ms) {
  const d = new Date(ms + CLOCK.OFFSET_MIN * 60000);
  const day = d.toISOString().slice(0, 10);
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600 + d.getUTCMilliseconds() / 3.6e6;
  return { day, hour };
}

/** Epoch da hora local `h` (0–24) do dia de `ms`. */
function atLocalHour(ms, h) {
  const off = CLOCK.OFFSET_MIN * 60000;
  const local = ms + off;
  const midnight = local - (((local % (24 * HOUR)) + 24 * HOUR) % (24 * HOUR));
  return midnight + h * HOUR - off;
}

// ═══ REFEIÇÕES (instâncias) ═══
/**
 * As refeições de ontem, hoje e amanhã em volta de `ms`, em ordem. Cada uma:
 * id (dia local do horário nominal + hora), `at` (horário), `open` (aceita a
 * partir de), `tolEnd` (fim da tolerância, inclusive), `penEnd` (fim da
 * penalidade). A das 22 h atravessa a meia-noite com o id do dia em que abriu.
 */
function mealInstances(ms) {
  const out = [];
  for (const dd of [-1, 0, 1]) {
    const base = ms + dd * DAY;
    const day = localParts(base).day;
    MEALS.HOURS.forEach((h, i) => {
      const at = atLocalHour(base, h);
      out.push({
        id: `${day}@${h}`,
        i,
        h,
        day,
        at,
        open: at - MEALS.BEFORE_H * HOUR,
        tolEnd: at + MEALS.AFTER_H * HOUR,
        penEnd: at + (MEALS.AFTER_H + MEALS.PENALTY_H) * HOUR,
      });
    });
  }
  return out;
}

const mealCredit = (s, id) => (s.meals.log[id] ? s.meals.log[id].c : 0);
const mealDone = (s, id) => mealCredit(s, id) >= MEALS.DONE_AT - 1e-9;

/**
 * A refeição que um consumo em `ms` atende: a MAIS ANTIGA ainda pendente que
 * aceita comida agora (tolerância ou atraso). Às 12 h, a das 10 h vem antes
 * da das 14 h; encerrada a penalidade, a refeição não captura mais nada.
 */
function pendingMeal(s, ms) {
  for (const m of mealInstances(ms)) if (ms >= m.open && ms < m.penEnd && !mealDone(s, m.id)) return m;
  return null;
}

/** Refeição em atraso (penalidade correndo) em `ms` e a fração que ainda pesa (0–1). */
function latePenalty(s, ms) {
  for (const m of mealInstances(ms)) {
    if (ms >= m.tolEnd && ms < m.penEnd) {
      const f = 1 - Math.min(1, mealCredit(s, m.id) / MEALS.DONE_AT);
      return f > 1e-9 ? { meal: m, f } : null;
    }
  }
  return null;
}

/** Índice (0–3) da refeição cuja tolerância está aberta em `ms` (−1 = nenhuma; no limite vale a anterior). */
function mealWindowAt(ms) {
  const m = mealInstances(ms).find((x) => ms >= x.open && ms <= x.tolEnd);
  return m ? m.i : -1;
}

/** Próximo instante > ms em que alguma refeição abre, termina a tolerância ou a penalidade. */
function nextMealBoundary(ms) {
  let b = Infinity;
  for (const m of mealInstances(ms)) for (const x of [m.open, m.tolEnd, m.penEnd]) if (x > ms && x < b) b = x;
  return b;
}

/**
 * Estado antigo (mig 295: `meals = { day, eaten[4] }`) → registro por id. As
 * comidas de hoje marcadas viram refeição quitada; nada mais é inventado.
 * Também preenche exposição e desgaste de quem nasceu antes de 2026-10-24.
 */
function normalize(s) {
  if (!s.meals || !s.meals.log) {
    const old = s.meals || {};
    const log = {};
    if (old.day && Array.isArray(old.eaten)) old.eaten.forEach((e, i) => e && (log[`${old.day}@${MEALS.HOURS[i]}`] = { c: 1 }));
    s.meals = { log };
  }
  if (!s.exposure) s.exposure = { hunger: 0, sleep: 0, stress: 0, health: 0 };
  // mm3d-59: destreza (mig 320) e o orçamento do dia.
  if (!(s.dexterity >= 0)) s.dexterity = birthDexterity(s.seed);
  if (s.peaks && !(s.peaks.dexterity >= 0)) s.peaks.dexterity = s.dexterity;
  // B7 (mig 334): acurácia começa em 0 para todos.
  if (!(s.accuracy >= 0)) s.accuracy = 0;
  if (s.peaks && !(s.peaks.accuracy >= 0)) s.peaks.accuracy = s.accuracy;
  // 2026-12-03: vigor (HP dos minijogos) começa em 0 para todos.
  if (!(s.vigor >= 0)) s.vigor = 0;
  if (s.peaks && !(s.peaks.vigor >= 0)) s.peaks.vigor = s.vigor;
  if (!s.budget || typeof s.budget !== "object" || !s.budget.days) s.budget = { days: {} };
  if (!(s.wearDays >= 0)) s.wearDays = 0;
  if (s.spent === undefined) s.spent = null;
  // mm3d-58: hóspede de antes começa a contar pelos dias já vividos.
  if (!s.growth) s.growth = { stage: "young", days: s.wearDays };
  // 2026-11-02: a idade conta do nascimento (from) e o caminho do jovem é medido
  // do ponto de partida (base). Quem é de antes da regra: nascimento = born_at
  // (ou os dias já vividos) e partida = o que o hóspede tem ao nascer.
  const g = s.growth;
  if (!(g.from > 0)) g.from = s.bornAt > 0 ? s.bornAt : s.simAt - (g.days || s.wearDays || 0) * 24 * HOUR;
  if (g.stage !== "adult" && !g.base && "days" in g) g.base = Object.fromEntries(GROWN.map((k) => [k, Math.min(GROWTH.LEGACY_BASE, s.peaks ? s.peaks[k] : s[k])]));
  lonInit(s);
  return s;
}

const effectOn = (s, id, t) => s.effects.some((e) => e.id === id && e.until > t);

const fatPct = (s) => (100 * s.fatKg) / (s.fatKg + s.leanKg);
const weightKg = (s) => s.fatKg + s.leanKg;

function emptyDay(day) {
  return {
    day,
    hours: { idle: 0, lying: 0, sleeping: 0, studying: 0, training: 0, working: 0, hospital: 0, praying: 0, jail: 0 },
    mealsEaten: 0,
    mealsMissed: 0,
    healthy: 0,
    junk: 0,
    moodSum: 0,
    moodH: 0,
    minHealth: 100,
    maxStress: 0,
    coins: 0,
  };
}

// ═══ NASCIMENTO ═══
/** Um hóspede novo. `seed` inteiro (o serviço sorteia). */
function birth(seed, t) {
  const r = rng(seed);
  const p = {
    discipline: r2(r()),
    anxiety: r2(r()),
    optimism: r2(r()),
    appetite: r2(r()),
    resilience: r2(r()),
    metabolism: r2(r()),
  };
  const heightM = r2(1.68 + r() * 0.18);
  // Nasce muito magro (BODY): ~47–58 kg de massa magra e 8–10% de gordura.
  const leanKg = r2(22 * heightM * heightM * (0.74 + r() * 0.04));
  const fatKg = r2(leanKg * (0.085 + r() * 0.025));
  const s = {
    seed,
    personality: p,
    heightM,
    energy: 80,
    satiety: 60,
    mood: 65,
    stress: 20,
    health: 90,
    vitality: 100,
    fatKg,
    leanKg,
    diabetesRisk: r2(r() * 10),
    hasDiabetes: false,
    bpRisk: r2(r() * 10),
    hasHypertension: false,
    toxicity: 0,
    cardiac: 0,
    awakeH: 2,
    zeroEnergyH: 0,
    diet: 0,
    // Começa fraco na escala 0–1000 (decisão do Alex): o caminho é que é longo.
    intelligence: r2(15 + r() * 15),
    strength: r2(15 + r() * 15),
    speed: r2(20 + r() * 15),
    activity: { kind: "idle", startedAt: t, until: null, bed: null, resume: null },
    effects: [],
    peaks: null, // preenchido logo abaixo (maior valor já alcançado)
    meals: { log: {} },
    exposure: { hunger: 0, sleep: 0, stress: 0, health: 0 },
    wearDays: 0, // dias equivalentes de vida já gastos (LIFE)
    // GROWTH: a idade conta daqui; a partida (base) é marcada no 1º passo, já com a herança
    growth: { stage: "young", from: t },
    dayAcc: emptyDay(localParts(t).day),
    status: "alive",
    deathCause: null,
    diedAt: null,
    simAt: t,
  };
  s.dexterity = birthDexterity(seed);
  s.accuracy = 0;
  s.vigor = 0;
  s.peaks = { intelligence: s.intelligence, strength: s.strength, speed: s.speed, dexterity: s.dexterity, accuracy: s.accuracy, vigor: s.vigor };
  s.budget = { days: {} };
  return s;
}

// ═══ MORTE: FUNERAL E HERANÇA (mm3d-34) ═══
// Regra do Alex: morrer de velhice é o fim natural — o novo hóspede herda 20%
// do maior valor que o antigo alcançou em cada atributo e a Freelandoo paga o
// funeral. Qualquer outra causa (doença, infarto, hospital) não deixa herança
// e o jogador paga o funeral (o que tiver, até o preço: a carteira não fica
// negativa e o jogo nunca trava por falta de moedas).
const AFTERLIFE = Object.freeze({ FUNERAL_COINS: 300, INHERIT: 0.2, NATURAL: "velhice" });

/** O que a morte deixa (null = vivo). `inherit` = valores que o novo hóspede recebe. */
function afterlife(s) {
  if (s.status !== "dead") return null;
  const natural = s.deathCause === AFTERLIFE.NATURAL;
  const peak = (k) => Math.max(s[k] || 0, (s.peaks && s.peaks[k]) || 0);
  return {
    natural,
    funeral: { coins: AFTERLIFE.FUNERAL_COINS, paidBy: natural ? "freelandoo" : "player" },
    inherit: natural ? Object.fromEntries(ATTRS.map((k) => [k, r2(AFTERLIFE.INHERIT * peak(k))])) : null,
  };
}

// ═══ A NÍVEA LEVA O CORPO (03/12/2026, regra do Alex) ═══ — quem morreu vai para o freezer do
// Laboratório com KEEP dos atributos (e dos picos), marcado como final: só serve para a mistura.
const NIVEA = Object.freeze({ KEEP: 0.5 });
function niveaTakes(s, t) {
  const lost = {};
  for (const k of ATTRS) {
    const v0 = Number(s[k]) || 0;
    s[k] = r2(v0 * NIVEA.KEEP);
    if (s.peaks) s.peaks[k] = r2((Number(s.peaks[k]) || 0) * NIVEA.KEEP);
    lost[k] = r2(v0 - s[k]);
  }
  s.status = "capsule";
  s.spent = null;
  // o banco liga died_at a status = 'dead' (chk_mm_character_dead): a morte fica na ficha do corpo
  s.growth = { ...s.growth, final: { at: t, diedAt: s.diedAt || t, cause: s.deathCause || null } };
  s.diedAt = null;
  freeze(s, t);
  return lost;
}
const isFinal = (s) => !!(s && s.growth && s.growth.final);

/** Novo hóspede com a herança: nunca abaixo do que ele já nasceria; vira o piso dele. */
function applyInheritance(n, inherit) {
  if (!inherit) return n;
  for (const k of ATTRS) {
    if (inherit[k] == null) continue;
    const v = Math.max(n[k], inherit[k] || 0);
    n[k] = v;
    n.peaks[k] = Math.max(n.peaks[k], v);
  }
  return n;
}

/** Vira adulto (GROWTH): +20% em cada atributo treinável e saúde 100. */
function growUp(s, t, events) {
  const before = Object.fromEntries(TRAINED.map((k) => [k, r2(s[k])]));
  for (const k of TRAINED) {
    s[k] = s[k] * (1 + GROWTH.BONUS);
    if (s[k] > s.peaks[k]) s.peaks[k] = s[k];
  }
  s.health = 100;
  // `head` (dias trazidos ao chegar, arrivalGrowth) fica: os dias treinados continuam certos
  // a idade pela experiência (ageOff, ageV, wins) continua com ele
  const { base: _base, days: _days, ...keep } = s.growth;
  s.growth = { ...keep, stage: "adult", at: t };
  events.push({ at: t, kind: "adult", data: { before, after: Object.fromEntries(TRAINED.map((k) => [k, r2(s[k])])) } });
}

/** Vitórias de referência do personagem (o serviço põe `_expWins`; fora dele, a última gravada). */
const winsOf = (s) => Math.max(0, Number(typeof s._expWins === "number" ? s._expWins : s.growth && s.growth.wins) || 0);

/** A idade pela experiência (AGE), em dias equivalentes: dias de vida + vitórias ÷ 20 (+ o ajuste de quem é de antes). */
function ageOf(s) {
  const g = s.growth || {};
  return Math.max(0, (Number(s.wearDays) || 0) + winsOf(s) / AGE.DAY_WINS + (Number(g.ageOff) || 0));
}

/**
 * Primeira vez com o XP na mão (AGE): grava as vitórias e, para quem é de antes da regra, o ajuste
 * que o deixa na etapa em que estava (jovem até 29, adulto até 45 dias equivalentes).
 */
function ageInit(s) {
  if (typeof s._expWins !== "number" || !s.growth) return;
  const g = s.growth;
  g.wins = r2(s._expWins);
  if (g.ageV === 1) return;
  g.ageV = 1;
  g.ageOff = 0;
  const raw = ageOf(s);
  const cap = g.stage === "adult" ? AGE.LEGACY_ADULT : AGE.LEGACY_YOUNG;
  if (raw > cap) g.ageOff = r2(cap - raw);
}

/**
 * Ficou velho (AGE): o momento da morte sai da semente — DEATH_P de chance em cada dia como
 * velho, num instante sorteado dentro do dia. Selo de qualidade = metade da idade veio das lutas.
 */
function becomeOld(s, t, events) {
  const r = rng((Number(s.seed) || 1) ^ 0x51ed01d);
  let k = 0;
  while (r() >= AGE.DEATH_P && k < 3650) k++;
  const deathAt = Math.round(t + (k + r()) * DAY);
  const quality = winsOf(s) / AGE.DAY_WINS >= AGE.OLD / 2;
  s.growth.old = { at: t, deathAt, quality };
  events.push({ at: t, kind: "old", data: { quality } });
}

/** SPENT: a energia zerou acordado agora (simulação ou custo de uma luta) — marca uma vez. */
function markSpent(s, t, events = null) {
  if (s.spent || s._admin || s.status !== "alive" || !(s.energy <= 0.01)) return false;
  s.spent = { at: t, grace: 0, coffee: false };
  if (events) events.push({ at: t, kind: "spent", data: {} });
  return true;
}

/** SPENT: o que ainda pode — luta (com o café, GRACE_FIGHTS) e minijogo (nunca). */
const canFight = (s) => !s.spent || s.spent.grace > 0;
const canPlay = (s) => !s.spent;
/** SPENT: gasta uma das lutas do café (quem chama já conferiu canFight). */
function useGrace(s) {
  if (s.spent && s.spent.grace > 0) s.spent = { ...s.spent, grace: s.spent.grace - 1 };
}

/**
 * 07/12 (Alex: "poder escolher o personagem já adulto ou jovem, para testar todos os corpos"): o ADMIN põe o
 * personagem jovem ou adulto na hora — quem chama confere o papel. Altura cheia da etapa (jovem com os 30 dias
 * de crescer, adulto com os 30 dias de esticar) e a idade pela experiência no meio da etapa (jovem 15, adulto
 * AGE.ADULT) para a regra não virar sozinha. Sem o bônus de virar adulto (trocar e destrocar não infla
 * atributo) e sem o velho.
 */
function setStageForTest(s, stage, t) {
  const g = s.growth || {};
  const { old: _old, base: _base, days: _days, at: _at, ...keep } = g;
  const raw = ageOf({ ...s, growth: { ...keep, ageOff: 0 } });
  const target = stage === "adult" ? AGE.ADULT : AGE.ADULT / 2;
  const fromFull = t - 30 * DAY;
  const from = Math.min(Number(keep.from) || t, fromFull);
  const next = { ...keep, from, ageV: 1, wins: r2(winsOf(s)), ageOff: r2(target - raw) };
  s.growth = stage === "adult" ? { ...next, stage: "adult", at: fromFull } : { ...next, stage: "young" };
  return ageStage(s);
}

/** Etapa da vida: young | adult | old. */
const ageStage = (s) => (s.growth && s.growth.old ? "old" : s.growth && s.growth.stage === "adult" ? "adult" : "young");

// ═══ LONGEVIDADE (10/12/2026, STATUS PREMIUM, regra do Alex) ═══ — cada dia do jogo é um dia real e
// a vida esperada varia por espécie, vigor de nascença e cuidados. Sem sistema paralelo: sai de AGE.
//  • Expectativa original E0 (em dias de "idade pela experiência") = base da espécie × vigor de
//    nascença (pela semente, ±15% em 4 faixas). Fixa: quem é de antes ganha a sua pela semente igual.
//  • Perda de potencial = o que o wearDays andou além dos dias vividos de verdade (live) —
//    permanente; sarar não devolve. Quem é de antes começa com perda 0 (live = wearDays).
//  • Tudo gravado em `growth.lon` = { base, live, lost, fruits, hist } (a coluna growth já é JSON: sem migration).
//  • Frutos ancestrais (um por Domínio, uma vez por personagem): +pct aditivo sobre E0; somam 80%.
//  • Expectativa atual E = E0 × (1 + Σfrutos) − perda. Fica velho quando a idade natural (ageOf sem a
//    perda — a perda já baixou o E, não conta duas vezes) chega a E − 1/DEATH_P; quem já é velho
//    continua (AGE.OLD vira piso histórico). A morte segue sorteada como antes; LIFE.DAYS é a trava.
//  • Desenvolvimento: um índice só (saúde e saciedade, 0,55–1,0) multiplicado no foco do treino/estudo.
const LONGEVITY = Object.freeze({
  BASE: Object.freeze({ clan: 55, monster: 65, special: 70, god: 80 }),
  // CLASSE (10/12/2026): as faixas do vigor de nascença saíram daqui — vêm da classe do personagem
  // (characters/rules.ts CHAR_RANK_VIGOR; E −15…−8% … Mítica +14…+15%).
  // 80% repartidos pelo need do Domínio (80 × need ÷ 119, arredondado a 0,5)
  FRUITS: Object.freeze({ floresta: 3.5, canion: 6, gelo: 8.5, fabrica: 11.5, vulcao: 14, orbital: 17, vermelha: 19.5 }),
  FRUIT_DROP: 0.02, // chance no setor 10 depois do garantido
  DEV_MIN: 0.55,
  HIST: 180, // dias guardados no histórico do gráfico
});
const FRUIT_IDS = Object.freeze(Object.keys(LONGEVITY.FRUITS));

const lonOf = (s) => (s.growth && s.growth.lon) || {};

/**
 * Vigor de nascença pela CLASSE do personagem e pela semente (determinístico): { rank, vigor } com vigor em
 * fração (−0,15…+0,15). A classe vem do serviço (`s._rank`, de genetics.rank), fica gravada em
 * `growth.lon.rank`; sem nenhuma das duas, a própria semente sem piso (legacyRank sem espécie).
 */
function birthVigor(seed, rank) {
  const CH = require("./meuMundoCharacters");
  const r = CH.isCharRank(rank) ? rank : CH.rollCharRank(Number(seed) || 1);
  return { rank: r, vigor: CH.rankVigor(Number(seed) || 1, r) };
}
const rankOfState = (s) => s._rank || lonOf(s).rank || null;
/** A base da espécie: o serviço põe `s._kind` (clan|monster|special|god) e ela fica gravada em `growth.lon.base`. */
const lonBase = (s) => (s._kind && LONGEVITY.BASE[s._kind]) || lonOf(s).base || LONGEVITY.BASE.clan;
const fruitsOf = (s) => lonOf(s).fruits || {};
const fruitsPct = (s) => FRUIT_IDS.reduce((a, id) => a + (fruitsOf(s)[id] ? LONGEVITY.FRUITS[id] : 0), 0);
const lossDays = (s) => {
  const live = lonOf(s).live;
  return live >= 0 ? Math.max(0, (Number(s.wearDays) || 0) - live) : 0;
};
/** Idade natural (a que anda com os dias e as lutas): ageOf sem a perda de potencial. */
const naturalAge = (s) => Math.max(0, ageOf(s) - lossDays(s));

/** Expectativa original (E0) e atual (E), em dias de idade. */
function expectancy(s) {
  const { vigor } = birthVigor(s.seed, rankOfState(s));
  const e0 = lonBase(s) * (1 + vigor);
  const e = e0 * (1 + fruitsPct(s) / 100) - lossDays(s);
  return { e0, e };
}

/**
 * Idade em que fica velho (perto da morte): E − 1/DEATH_P. Quem é de antes da regra tem a carência
 * `grace` (a idade natural que tinha ao chegar a regra + 1/DEATH_P): não vira velho de uma vez.
 */
const oldAt = (s) => Math.max(expectancy(s).e - 1 / AGE.DEATH_P, Number(lonOf(s).grace) || 0);

/** Desenvolvimento (0,55–1): saúde e saciedade; entra no foco do treino e do estudo. */
const devOf = (s) =>
  r2(LONGEVITY.DEV_MIN + (1 - LONGEVITY.DEV_MIN) * clamp(0.6 * (s.health / 100) + 0.4 * Math.min(1, s.satiety / 60), 0, 1));

/** Grava a base da espécie (quando o serviço disse qual é) e o histórico do gráfico. */
function lonInit(s) {
  const g = s.growth;
  if (!g) return;
  if (!g.lon || typeof g.lon !== "object") g.lon = {};
  const l = g.lon;
  // quem é de antes começa sem perda (o que já gastou não conta) e ganha a carência (grace, no simulate)
  if (!(l.live >= 0)) {
    l.live = Number(s.wearDays) || 0;
    l.grace = l.live > 0 ? null : 0;
  }
  if (!l.fruits || typeof l.fruits !== "object") l.fruits = {};
  if (!Array.isArray(l.hist)) l.hist = [];
  if (s._kind && LONGEVITY.BASE[s._kind]) l.base = LONGEVITY.BASE[s._kind];
  if (s._rank) l.rank = s._rank;
  if (!(l.lost >= 0)) l.lost = Math.floor(lossDays(s));
}

/** O bloco `longevity` do snapshot (a tela só desenha). */
function longevity(s) {
  const { rank, vigor } = birthVigor(s.seed, rankOfState(s));
  const { e0, e } = expectancy(s);
  const age = naturalAge(s);
  const old = !!(s.growth && s.growth.old);
  const left = e - age;
  // a incerteza é a da morte sorteada (DEATH_P/dia depois de velho): nunca o dia
  const remaining = s.status === "dead" ? [0, 0] : old ? [0, Math.max(2, Math.round(left + 3))] : [Math.max(1, Math.round(left - 4)), Math.max(2, Math.round(left + 4))];
  return {
    base: lonBase(s),
    vigor: r4(vigor),
    // CLASSE (10/12/2026): a classe do personagem dá a faixa do vigor (substitui o vigorTier)
    rank,
    fruitsPct: fruitsPct(s),
    lossDays: r2(lossDays(s)),
    original: r2(e0),
    expected: r2(e),
    modifier: r4(e / e0 - 1),
    age: r2(age),
    oldAt: r2(oldAt(s)),
    remaining,
    dev: devOf(s),
    fruits: Object.fromEntries(FRUIT_IDS.map((id) => [id, fruitsOf(s)[id] || null])),
    fruitPct: LONGEVITY.FRUITS,
    history: lonOf(s).hist || [],
  };
}

/**
 * Saque do fruto (S4): a PRIMEIRA vitória no setor 10 do Domínio por personagem garante o fruto; depois, 2%.
 * Marca em `growth.lon.got` (por personagem). `R` = sorteio do servidor. Devolve o id do Domínio ou null.
 */
function fruitDrop(s, domain, R) {
  normalize(s);
  if (!LONGEVITY.FRUITS[domain]) return null;
  const lon = s.growth.lon;
  const got = lon.got || {};
  if (!got[domain]) {
    lon.got = { ...got, [domain]: 1 };
    return domain;
  }
  if (R() < LONGEVITY.FRUIT_DROP) {
    lon.got = { ...got, [domain]: (Number(got[domain]) || 1) + 1 };
    return domain;
  }
  return null;
}

/** Ação: comer o fruto ancestral do Domínio `id` (uma vez por personagem). Quem chama tira o item do inventário. */
function eatFruit(s, id, t) {
  normalize(s);
  if (!LONGEVITY.FRUITS[id]) return fail("fruit");
  if (s.status !== "alive") return fail("dead");
  if (fruitsOf(s)[id]) return fail("fruit_eaten");
  const before = expectancy(s).e;
  s.growth.lon.fruits = { ...fruitsOf(s), [id]: t };
  const after = expectancy(s).e;
  return { ok: true, event: { at: t, kind: "fruit_eaten", data: { fruit: id, pct: LONGEVITY.FRUITS[id], before: r2(before), after: r2(after) } } };
}

/**
 * Quanto falta para virar adulto (AGE, 03/12/2026): a idade pela experiência sobre AGE.ADULT.
 * `gained` (força e inteligência desde a partida) fica só como informação da ficha.
 */
function growthProgress(s, t) {
  const g = s.growth;
  const ageDays = Math.max(0, (t - (g.from || t)) / (24 * HOUR));
  const base = g.base || {};
  const gained = Object.fromEntries(GROWN.map((k) => [k, Math.max(0, (s.peaks[k] || 0) - (base[k] ?? s.peaks[k] ?? 0))]));
  const age = ageOf(s);
  const pct = Math.min(1, age / AGE.ADULT);
  return { ageDays, gained, pct, age, ready: g.stage !== "adult" && age >= AGE.ADULT };
}

// ═══ ATRIBUTOS ═══
const attrFloor = (s, k) => ATTR.FLOOR[k] * s.peaks[k];

/** Horas do passo que ainda rendem hoje (as primeiras USEFUL_H do dia). */
function usefulHours(s, kind, dt) {
  const cap = ATTR.USEFUL_H[kind];
  if (!cap) return dt;
  const done = s.dayAcc.hours[kind] || 0;
  const full = Math.max(0, Math.min(dt, cap - done));
  return full + (dt - full) * ATTR.OVER_FACTOR;
}

/** Quanto do orçamento de `k` ainda resta no dia (Brasília) de `t`. */
function budgetLeft(s, k, t) {
  if (!s.budget || !s.budget.days) s.budget = { days: {} };
  const day = localParts(t).day;
  const used = (s.budget.days[day] && s.budget.days[day][k]) || 0;
  return Math.max(0, ATTR.BUDGET[k] - used);
}

/** Gasta `base` do orçamento de `k` no dia de `t` (só o que couber); devolve o gasto. */
function spendBudget(s, k, base, t) {
  const day = localParts(t).day;
  const take = Math.min(base, budgetLeft(s, k, t));
  if (take <= 0) return 0;
  const d = (s.budget.days[day] = s.budget.days[day] || {});
  d[k] = r4((d[k] || 0) + take);
  // guarda só hoje e ontem (uma partida que atravessou a meia-noite reparte entre os dois)
  const keep = Object.keys(s.budget.days).sort().slice(-2);
  for (const key of Object.keys(s.budget.days)) if (!keep.includes(key)) delete s.budget.days[key];
  return take;
}

/**
 * Soma `base` pontos-base (mm3d-59): primeiro passa pelo ORÇAMENTO do dia,
 * depois pela curva (uma vez); a memória (REGAIN×) vale só até o pico
 * anterior — o que passa do pico cresce no ritmo normal. Devolve o ganho real.
 */
/** Marca que o atributo foi praticado agora (zera a contagem para começar a cair). */
function practiced(s, k, t) {
  if (t == null) return;
  if (!s.practiced) s.practiced = {};
  s.practiced[k] = t;
}

function gain(s, k, base, t = s.simAt) {
  if (!(base > 0)) return 0;
  practiced(s, k, t);
  const b = t == null ? base : spendBudget(s, k, base, t);
  if (b <= 0) return 0;
  const v0 = s[k];
  const curve = Math.max(ATTR.CURVE_MIN, Math.pow(Math.max(0, 1 - v0 / ATTR.CURVE_AT), 2));
  let raw = b * curve;
  let v = v0;
  const peak = s.peaks[k] ?? v0;
  if (v < peak - 0.5) {
    const toPeak = peak - v;
    const fast = Math.min(toPeak, raw * ATTR.REGAIN);
    v += fast;
    raw -= fast / ATTR.REGAIN;
  }
  v += Math.max(0, raw);
  s[k] = Math.max(0, v);
  if (s[k] > (s.peaks[k] ?? 0)) s.peaks[k] = s[k];
  return s[k] - v0;
}

/**
 * mm3d-60k — DROP de atributo da luta (regra do Alex): o número que caiu É o
 * ganho. Não passa pelo orçamento do dia nem pela curva (quem limita é a
 * energia que a luta gasta). Atualiza o pico. Devolve o ganho real.
 */
function dropAttr(s, k, pts) {
  if (!(pts > 0) || !ATTRS.includes(k)) return 0;
  practiced(s, k, s.simAt);
  const v0 = s[k];
  s[k] = Math.max(0, v0 + pts);
  if (s[k] > (s.peaks[k] ?? 0)) s.peaks[k] = s[k];
  return s[k] - v0;
}

/**
 * 2026-12-03 (Alex) — a DERROTA no minijogo multiplayer TIRA pontos. Nunca abaixo
 * do piso (FLOOR × pico): o que já foi conquistado de verdade não se perde.
 * Conta como prática. Devolve o delta real (≤ 0).
 */
function loseAttr(s, k, pts) {
  if (!(pts > 0) || !ATTRS.includes(k)) return 0;
  practiced(s, k, s.simAt);
  const v0 = s[k] || 0;
  const floor = ATTR.FLOOR[k] * ((s.peaks && s.peaks[k]) || 0);
  s[k] = Math.max(Math.min(v0, floor), v0 - pts);
  return s[k] - v0;
}

/** Idade (dias) desde o nascimento do hóspede e se já é adulto. */
function lifeStage(s, t) {
  const g = growthProgress(s, t);
  return { ageDays: g.ageDays, adult: !!(s.growth && s.growth.stage === "adult") };
}

function decay(s, k, dt, t) {
  if (!s.practiced) s.practiced = {};
  // sem registro (personagem de antes desta regra): a contagem começa agora
  if (!(s.practiced[k] > 0)) s.practiced[k] = t;
  if (t - s.practiced[k] < ATTR.DECAY_AFTER_H * HOUR) return;
  const floor = attrFloor(s, k);
  if (s[k] <= floor) return;
  s[k] = Math.max(floor, s[k] - (ATTR.DECAY_DAY[k] / 24) * dt);
}

// ═══ UM PASSO ═══
/** Gravidade (0–1) de cada estado crítico agora (EXPOSURE). */
function severity(s) {
  return {
    hunger: clamp((15 - s.satiety) / 15, 0, 1),
    sleep: clamp((s.awakeH - SLEEP.WARN_H) / 24, 0, 1),
    stress: clamp((s.stress - 70) / 30, 0, 1),
    health: clamp((40 - s.health) / 30, 0, 1),
  };
}

/**
 * Consequências de longo prazo pela exposição acumulada — todas com teto e
 * todas somem quando a exposição desce (cuidar de novo recupera). Regras
 * fictícias de jogo, não descrição médica.
 *  • apetite: fome prolongada faz a saciedade descer mais devagar (nunca impede comer);
 *  • metabolismo: o corpo gasta menos kcal (não mexe na saciedade: a agenda já cobra);
 *  • ansiedade: o estresse sobe mais fácil;
 *  • disciplina: estudo/treino rendem menos (o jogador continua no controle);
 *  • resistência: menos fôlego de corrida.
 */
function longTerm(s) {
  const e = s.exposure;
  return {
    appetite: 1 - Math.min(0.25, e.hunger * 0.008),
    metabolism: 1 - Math.min(0.15, e.hunger * 0.005),
    anxiety: 1 + Math.min(0.3, (e.sleep + e.stress) * 0.01),
    discipline: 1 - Math.min(0.25, e.sleep * 0.01 + e.stress * 0.005),
    endurance: 1 - Math.min(0.4, (e.sleep + e.hunger + e.health) * 0.01),
  };
}

function admit(s, t, events, reason) {
  s.vitality = clamp(s.vitality - RULES.ADMIT_SEQUEL);
  if (s.vitality <= RULES.FATAL_VITALITY) return die(s, t, events, "complicacoes");
  s.activity = { kind: "hospital", startedAt: t, until: null, bed: null, resume: null };
  events.push({ at: t, kind: "hospital_in", data: { reason, health: r2(s.health) } });
}

function die(s, t, events, cause) {
  s.status = "dead";
  s.health = 0;
  s.deathCause = cause;
  s.diedAt = t;
  s.activity = { kind: "idle", startedAt: t, until: null, bed: null, resume: null };
  events.push({ at: t, kind: "death", data: { cause } });
}

function stepState(s, t, dt, events, out) {
  const p = s.personality;
  const kind = s.activity.kind;
  const stim = effectOn(s, "stim", t);
  const hospital = kind === "hospital";
  // Com estimulante não se dorme: fica deitado de olhos abertos.
  const eff = kind === "sleeping" && stim ? "lying" : kind;
  const rate = RATES[eff];
  const resting = eff === "sleeping" || eff === "lying" || hospital;
  // D9: diabetes e pressão alta saíram da regra; quem tinha fica curado aqui e na mig 443.
  s.hasDiabetes = false;
  s.hasHypertension = false;
  s.diabetesRisk = 0;
  s.bpRisk = 0;
  const fp = fatPct(s);
  // Refeição em atraso: fração da penalidade que ainda pesa (internado não paga).
  const late = hospital ? null : latePenalty(s, t);
  const pen = late ? late.f : 0;
  const perH = (k) => (MEALS.PENALTY[k] / MEALS.PENALTY_H) * pen;
  const sev = severity(s);
  const lt = longTerm(s);

  // Energia
  let de = rate.energy;
  if (de < 0) {
    de *= 1.1 - 0.2 * p.resilience;
    if (stim) de *= 0.5;
    else if (effectOn(s, "energy_drink", t) || effectOn(s, "coffee", t) || effectOn(s, "preworkout", t)) de *= 0.8;
    if (s.satiety <= 0 && !pen) de -= 2;
  }
  // Doente o tanque é menor (teto de applyUnwell) e o gasto encolhe junto:
  // a energia dura o mesmo dia — sem isso ele zerava à tarde e afundava.
  if (de < 0) de *= 1 - (RULES.UNWELL.ENERGY_CAP / 100) * unwellOf(s);
  de -= perH("energy");
  de = energySpend(s, de);
  s.energy = clamp(s.energy + de * dt);
  // SPENT: zerou acordado = sem energia até dormir; dormiu até CLEAR_AT = passou
  if (s.spent && eff === "sleeping" && s.energy >= SPENT.CLEAR_AT) {
    s.spent = null;
    events.push({ at: t + dt * HOUR, kind: "rested", data: {} });
  } else if (!resting) markSpent(s, t + dt * HOUR, events);

  // Saciedade (internado recebe soro: tende a 60)
  if (hospital) s.satiety += (60 - s.satiety) * Math.min(1, 0.5 * dt);
  else {
    let dsat = rate.satiety * (0.8 + 0.4 * p.appetite) * lt.appetite;
    // No atraso a agenda SUBSTITUI o decaimento natural: vale o mais forte.
    if (pen) dsat = Math.min(dsat, -perH("satiety"));
    s.satiety = clamp(s.satiety + dsat * dt);
  }

  // Horas acordado
  if (eff === "sleeping" || hospital) s.awakeH = Math.max(0, s.awakeH - 3 * dt);
  else s.awakeH += eff === "lying" ? 0.5 * dt : dt;
  // admin (testes): a energia não acaba nem no tempo fora do jogo — sem desmaio nem dano de exaustão
  if (s._admin && s.status === "alive") s.energy = 100;
  if (s.energy <= 0.01 && !resting && !stim) s.zeroEnergyH += dt;
  else s.zeroEnergyH = 0;

  // Corpo: gasto calórico contínuo (a comida soma na hora de comer)
  const burn = RULES.BASE_KCAL_H * (0.85 + 0.3 * p.metabolism) * Math.pow(weightKg(s) / 70, 0.75) * rate.kcal * lt.metabolism * dt;
  s.fatKg = clamp(s.fatKg - burn / RULES.KCAL_PER_KG, 2, 140);
  const anab = effectOn(s, "anabolic", t);
  const protein = effectOn(s, "whey", t) ? 1.4 : effectOn(s, "albumin", t) ? 1.25 : 1;
  if (kind === "training") s.leanKg += 0.004 * dt * protein * (anab ? 2 : 1) * (s.energy > 10 ? 1 : 0.3);
  if (s.satiety <= 0) s.leanKg -= 0.002 * dt;
  s.leanKg = clamp(s.leanKg, 38, 95);

  // Atributos (0–1000; ver ATTR)
  // LONGEVITY: o desenvolvimento (saúde e saciedade) entra no foco junto com energia e estresse
  const focus = (s.energy < 20 ? 0.4 : 1) * (s.stress > 70 ? 0.6 : 1);
  const grow = focus * devOf(s); // o que se desenvolve (atributos); as moedas do trabalho seguem só o foco
  const disc = (0.7 + 0.6 * p.discipline) * lt.discipline;
  const useful = usefulHours(s, kind, dt);
  const at = PLACE_RULES[s.activity.place]?.mul ?? 1;
  // B10: o aparelho/curso escolhido (sem = o de sempre) e o rendimento do nível
  const station = s.activity.station ? parseStation(s.activity.station) : null;
  const sm = stationMul(station);
  if (kind === "studying") gain(s, "intelligence", ATTR.GAIN_H.studyInt * useful * disc * grow * at * (stim ? 1.15 : 1) * sm, t);
  if (kind === "training") {
    const pre = effectOn(s, "preworkout", t) ? 1.15 : 1;
    const creat = effectOn(s, "creatine", t) ? 1.1 : 1;
    const prot = protein === 1.4 ? 1.25 : protein === 1.25 ? 1.15 : 1;
    const sid = station ? station.id : null;
    if (!sid || sid === "weights") gain(s, "strength", ATTR.GAIN_H.trainStr * useful * disc * grow * prot * pre * creat * (anab ? 2 : 1) * sm, t);
    if (!sid || sid === "treadmill") gain(s, "speed", ATTR.GAIN_H.trainSpd * useful * disc * grow * pre * sm, t);
    if (sid === "bag") {
      gain(s, "speed", ATTR.GAIN_H.trainSpd * 0.6 * useful * disc * grow * pre, t);
      gain(s, "accuracy", ATTR.GAIN_H.trainAcc * useful * disc * grow, t);
    }
  }
  if (kind === "working") {
    gain(s, "intelligence", ATTR.GAIN_H.workInt * dt * grow, t);
    const raw = RULES.WORK_COINS_H * dt * (0.6 + s.intelligence / ATTR.MAX) * focus;
    const cap = out.wallet && Number.isFinite(out.wallet.workCap) ? out.wallet.workCap : RULES.WORK_COINS_DAY;
    const coins = Math.max(0, Math.min(raw, cap - s.dayAcc.coins));
    out.coins += coins;
    out.earned += coins;
    s.dayAcc.coins += coins;
  }
  if (s.growth.stage !== "adult") {
    if (!s.growth.base) s.growth.base = Object.fromEntries(GROWN.map((k) => [k, r2(s.peaks[k])]));
    if (growthProgress(s, t).ready) growUp(s, t, events);
  }
  // Sem praticar, cai devagar — nunca abaixo do piso (fração do pico).
  if (kind === "studying" || kind === "working") practiced(s, "intelligence", t);
  else decay(s, "intelligence", dt, t);
  if (kind === "training") {
    practiced(s, "strength", t);
    practiced(s, "speed", t);
  } else {
    decay(s, "strength", dt, t);
    decay(s, "speed", dt, t);
  }
  // destreza sobe nos minijogos e nas lutas (recibos marcam a prática)
  decay(s, "dexterity", dt, t);
  // acurácia (B7): nada treina ainda; cai pela mesma regra quando o B10 a fizer subir
  decay(s, "accuracy", dt, t);
  // vigor (HP dos minijogos): mesma regra
  decay(s, "vigor", dt, t);

  // Estresse
  let ds = rate.stress;
  if (ds > 0) {
    ds *= (0.7 + 0.6 * p.anxiety) * lt.anxiety;
    if (effectOn(s, "calm", t)) ds *= 0.5;
  }
  if (s.awakeH > SLEEP.WARN_H) ds += (s.awakeH - SLEEP.WARN_H) * SLEEP.STRESS_PER_H;
  if (s.satiety <= 0 && !hospital && !pen) ds += 3;
  ds += perH("stress");
  if (s.energy <= 0.01 && stim) ds += 6;
  s.stress = clamp(s.stress + ds * dt);
  applyUnwell(s);

  // Toxicidade
  s.toxicity = Math.max(0, s.toxicity - 1.5 * dt * (hospital ? 3 : 1));

  // Coração
  let dc = -(eff === "sleeping" || hospital ? 0.8 : 0.3);
  if (stim) dc += 0.6;
  if (s.energy <= 0.01 && stim) dc += 3;
  if (s.awakeH > 30) dc += (s.awakeH - 30) * 0.05;
  if (s.stress > 85) dc += (s.stress - 85) * 0.08;
  if (anab) dc += 0.2;
  if (fp > 35) dc += 0.1;
  s.cardiac = clamp(s.cardiac + dc * dt);

  // Saúde: danos (com a causa de cada um) e recuperação
  const dmgMul = 1.2 - 0.4 * p.resilience;
  const dmg = {};
  if (!hospital) {
    // Inanição é deterioração PROLONGADA: só depois de horas críticas acumuladas.
    const starve = clamp((s.exposure.hunger - EXPOSURE.STARVE_AFTER) / EXPOSURE.STARVE_RAMP, 0, 1);
    if (starve > 0) dmg.fome = 1.2 * starve;
    if (s.energy <= 0.01 && stim) dmg.exaustao = 2.5;
    else if (s.zeroEnergyH > 0) dmg.exaustao = 1.5;
    // SPENT: sem energia e acordado, a saúde vai embora até ele dormir
    if (s.spent && !resting) dmg.exaustao = Math.max(dmg.exaustao || 0, SPENT.HEALTH_H);
    if (s.awakeH > 40) dmg.sono = (s.awakeH - 40) * 0.08;
    if (s.diet < -30) dmg.dieta = 0.05;
    if (s.stress > 90) dmg.estresse = 0.2;
  }
  if (s.toxicity > 40) dmg.overdose = (s.toxicity - 40) * 0.06 + (s.toxicity > 100 ? (s.toxicity - 100) * 0.25 + 4 : 0);
  let total = 0;
  const fatMul = fp >= BODY.FAT_AT ? RULES.FAT_HEALTH_MUL : 1;
  for (const k of Object.keys(dmg)) {
    dmg[k] *= dmgMul * fatMul;
    total += dmg[k];
  }
  const ok = s.satiety > 25 && s.energy > 25 && s.stress < 70 && s.toxicity < 30;
  const R = RULES.RECOVERY;
  let rec = hospital ? R.hospital : !ok ? 0 : (R[eff] ?? R.idle) + (s.satiety > R.FED_AT && s.diet >= 0 ? R.FED : 0);
  if (effectOn(s, "multivit", t)) rec *= effectOn(s, "creatine", t) ? R.MULTIVIT_CREATINE : R.MULTIVIT;
  // Lesão (mm3d-43): fora do hospital a saúde volta pela metade.
  if (!hospital && effectOn(s, "injury", t)) rec *= INJURY_RECOVERY;
  s.health = Math.min(s.vitality, clamp(s.health + (rec - total) * dt));
  // Penalidade aguda da refeição: exata pela fração do tempo, até o piso.
  if (pen && s.health > MEALS.HEALTH_FLOOR) s.health = Math.max(MEALS.HEALTH_FLOOR, s.health - perH("health") * dt);
  if (s.health >= 80) s.vitality = clamp(s.vitality + (0.5 / 24) * dt);

  // Humor: caminha para um alvo
  const pleasure = s.effects.filter((e) => e.id === "pleasure" && e.until > t).reduce((n, e) => n + (e.mag || 0), 0);
  let mt =
    50 +
    (p.optimism - 0.5) * 20 +
    (s.satiety - 50) * 0.2 +
    (s.energy - 50) * 0.25 -
    (s.stress - 30) * 0.4 +
    (s.health - 70) * 0.3 +
    Math.min(25, pleasure);
  if (kind === "praying") mt += 15;
  s.mood = clamp(s.mood + (clamp(mt) - s.mood) * Math.min(1, 0.25 * dt));

  // Exposição (pela gravidade do começo do passo) e desgaste da vida.
  let wear = 1;
  for (const k of EXPOSURE.KEYS) {
    s.exposure[k] = sev[k] > 0 ? s.exposure[k] + sev[k] * dt : Math.max(0, s.exposure[k] - EXPOSURE.RECOVER[k] * (hospital ? EXPOSURE.HOSPITAL_RECOVER : 1) * dt);
    wear += LIFE.WEAR[k] * sev[k];
  }
  s.wearDays += (wear * dt) / 24;
  const lon = s.growth.lon;
  lon.live += dt / 24;
  // LONGEVITY: cada dia inteiro de potencial perdido vira um evento (gráfico e linha do tempo)
  const lost = Math.floor(lossDays(s));
  if (lost > lon.lost) {
    events.push({ at: t + dt * HOUR, kind: "longevity_loss", data: { days: lost - lon.lost, total: lost, expected: r2(expectancy(s).e) } });
    lon.lost = lost;
  }
  // AGE + LONGEVITY: adulto que chegou à idade de velho (E − 1/DEATH_P) fica velho (perto da morte)
  if (s.growth.stage === "adult" && !s.growth.old && naturalAge(s) >= oldAt(s)) becomeOld(s, t + dt * HOUR, events);

  // Diário do dia
  const acc = s.dayAcc;
  // Diário gravado antes de uma atividade existir não tem a chave dela.
  acc.hours[kind] = (acc.hours[kind] || 0) + dt;
  acc.moodSum += s.mood * dt;
  acc.moodH += dt;
  acc.minHealth = Math.min(acc.minHealth, s.health);
  acc.maxStress = Math.max(acc.maxStress, s.stress);

  // Transições (na ordem: infarto, morte, internação, alta, desmaio)
  const end = t + dt * HOUR;
  if (s.cardiac >= 100) {
    s.health = clamp(s.health - RULES.INFARCT_DAMAGE * dmgMul * fatMul);
    s.vitality = clamp(s.vitality - RULES.INFARCT_SEQUEL);
    s.cardiac = 40;
    events.push({ at: end, kind: "heart_attack", data: {} });
    if (s.health <= 0) return die(s, end, events, "infarto");
    if (!hospital) return admit(s, end, events, "infarto");
  }
  // admin (testes, 2026-10-30): saúde e estresse sempre no melhor valor — sem
  // internação nem morte por doença, também no tempo fora do jogo.
  if (s._admin && s.status === "alive") {
    s.vitality = 100;
    s.health = 100;
    s.stress = 0;
  }
  if (s.wearDays >= LIFE.DAYS) return die(s, end, events, "velhice");
  // AGE: o velho morre no instante sorteado ao ficar velho
  if (s.growth.old && end >= s.growth.old.deathAt) return die(s, Math.max(t, s.growth.old.deathAt), events, "velhice");
  if (s.health <= 0) {
    const cause = Object.entries(dmg).sort((a, b) => b[1] - a[1])[0];
    return die(s, end, events, cause ? cause[0] : "complicacoes");
  }
  if (!hospital && s.health <= RULES.HOSPITAL_AT) return admit(s, end, events, "saude");
  // Alta: saúde ≥ DISCHARGE_AT — ou perto do teto, quando a vitalidade (teto da
  // saúde) já é menor que isso (antes, quem tinha vitalidade < 60 nunca saía).
  if (hospital && s.health >= Math.min(RULES.DISCHARGE_AT, s.vitality - 5) && s.toxicity < RULES.DISCHARGE_MAX_TOX) {
    s.activity = { kind: "idle", startedAt: end, until: null, bed: null, resume: null };
    events.push({ at: end, kind: "hospital_out", data: { health: r2(s.health) } });
    return;
  }
  if (s.zeroEnergyH >= RULES.COLLAPSE_AFTER_H) {
    // Desmaio: dorme no chão e, se a ordem ainda vale, volta a ela depois.
    const prev = s.activity;
    const resume = prev.until && prev.until > end + RULES.COLLAPSE_SLEEP_H * HOUR ? { kind: prev.kind, until: prev.until, place: prev.place || null } : null;
    s.health = clamp(s.health - 3);
    s.mood = clamp(s.mood - 10);
    s.zeroEnergyH = 0;
    s.activity = { kind: "sleeping", startedAt: end, until: end + RULES.COLLAPSE_SLEEP_H * HOUR, bed: null, resume };
    events.push({ at: end, kind: "collapse", data: { during: prev.kind } });
  }
}

/** Fecha o dia corrente do diário (registro diário com a condição). */
function closeDay(s) {
  const acc = s.dayAcc;
  // LONGEVITY: a expectativa no fim do dia (gráfico sem tabela nova)
  const rec = { ...acc, hours: { ...acc.hours }, condition: dayCondition(acc), exp: r2(expectancy(s).e) };
  return rec;
}

/**
 * Condição do dia (0–100 + rótulo) a partir do diário: saúde mínima, humor
 * médio, estresse máximo, sono e refeições.
 */
function dayCondition(acc) {
  const mood = acc.moodH > 0 ? acc.moodSum / acc.moodH : 50;
  const sleep = Math.min(acc.hours.sleeping, 8) / 8;
  const meals = acc.mealsEaten / (acc.mealsEaten + acc.mealsMissed || 1);
  const food = acc.healthy + acc.junk > 0 ? acc.healthy / (acc.healthy + acc.junk) : 0.5;
  const score = Math.round(
    0.3 * acc.minHealth + 0.2 * mood + 0.15 * (100 - acc.maxStress) + 0.15 * sleep * 100 + 0.1 * meals * 100 + 0.1 * food * 100
  );
  const label = score >= 80 ? "otima" : score >= 60 ? "boa" : score >= 40 ? "regular" : score >= 20 ? "ruim" : "critica";
  return { score, label };
}

/** Limites dentro de (t, to]: o passo quebra exatamente neles. */
function nextBoundary(s, t, to) {
  // Grade GLOBAL de 15 min: simular em pedaços (a cada leitura) dá os mesmos
  // passos que simular de uma vez.
  const grid = Math.floor(t / STEP_MS) * STEP_MS + STEP_MS;
  let b = Math.min(to, grid, nextMealBoundary(t), atLocalHour(t + 24 * HOUR, 0));
  if (s.activity.until && s.activity.until > t) b = Math.min(b, s.activity.until);
  for (const e of s.effects) if (e.until > t) b = Math.min(b, e.until);
  return b;
}

/** O que acontece exatamente no instante `t` (fim de passo). */
function atBoundary(s, t, events, out) {
  s.effects = s.effects.filter((e) => e.until > t);
  if (s.status !== "alive") return;
  const a = s.activity;
  if (a.until && a.until <= t) {
    if ((a.kind === "sleeping" || a.kind === "lying") && a.resume && a.resume.until > t) {
      s.activity = { kind: a.resume.kind, startedAt: t, until: a.resume.until, bed: null, resume: null, place: a.resume.place || null, station: a.resume.station || null };
    } else {
      s.activity = { kind: "idle", startedAt: t, until: null, bed: null, resume: null };
    }
    events.push({ at: t, kind: "activity_end", data: { kind: a.kind } });
  }
  const { day } = localParts(t);
  // Agenda: acabou a tolerância sem quitar (atrasou — a penalidade começa) ou
  // acabou a penalidade (perdida de vez). A das 22 h fecha à meia-noite,
  // ainda no diário do dia dela (a virada vem logo abaixo).
  if (s.activity.kind !== "hospital") {
    for (const m of mealInstances(t)) {
      if (mealDone(s, m.id)) continue;
      if (m.tolEnd === t) {
        s.dayAcc.mealsMissed += 1;
        events.push({ at: t, kind: "meal_missed", data: { meal: m.h, id: m.id } });
      } else if (m.penEnd === t) events.push({ at: t, kind: "meal_lost", data: { meal: m.h, id: m.id } });
    }
  }
  if (day !== s.dayAcc.day) {
    const rec = closeDay(s);
    out.days.push(rec);
    // LONGEVITY: histórico do gráfico [dia, expectativa, idade natural, perda]
    const hist = s.growth.lon.hist;
    hist.push([rec.day, rec.exp, r2(naturalAge(s)), r2(lossDays(s))]);
    if (hist.length > LONGEVITY.HIST) hist.splice(0, hist.length - LONGEVITY.HIST);
    s.dayAcc = emptyDay(day);
    // O registro das refeições guarda só os últimos dias.
    const keep = localParts(t - 2 * DAY).day;
    for (const id of Object.keys(s.meals.log)) if (id.slice(0, 10) < keep) delete s.meals.log[id];
  }
  routine(s, t, events, out);
  noteSleep(s, t);
}

/**
 * A ROTINA (ver ROUTINE): durante estudar/treinar/trabalhar, ele mesmo dorme
 * quando a energia acaba, descansa quando o estresse estoura e come na janela
 * de refeição — e volta à tarefa (`resume`), até fechar as horas pedidas.
 */
function routine(s, t, events, out) {
  if (s.status !== "alive") return;
  const a = s.activity;
  const working = ROUTINE.KINDS.includes(a.kind) && a.until;
  const pausedAwake = a.kind === "lying" && a.resume && ROUTINE.KINDS.includes(a.resume.kind);
  if (!working && !pausedAwake) return;
  // Comer: com uma refeição pendente (no horário ou atrasada) — primeiro o que
  // tem na geladeira, senão compra o que a carteira paga (também no descanso
  // da rotina — dormindo, não).
  if (pendingMeal(s, t) && s.satiety <= RULES.FULL_SATIETY) {
    const own = out.pantry ? pantryMeal(out.pantry, out.diet) : null;
    const buy = own ? null : out.wallet ? ROUTINE.MEALS.map((id) => ITEM_BY_ID.get(forDiet(id, out.diet))).find((it) => it.price <= out.wallet.coins) : null;
    const it = own || buy;
    if (it) {
      const r = consume(s, it.id, t, out.diet);
      if (r.ok && own) {
        out.pantry[it.id] -= 1;
        events.push(...r.events, { at: t, kind: "routine_meal", data: { item: it.id, price: 0, from: "fridge" } });
      } else if (r.ok) {
        out.wallet.coins -= it.price;
        out.coins -= it.price;
        events.push(...r.events, { at: t, kind: "routine_meal", data: { item: it.id, price: it.price } });
      }
    }
  }
  if (!working) return;
  const leftH = (a.until - t) / HOUR;
  if (leftH < ROUTINE.MIN_LEFT_H) return;
  const pause = (kind, h, reason) => {
    const until = t + Math.min(h, leftH) * HOUR;
    s.activity = { kind, startedAt: t, until, bed: null, resume: { kind: a.kind, until: a.until, place: a.place || null, station: a.station || null } };
    if (kind === "sleeping") s.zeroEnergyH = 0;
    events.push({ at: t, kind: "routine_pause", data: { during: a.kind, pause: kind, reason, hours: r2(Math.min(h, leftH)) } });
  };
  if (s.energy <= ROUTINE.SLEEP_AT_ENERGY && !effectOn(s, "stim", t)) return pause("sleeping", ROUTINE.SLEEP_H, "energy");
  if (s.stress >= ROUTINE.REST_AT_STRESS) return pause("lying", ROUTINE.REST_H, "stress");
  const cap = ATTR.USEFUL_H[a.kind];
  if (cap && (s.dayAcc.hours[a.kind] || 0) >= cap - 1e-9) {
    const { hour } = localParts(t);
    if (hour >= ROUTINE.BED_AT || hour < ROUTINE.WAKE_AT) {
      const wake = atLocalHour(hour >= ROUTINE.BED_AT ? t + 24 * HOUR : t, ROUTINE.WAKE_AT);
      return pause("sleeping", (wake - t) / HOUR, "night");
    }
    return pause("lying", ROUTINE.BED_AT - hour, "daily_cap");
  }
}

/** O melhor prato da geladeira para a rotina: o que mais quita, depois o mais saudável. */
function pantryMeal(pantry, diet = null) {
  let best = null;
  for (const [id, qty] of Object.entries(pantry)) {
    const it = ITEM_BY_ID.get(id);
    if (!it || !(qty > 0) || it.kind !== "food" || it.meal < 0.5 || !canEat(it, diet)) continue;
    if (!best || it.meal > best.meal || (it.meal === best.meal && (it.nutri > best.nutri || (it.nutri === best.nutri && it.id < best.id)))) best = it;
  }
  return best;
}

/**
 * Avança a vida até `to` (ms). Muta `s`. Devolve os eventos, os dias
 * fechados e o saldo de moedas do período (ganho trabalhando − gasto pela
 * rotina comendo). `wallet` ({ coins }) é a carteira do jogo: a rotina só
 * compra o que ela paga, e ela é atualizada aqui (quem simula aos pedaços
 * passa a mesma carteira — o resultado é o mesmo).
 */
function simulate(s, to, wallet = null, pantry = null, diet = null) {
  normalize(s);
  ageInit(s);
  // LONGEVITY: a carência de quem é de antes sai da idade já ajustada pelo ageInit
  if (s.growth && s.growth.lon && s.growth.lon.grace === null) s.growth.lon.grace = r2(naturalAge(s) + 1 / AGE.DEATH_P);
  const events = [];
  // `pantry` ({ itemId: qtd }) é a geladeira: a rotina come dela antes de comprar.
  // `diet` (VS5): a rotina só come e compra o que é da classe (dietOf da espécie).
  const out = { days: [], coins: 0, earned: 0, wallet, pantry, diet };
  if (to <= s.simAt) return { events, days: out.days, coins: 0, earned: 0 };
  let t = s.simAt;
  const stop = Math.min(to, t + MAX_CATCHUP_MS);
  while (t < stop && s.status === "alive") {
    const next = Math.min(nextBoundary(s, t, stop), stop);
    const before = out.coins;
    stepState(s, t, (next - t) / HOUR, events, out);
    if (wallet) wallet.coins += out.coins - before;
    t = next;
    atBoundary(s, t, events, out);
  }
  s.simAt = to;
  return { events, days: out.days, coins: out.coins, earned: out.earned };
}

// ═══ CÁPSULA (B3, 2026-11-08) ═══
// Regra do Alex: o personagem na cápsula fica CONGELADO — não envelhece, não perde
// atributo, não tem fome, sono nem efeitos. Como a vida é preguiçosa (só anda quando
// alguém simula), congelar = simular até agora e parar de simular; descongelar =
// empurrar TODO instante gravado pelo tempo que ele ficou guardado, e `simAt` volta a
// contar de agora. Assim a idade (growth.from), o fim dos efeitos, o desejo da alma e a
// contagem de prática continuam exatamente de onde pararam. A morte por velhice usa
// `wearDays` (só cresce simulando), então conta só a vida ativa.

/** Guarda na cápsula (o estado já foi simulado até `t`). Interrompe o que estiver fazendo. */
function freeze(s, t) {
  normalize(s);
  s.activity = { kind: "idle", startedAt: t, until: null, bed: null, resume: null };
  delete s.sleepFrom;
  s.simAt = t;
  return s;
}

/**
 * Tira da cápsula em `t`: desloca todo instante pelo tempo guardado (t − simAt).
 * Devolve o deslocamento em ms. Dia novo no relógio do jogo: o diário recomeça vazio
 * (o dia antigo já foi gravado ao guardar).
 */
function thaw(s, t) {
  normalize(s);
  const d = Math.max(0, t - s.simAt);
  const sh = (v) => (typeof v === "number" && v > 0 ? v + d : v);
  if (d > 0) {
    const a = s.activity;
    a.startedAt = sh(a.startedAt);
    a.until = sh(a.until);
    if (a.resume && a.resume.until) a.resume = { ...a.resume, until: sh(a.resume.until) };
    s.effects = (s.effects || []).map((e) => ({ ...e, until: sh(e.until), ...(e.at ? { at: sh(e.at) } : {}) }));
    if (s.growth) {
      s.growth.from = sh(s.growth.from);
      if (s.growth.at) s.growth.at = sh(s.growth.at);
      // AGE: o prazo do velho não corre no freezer
      if (s.growth.old) s.growth.old = { ...s.growth.old, at: sh(s.growth.old.at), deathAt: sh(s.growth.old.deathAt) };
    }
    if (s.spent) s.spent = { ...s.spent, at: sh(s.spent.at) };
    if (s.practiced) for (const k of Object.keys(s.practiced)) s.practiced[k] = sh(s.practiced[k]);
    if (s.bornAt) s.bornAt = sh(s.bornAt);
    const so = s.soul;
    if (so) {
      if (so.zeroSince) so.zeroSince = sh(so.zeroSince);
      if (so.nextWishAt) so.nextWishAt = sh(so.nextWishAt);
      if (so.wish) so.wish = { ...so.wish, at: sh(so.wish.at), until: sh(so.wish.until) };
    }
    if (s.woke && s.woke.at) s.woke = { ...s.woke, at: sh(s.woke.at) };
  }
  const { day } = localParts(t);
  if (!s.dayAcc || s.dayAcc.day !== day) s.dayAcc = emptyDay(day);
  s.simAt = t;
  return d;
}

// ═══ AÇÕES ═══ (sempre depois de simular até `t`)
const fail = (code) => ({ ok: false, code });

/** Comer / tomar um item do catálogo. Não mexe na carteira (o serviço cobra). */
function consume(s, itemId, t, diet = null) {
  normalize(s);
  const it = ITEM_BY_ID.get(itemId);
  if (!it) return fail("item");
  if (s.status !== "alive") return fail("dead");
  if (s.activity.kind === "hospital") return fail("hospital");
  if (s.activity.kind === "jail") return fail("jail");
  if (s.activity.kind === "sleeping") return fail("sleeping");
  // VS5: Vampiro não come carne e Raposa não bebe sangue.
  if (!canEat(it, diet)) return fail("diet");
  if ((it.kind === "food" || it.kind === "drink") && it.sat > 0 && s.satiety > RULES.FULL_SATIETY) return fail("full");
  const events = [];
  const before = { satiety: s.satiety, energy: s.energy, stress: s.stress, health: s.health };
  s.satiety = clamp(s.satiety + it.sat);
  s.fatKg = clamp(s.fatKg + it.kcal / RULES.KCAL_PER_KG, 2, 140);
  if (it.kind === "food" || it.kind === "drink" || it.kind === "supplement") s.diet = clamp(s.diet * 0.85 + it.nutri * 10 * 0.15, -100, 100);
  if (it.heal) s.health = Math.min(s.vitality, clamp(s.health + it.heal));
  s.energy = clamp(s.energy + it.energy);
  s.stress = clamp(s.stress + it.stress);
  applyUnwell(s);
  s.toxicity += it.tox;
  if (it.mood) s.effects.push({ id: "pleasure", until: t + 2 * HOUR, mag: it.mood });
  // SPENT: o café dá mais GRACE_FIGHTS lutas, uma vez por vez que zerou
  if (it.id === SPENT.COFFEE && s.spent && !s.spent.coffee) {
    s.spent = { ...s.spent, coffee: true, grace: SPENT.GRACE_FIGHTS };
    events.push({ at: t, kind: "spent_coffee", data: { grace: SPENT.GRACE_FIGHTS } });
  }
  if (it.effect) {
    const [id, h] = it.effect;
    const until = t + h * HOUR;
    const cur = s.effects.find((e) => e.id === id);
    if (cur) cur.until = Math.max(cur.until, until);
    else s.effects.push({ id, until });
  }
  if (it.kind === "food") {
    if (it.nutri >= 5) s.dayAcc.healthy += 1;
    else if (it.nutri <= -5) s.dayAcc.junk += 1;
  }
  // Crédito de refeição: vai para UMA refeição (a mais antiga pendente), até
  // quitar; a sobra se perde (não adianta comer pela próxima).
  let meal = null;
  if (it.meal > 0) {
    const m = pendingMeal(s, t);
    if (m) {
      const c = Math.min(MEALS.DONE_AT, mealCredit(s, m.id) + it.meal);
      s.meals.log[m.id] = { c };
      const late = t > m.tolEnd;
      const done = c >= MEALS.DONE_AT - 1e-9;
      if (done && !late) s.dayAcc.mealsEaten += 1;
      meal = { id: m.id, at: m.h, credit: r2(c), done, late };
      events.push({ at: t, kind: done ? "meal" : "meal_part", data: { meal: m.h, id: m.id, item: it.id, credit: r2(c), late } });
    }
  }
  events.push({ at: t, kind: "consume", data: { item: it.id } });
  return { ok: true, item: it, events, meal, felt: feltOf(s, it, before) };
}

/**
 * O que o item mudou de verdade (o número que sobe na tela, 2026-11-03).
 * Admin vive com energia 100 e estresse 0: nele vale o número do item, senão
 * nada apareceria. Humor é o valor do item (ele chega aos poucos, pelo efeito).
 */
function feltOf(s, it, before) {
  const felt = { satiety: s.satiety - before.satiety, mood: it.mood || 0 };
  felt.energy = s._admin ? it.energy : s.energy - before.energy;
  felt.stress = s._admin ? it.stress : s.stress - before.stress;
  felt.health = s._admin ? it.heal || 0 : s.health - before.health;
  return felt;
}

/**
 * Acordou (2026-11-03, regra do Alex: sobe o brilho e o estresse que saiu).
 * Marca o começo do sono e, ao sair dele por qualquer caminho (hora marcada,
 * levantar, rotina), guarda em `s.woke` o que o sono rendeu até a pessoa ver —
 * dormir com o jogo fechado também conta. Cochilo de menos de 15 min não conta.
 */
function noteSleep(s, t) {
  if (s.status === "alive" && s.activity.kind === "sleeping") {
    if (!s.sleepFrom) s.sleepFrom = { at: t, stress: s.stress, energy: s.energy };
    return;
  }
  const from = s.sleepFrom;
  if (!from) return;
  delete s.sleepFrom;
  const h = (t - from.at) / HOUR;
  if (s.status !== "alive" || h < 0.25) return;
  // admin não tem o que recuperar: mostra o que o sono renderia
  const stress = s._admin ? Math.max(-100, RATES.sleeping.stress * h) : s.stress - from.stress;
  const energy = s._admin ? Math.min(100, RATES.sleeping.energy * h) : s.energy - from.energy;
  s.woke = { at: t, stress: Math.min(0, stress), energy: Math.max(0, energy) };
}

/**
 * Começa uma atividade. `hours` = quanto tempo ele vai ficar nela (mesmo com
 * o jogo fechado). Deitar e dormir pedem `bed` (a sala da casa confere a
 * cama); sem cama, o serviço recusa antes de chegar aqui.
 */
function startActivity(s, kind, hours, t, bed = null, place = null, station = null) {
  if (!ACTIVITIES.includes(kind) || kind === "hospital" || kind === "jail") return fail("activity");
  if (s.status !== "alive") return fail("dead");
  if (s.activity.kind === "hospital") return fail("hospital");
  // Preso (mm3d-37f): nada até a pena acabar.
  if (s.activity.kind === "jail") return fail("jail");
  if (kind === "idle") {
    s.activity = { kind: "idle", startedAt: t, until: null, bed: null, resume: null };
    return { ok: true, events: [{ at: t, kind: "activity", data: { kind } }] };
  }
  if ((kind === "lying" || kind === "sleeping") && !bed) return fail("bed");
  // Treino e estudo só no prédio (mm3d-37b): o serviço confere que a pessoa está lá.
  if (PLACES[kind] && !PLACES[kind].includes(place)) return fail("place");
  if (kind === "sleeping" && effectOn(s, "stim", t)) return fail("stimulated");
  // B10: aparelho/curso escolhido (travado pelo atributo)
  const blocked = PLACES[kind] ? stationBlock(s, kind, place, station) : null;
  if (blocked) return fail(blocked);
  const range = ACTIVITY_HOURS[kind];
  let h = hours == null && kind === "lying" ? range[1] : Number(hours);
  if (!Number.isFinite(h) || h < range[0] || h > range[1]) return fail("hours");
  h = Math.round(h * 4) / 4;
  const stationId = PLACES[kind] && station ? String(station) : null;
  s.activity = { kind, startedAt: t, until: t + h * HOUR, bed, resume: null, place: PLACES[kind] ? place : null, station: stationId };
  if (kind === "sleeping") s.zeroEnergyH = 0;
  return { ok: true, hours: h, events: [{ at: t, kind: "activity", data: { kind, hours: h, ...(PLACES[kind] ? { place } : {}), ...(stationId ? { station: stationId } : {}) } }] };
}

/**
 * A pena de um crime visto pela sala (mm3d-37f). Devolve a multa (moedas, o
 * serviço cobra até o que houver) ou os minutos de prisão; sem efeito com o
 * hóspede morto, internado ou já preso.
 */
function crime(s, kind, t) {
  if (s.status !== "alive" || s.activity.kind === "hospital" || s.activity.kind === "jail") return { ok: false, events: [] };
  const acc = s.dayAcc;
  acc.crimes = acc.crimes || {};
  acc.crimes[kind] = (acc.crimes[kind] || 0) + 1;
  if (kind === "praca" && acc.crimes[kind] === 1) {
    return { ok: true, fine: CRIME.PLAZA_FINE, events: [{ at: t, kind: "fined", data: { reason: kind, coins: CRIME.PLAZA_FINE } }] };
  }
  const minutes = kind === "praca" ? CRIME.PLAZA_JAIL_MIN : CRIME.HIT_JAIL_MIN;
  s.activity = { kind: "jail", startedAt: t, until: t + minutes * 60 * 1000, bed: null, resume: null, place: "delegacia" };
  return { ok: true, jailed: true, minutes, events: [{ at: t, kind: "jailed", data: { reason: kind, minutes } }] };
}

// ═══ LEITURA ═══
/** Ritmo de caminhada (a sala aplica nas velocidades). */
function pace(s) {
  if (s.status !== "alive") return PACE.NORMAL;
  // SPENT: sem energia anda bem devagar (e não corre: ver stamina)
  if (s.spent && s.activity.kind !== "sleeping") return SPENT.PACE;
  if (s.energy < 10 || s.health < 25) return PACE.EXHAUSTED;
  if (s.energy < 25 || s.stress >= 85 || s.health < 40) return PACE.TIRED;
  return PACE.NORMAL;
}

/** Tipo físico do corpo atual (ver BODY) — é o avatar da sala e o retrato dos cards. */
function bodyHint(s) {
  const fp = fatPct(s);
  if (fp >= BODY.FAT_AT) return "fat";
  const ffmi = s.leanKg / (s.heightM * s.heightM);
  if (fp < BODY.STRONG_MAX_FAT && (ffmi >= BODY.STRONG_FFMI || s.strength >= BODY.STRONG_STRENGTH)) return "strong";
  if (fp < BODY.SLIM_BELOW) return "slim";
  return "normal";
}

/** Estado de uma refeição em `t`: eaten | upcoming | open | partial | late | missed. */
function mealState(s, m, t) {
  const c = mealCredit(s, m.id);
  if (c >= MEALS.DONE_AT - 1e-9) return "eaten";
  if (t < m.open) return "upcoming";
  if (t <= m.tolEnd) return c > 0 ? "partial" : "open";
  if (t < m.penEnd) return "late";
  return "missed";
}

const mealView = (s, m, t) => ({
  at: m.h,
  id: m.id,
  opensAt: new Date(m.open).toISOString(),
  closesAt: new Date(m.tolEnd).toISOString(),
  penaltyEndsAt: new Date(m.penEnd).toISOString(),
  credit: r2(mealCredit(s, m.id)),
  state: mealState(s, m, t),
});

function mealsToday(s, t) {
  const today = localParts(t).day;
  return mealInstances(t)
    .filter((m) => m.day === today)
    .map((m) => mealView(s, m, t));
}

/**
 * Admin (2026-10-28, pedido do Alex para os testes): energia sempre cheia,
 * nunca cansado/exausto e fôlego de corrida sem fim; 2026-10-30: saúde cheia
 * e estresse zero sempre (sem internação). Energia, saúde e estresse mudam no
 * estado; ritmo e fôlego são trocados na leitura (adminView).
 */
const ADMIN_STAMINA = Object.freeze({ maxS: 9999, refillS: 0.5 });
function adminTopUp(s) {
  s._admin = true;
  if (s.status === "alive") {
    s.energy = 100;
    s.vitality = 100;
    s.health = 100;
    s.stress = 0;
    if (s.activity && s.activity.kind === "hospital") s.activity = { kind: "idle", startedAt: s.simAt || Date.now(), until: null, bed: null, resume: null };
  }
  return s;
}
function adminView(snap) {
  if (snap.status !== "alive") return snap;
  return { ...snap, pace: PACE.NORMAL, stamina: ADMIN_STAMINA, ailments: (snap.ailments || []).filter((a) => a.id === "lesao"), needs: (snap.needs || []).filter((n) => !/energ|exhaust|exaust|tired|sleep|sono|unwell|stress|hospital/i.test(String(n.id || n.kind || ""))) };
}

// ═══ CINZA E MALES (VS1, 2026-11-14 — vida em steampunk fantasia) ═══
// A Cinza da guerra dorme no sangue de quem saiu da cápsula (lore v2): o descuido longo
// (fome, insônia, estresse, saúde baixa — a EXPOSIÇÃO) a acorda. Cinza = K × soma das
// exposições, até 100; as consequências são as do longTerm (nenhuma regra nova).
// Males = nomes do mundo para estados que a regra já tem; o servidor decide, a tela desenha.
const CINZA = Object.freeze({ K: 2.5, AILMENT_AT: 25, SEVERE_AT: 60 });
// ids neutros (VS3): o NOME de cada mal muda pela classe na tela (Raposa: Cinza na chama, Chama
// esfumaçada, Brasa rachada, Chama fraca, Febre de brasa, Pata ferida; Vampiro: Cinza nas veias,
// Sangue amargo, Coração de pedra, Sangue ralo, Palidez de prata, Osso trincado).
const AILMENT = Object.freeze({
  CORROSAO_AT: 30, // toxicidade: trava a recuperação (ok < 30)
  CORROSAO_SEVERE: 40, // começa o dano "overdose" (Corrosão por tônico demais)
  DESGASTE_AT: 60,
  DESGASTE_SEVERE: 85, // perto do 100 (o coração cede: −55 de saúde e Enfermaria)
  DOENTE_AT: 40,
  DOENTE_SEVERE: 25,
});
const cinzaOf = (s) => Math.min(100, CINZA.K * EXPOSURE.KEYS.reduce((n, k) => n + ((s.exposure && s.exposure[k]) || 0), 0));
/** Males de agora, do mais grave para o mais leve: [{ id, level }] (level 2 = grave). */
function ailments(s, t) {
  if (s.status !== "alive") return [];
  const out = [];
  const c = cinzaOf(s);
  if (c >= CINZA.AILMENT_AT) out.push({ id: "cinza", level: c >= CINZA.SEVERE_AT ? 2 : 1 });
  if (s.toxicity >= AILMENT.CORROSAO_AT) out.push({ id: "corrosao", level: s.toxicity > AILMENT.CORROSAO_SEVERE ? 2 : 1 });
  if (s.cardiac >= AILMENT.DESGASTE_AT) out.push({ id: "desgaste", level: s.cardiac >= AILMENT.DESGASTE_SEVERE ? 2 : 1 });
  const resting = s.activity.kind === "sleeping" || s.activity.kind === "hospital";
  if (!resting && (s.energy < 10 || s.zeroEnergyH > 0)) out.push({ id: "exausto", level: s.energy <= 0.01 ? 2 : 1 });
  if (s.health <= AILMENT.DOENTE_AT) out.push({ id: "doente", level: s.health <= AILMENT.DOENTE_SEVERE ? 2 : 1 });
  if (effectOn(s, "injury", t)) out.push({ id: "lesao", level: 1 });
  return out.sort((a, b) => b.level - a.level);
}

/** Fôlego de corrida pela condição (STAMINA): segundos de corrida e de recarga. */
function stamina(s) {
  // SPENT: sem fôlego nenhum (a sala não deixa correr; quase zero, porque a sala ignora 0)
  if (s.spent && s.activity.kind !== "sleeping") return { maxS: 0.01, refillS: 1e6, spent: true };
  let k = longTerm(s).endurance;
  if (s.energy < 30) k *= 0.5 + s.energy / 60;
  if (s.health < 50) k *= 0.4 + (0.6 * s.health) / 50;
  if (s.satiety <= 5) k *= 0.7;
  const maxS = Math.max(STAMINA.MIN_S, (STAMINA.BASE_S + s.speed * STAMINA.SPEED_S) * k);
  return { maxS: r2(maxS), refillS: r2(STAMINA.REFILL_S / Math.max(0.35, k)) };
}

/**
 * Necessidades de agora, da mais urgente para a mais leve (o cliente escolhe
 * qual falar e combina as duas primeiras). `level`: 1 emergência/hospital,
 * 2 saúde ou exaustão crítica, 3 fome intensa, 4 sono, 5 alertas leves.
 */
function needs(s, t) {
  if (s.status !== "alive") return [];
  const a = s.activity.kind;
  if (a === "hospital") return [{ id: "hospital", level: 1 }];
  const out = [];
  const asleep = a === "sleeping";
  if (s.health <= RULES.HOSPITAL_AT + 10) out.push({ id: "unwell", level: 2 });
  if (s.energy < 10 && !asleep) out.push({ id: "exhausted", level: 2 });
  const late = latePenalty(s, t);
  if (s.satiety < 12 || late) out.push({ id: "starving", level: 3, meal: late ? late.meal.h : null });
  else if (s.satiety < 30) out.push({ id: "hungry", level: 5 });
  if (s.awakeH >= SLEEP.WARN_H && !asleep) out.push({ id: "sleep", level: 4, hours: Math.floor(s.awakeH) });
  if (s.energy >= 10 && s.energy < 25 && !asleep) out.push({ id: "tired", level: 5 });
  if (s.stress >= 80) out.push({ id: "stressed", level: 5 });
  if (LIFE.DAYS - s.wearDays <= LIFE.WARN_LEFT_DAYS) out.push({ id: "aging", level: 5 });
  // SPENT: zerou — vai dormir (e perde saúde acordado); AGE: velho pede a criogenia
  if (s.spent && !asleep) out.push({ id: "spent", level: 1, grace: s.spent.grace });
  if (s.growth && s.growth.old) out.push({ id: "old", level: 2 });
  return out.sort((x, y) => x.level - y.level);
}

/** Projeção para a rede (cards): tudo arredondado, nada interno. */
function snapshot(s, t) {
  normalize(s);
  const fp = fatPct(s);
  const w = weightKg(s);
  const a = s.activity;
  return {
    status: s.status === "dead" ? "dead" : a.kind === "hospital" ? "hospital" : "alive",
    deathCause: s.deathCause,
    diedAt: s.diedAt ? new Date(s.diedAt).toISOString() : null,
    afterlife: afterlife(s),
    personality: s.personality,
    vitals: {
      energy: r2(s.energy),
      satiety: r2(s.satiety),
      mood: r2(s.mood),
      stress: r2(s.stress),
      health: r2(s.health),
      vitality: r2(s.vitality),
    },
    body: {
      heightM: s.heightM,
      weightKg: r2(w),
      fatPct: r2(fp),
      leanKg: r2(s.leanKg),
      bmi: r2(w / (s.heightM * s.heightM)),
      bodyHint: bodyHint(s),
    },
    attributes: {
      intelligence: r2(s.intelligence),
      strength: r2(s.strength),
      speed: r2(s.speed),
      dexterity: r2(s.dexterity),
      accuracy: r2(s.accuracy || 0),
      vigor: r2(s.vigor || 0),
      // 0–1000: maior valor já alcançado e o piso que não se perde mais.
      peaks: Object.fromEntries(ATTRS.map((k) => [k, r2(s.peaks[k])])),
      floors: Object.fromEntries(ATTRS.map((k) => [k, r2(attrFloor(s, k))])),
      // mm3d-59: orçamento de prática de hoje (pontos-base gastos / teto).
      budgetToday: Object.fromEntries(ATTRS.map((k) => [k, { used: r2(ATTR.BUDGET[k] - budgetLeft(s, k, t)), cap: ATTR.BUDGET[k] }])),
      // Horas que ainda rendem hoje (estudo e treino têm teto por dia).
      usefulToday: Object.fromEntries(
        Object.entries(ATTR.USEFUL_H).map(([k, cap]) => [k, { done: r2(Math.min(cap, s.dayAcc.hours[k] || 0)), cap }])
      ),
    },
    health: {
      // VS1: glicemia/pressão (resto do diabetes, sem regra) saíram. Na tela (apresentação 05):
      // toxicity = Corrosão, cardiac = Desgaste; cinza = a exposição acumulada (CINZA).
      cinza: r2(cinzaOf(s)),
      toxicity: r2(s.toxicity),
      cardiac: r2(s.cardiac),
      diet: r2(s.diet),
      awakeHours: r2(s.awakeH),
    },
    activity: {
      kind: a.kind,
      startedAt: new Date(a.startedAt).toISOString(),
      until: a.until ? new Date(a.until).toISOString() : null,
      remainingH: a.until ? r2(Math.max(0, (a.until - t) / HOUR)) : null,
      inBed: !!a.bed,
      place: a.place || null,
      station: a.station || null,
      resume: a.resume ? { kind: a.resume.kind, until: new Date(a.resume.until).toISOString(), place: a.resume.place || null, station: a.resume.station || null } : null,
    },
    effects: s.effects
      .filter((e) => e.until > t && e.id !== "pleasure")
      .map((e) => ({ id: e.id, remainingH: r2((e.until - t) / HOUR) })),
    meals: mealsToday(s, t),
    // A refeição que um prato atenderia agora (pode ser de ontem, em atraso).
    pendingMeal: (() => {
      const m = pendingMeal(s, t);
      return m ? mealView(s, m, t) : null;
    })(),
    sleep: { awakeHours: r2(s.awakeH), warnAt: SLEEP.WARN_H },
    exposure: Object.fromEntries(EXPOSURE.KEYS.map((k) => [k, r2(s.exposure[k])])),
    // SPENT e AGE (03/12/2026)
    spent: s.spent ? { at: new Date(s.spent.at).toISOString(), grace: s.spent.grace, coffee: !!s.spent.coffee, coffeeFights: SPENT.GRACE_FIGHTS } : null,
    age: {
      stage: ageStage(s),
      days: r2(ageOf(s)),
      wins: r2(winsOf(s)),
      adultAt: AGE.ADULT,
      // LONGEVITY: velho em E − 1/DEATH_P, na régua de `days` (que inclui a perda)
      oldAt: r2(oldAt(s) + lossDays(s)),
      dayWins: AGE.DAY_WINS,
      quality: !!(s.growth.old && s.growth.old.quality),
      oldSince: s.growth.old ? new Date(s.growth.old.at).toISOString() : null,
      final: !!s.growth.final,
    },
    life: {
      budgetDays: LIFE.DAYS,
      wearDays: r2(s.wearDays),
      leftDays: r2(Math.max(0, LIFE.DAYS - s.wearDays)),
      // Dias de vida gastos por dia real agora (1 = bem cuidado).
      wearRate: r2(EXPOSURE.KEYS.reduce((n, k) => n + LIFE.WEAR[k] * severity(s)[k], 1)),
    },
    // mm3d-58: jovem → adulto (o modelo da classe muda; ver GROWTH).
    growth: (() => {
      const g = growthProgress(s, t);
      return {
        stage: s.growth.stage,
        from: new Date(s.growth.from).toISOString(),
        at: s.growth.at ? new Date(s.growth.at).toISOString() : null,
        ageDays: r2(g.ageDays),
        minDays: GROWTH.MIN_DAYS,
        target: GROWTH.TARGET,
        gained: Object.fromEntries(GROWN.map((k) => [k, r2(g.gained[k])])),
        pct: s.growth.stage === "adult" ? 100 : r2(100 * g.pct),
      };
    })(),
    stamina: stamina(s),
    needs: needs(s, t),
    ailments: ailments(s, t),
    today: { ...dayCondition(s.dayAcc), day: s.dayAcc.day, hours: Object.fromEntries(Object.entries(s.dayAcc.hours).map(([k, v]) => [k, r2(v)])) },
    pace: pace(s),
    longevity: longevity(s),
  };
}

/** Catálogo e relógio para a rede (vão inteiros no payload). */
function publicCatalog() {
  return {
    items: ITEMS.map((it) => ({ ...it, effect: it.effect ? { id: it.effect[0], hours: it.effect[1] } : null })),
    activityHours: ACTIVITY_HOURS,
    // B10: aparelhos e cursos por nível (a tela escolhe; o servidor confere)
    stations: Object.fromEntries(
      Object.entries(STATIONS).map(([id, d]) => [id, { kind: d.kind, attr: d.attr, places: d.places, maxTier: d.maxTier, placeMax: d.placeMax || null, min: TIER_MIN.slice(0, d.maxTier), mul: TIER_MUL.slice(0, d.maxTier) }])
    ),
    // Onde treinar e estudar (mm3d-37b), rendimento e hora de aula.
    places: { ...PLACES, rules: PLACE_RULES },
    // Cardápios (mm3d-37c) e onde se compra para a geladeira.
    menus: MENUS,
    marketPlace: MARKET_PLACE,
    attributes: { max: ATTR.MAX, usefulH: ATTR.USEFUL_H, floor: ATTR.FLOOR },
    diets: DIETS,
    pairs: PAIR,
    godPairs: Object.fromEntries(Object.entries(GOD_PAIRS).map(([a, [b]]) => [a, b])),
    routine: { meals: ROUTINE.MEALS, sleepAtEnergy: ROUTINE.SLEEP_AT_ENERGY, restAtStress: ROUTINE.REST_AT_STRESS },
    clock: { offsetMin: CLOCK.OFFSET_MIN, meals: CLOCK.MEALS, beforeH: MEALS.BEFORE_H, afterH: MEALS.AFTER_H, penaltyH: MEALS.PENALTY_H },
    mealPenalty: MEALS.PENALTY,
  };
}

module.exports = {
  GOD_ENERGY,
  energySpend,
  noteSleep,
  ATTRS,
  birthDexterity,
  gain,
  dropAttr,
  loseAttr,
  lifeStage,
  AGE,
  LONGEVITY,
  FRUIT_IDS,
  birthVigor,
  expectancy,
  naturalAge,
  lossDays,
  oldAt,
  devOf,
  longevity,
  eatFruit,
  fruitDrop,
  SPENT,
  ageOf,
  ageStage,
  setStageForTest,
  markSpent,
  canFight,
  canPlay,
  useGrace,
  budgetLeft,
  localParts,
  HOUR,
  CLOCK,
  ACTIVITIES,
  ACTIVITY_HOURS,
  RATES,
  RULES,
  FRIDGE,
  MEALS,
  SLEEP,
  EXPOSURE,
  LIFE,
  GROWTH,
  STAMINA,
  BODY,
  ATTR,
  ROUTINE,
  PACE,
  PLACES,
  PLACE_RULES,
  STATIONS,
  TIER_MIN,
  TIER_MUL,
  parseStation,
  stationBlock,
  placeFee,
  MENUS,
  MARKET_PLACE,
  CRIME,
  crime,
  AFTERLIFE,
  afterlife,
  applyInheritance,
  NIVEA,
  niveaTakes,
  isFinal,
  freeze,
  thaw,
  ITEMS,
  ITEM_BY_ID,
  birth,
  simulate,
  consume,
  startActivity,
  snapshot,
  pace,
  adminTopUp,
  adminView,
  ADMIN_STAMINA,
  bodyHint,
  dayCondition,
  closeDay,
  publicCatalog,
  localParts,
  atLocalHour,
  mealWindowAt,
  mealInstances,
  pendingMeal,
  latePenalty,
  normalize,
  stamina,
  needs,
  VAMPIRE_PAIRS,
  GOD_PAIRS,
  PAIR,
  slotOf,
  forDiet,
  DIETS,
  dietOf,
  canEat,
  starterFor,
  CINZA,
  AILMENT,
  cinzaOf,
  ailments,
};
