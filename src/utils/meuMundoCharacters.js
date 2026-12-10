// GERADO por scripts/build-characters-sim.js a partir de
// freelandoo frontend/.../features/meu-mundo/characters/*.ts — NÃO EDITAR AQUI.
// Mudou a regra dos personagens no front? Rode o script e commite os dois repos juntos.
/* eslint-disable */
"use strict";

// ── characters/rules.ts ───────────────────────────────────────────────────────────
// features/meu-mundo/characters/rules.ts — B3 (2026-11-08): PERSONAGENS (cada um nasce com certidão própria).
//
// Fonte ÚNICA da regra dos personagens individuais; o servidor roda a cópia GERADA
// (freelandoo-backend/src/utils/meuMundoCharacters.js, scripts/build-characters-sim.js).
// Mudou aqui → rode o script no back e commite os dois repos juntos (o unit confere).
//
// Decisões do Alex (08/11):
//  • vários personagens por jogador, UM ativo; os outros ficam na CÁPSULA, congelados
//    (5 vagas: CAPSULE.SLOTS);
//  • o visual antigo virou ESPÉCIE (SPECIES): quem tinha um ganhou um personagem dele;
//  • todos nascem com 1,00 m (deuses 1,40 m desde 25/11) e crescem em linha até a altura de jovem em 30 dias de vida
//    ativa; viram adultos pela regra GROWTH da vida e crescem até a altura final da espécie
//    em mais 30 dias;
//  • FUSÃO de dois adultos vivos: os pais somem, o filho nasce com 20% do maior pico entre
//    eles em cada atributo. Desde 09/11 (MIX, abaixo) a MISTURA tem resultado fixo: o
//    primeiro escolhido passa a personalidade e 20% dos atributos dele, a pessoa escolhe a
//    espécie entre as dos dois; o segundo pode ser uma GENÉTICA comprada no laboratório.
// Módulo PURO: sem import/export de outros arquivos (o gerador do back não entende).

/** Espécie: id (= id do corpo, salvo as classes), altura final, altura de jovem e sexo. */
                             
            
                                                                                        
                                                                                                          
                                              
                                    
               
                                                                           
                                 
                                                             
                       
 

const CLAN_YOUNG = { m: 1.7, f: 1.65 }
/** Jovem das espécies de corpo único: a mesma proporção jovem/adulto das classes (1,70 / 2,40). */
const YOUNG_RATIO = 1.7 / 2.4
const youngOf = (adult        ) => {
  const v = Math.round(Math.max(1, adult * YOUNG_RATIO) * 100) / 100
  return { m: v, f: v }
}
const god = (id        , adult        , sex           )             => ({ id, kind: "god", adult, young: youngOf(adult), sex })
const special = (id        , adult        , sex           )             => ({ id, kind: "special", adult, young: youngOf(adult), sex })

/**
 * 04/12 (Alex: "liberar todos esses personagens para o admin usar, pra eu testar"): os 35 monstros dos
 * Domínios v3 (front monster-bodies.ts). Corpo = id; um corpo só, do tamanho do porte desde o nascimento
 * (M1 1,5 · M2 2,2 · M3 2,5 · M4 3,0 · M5 4,0 m). O kit da luta segue a arma deles: espada = cortes do
 * vampiro, cajado = maga da raposa, pesada = golpes do Brutamontes. Fora da loja, dos fragmentos e da gacha.
 * 05/12 (Alex: "o leão tem que ser do tamanho do urso polar"): Mech-Leão 3,0 → 4,0 m, igual ao Leviatã.
 * 05/12 (auditoria das armas): os grandões M5 de martelo/machado, M3/M4 misturados, M1/M2 metade cajado.
 */
                                                     
const MONSTER_DEFS                                          = [
  ["mon_corujinha", 1.5, "staff"], ["mon_texugo", 2.2, "sword"], ["mon_cervo", 2.5, "sword"], ["mon_urso_casca", 3.0, "hammer"], ["mon_rei_gorila", 4.0, "hammer"],
  ["mon_suricato", 1.5, "sword"], ["mon_chacal", 2.2, "sword"], ["mon_abutre", 2.5, "staff"], ["mon_carneiro", 3.0, "hammer"], ["mon_bisao", 4.0, "hammer"],
  ["mon_pinguim", 1.5, "staff"], ["mon_foca", 2.2, "staff"], ["mon_tubarao", 2.5, "hammer"], ["mon_morsa", 3.0, "sword"], ["mon_leviata", 4.0, "hammer"],
  ["mon_pardal", 1.5, "staff"], ["mon_corvo", 2.2, "sword"], ["mon_gaviao", 2.5, "hammer"], ["mon_casuar", 3.0, "sword"], ["mon_condor", 4.0, "hammer"],
  ["mon_salamandra", 1.5, "staff"], ["mon_bode", 2.2, "sword"], ["mon_javali", 2.5, "sword"], ["mon_crocodilo", 3.0, "hammer"], ["mon_tatu", 4.0, "hammer"],
  ["mon_androide", 1.5, "staff"], ["mon_sentinela", 2.2, "staff"], ["mon_camaleao", 2.5, "sword"], ["mon_mech_leao", 4.0, "hammer"], ["mon_colosso", 4.0, "hammer"],
  ["mon_corvo_escudeiro", 1.5, "sword"], ["mon_hiena", 2.2, "sword"], ["mon_lobo_guerra", 2.5, "sword"], ["mon_rinoceronte", 3.0, "hammer"], ["mon_elefante", 4.0, "hammer"],
]
const monster = (id        , adult        )             => ({ id, kind: "monster", adult, young: { m: adult, f: adult }, sex: "m" })
/** Kit da luta de cada monstro jogável (espelho da arma em monster-bodies MONSTER_WEAPON). */
const MONSTER_KIT                                       = Object.freeze(Object.fromEntries(MONSTER_DEFS.map(([id, , k]) => [id, k])))
/** Os corpos de monstro de um kit (as listas de espada/martelo e a maga das classes leem daqui). */
const monsterBodiesOfKit = (k            )           => MONSTER_DEFS.filter((d) => d[2] === k).map((d) => d[0])

/**
 * 05/12 (Alex: "o jovem magrinho que vira musculoso já existe; quero corpos diferentes — um troncudo,
 * quadradinho, que vira um gigantão parrudo igual os golem; um bem fininho; uma feminina parrudona"):
 * as LINHAS DE CORPO das classes, 3 vampiros e 3 raposas. Cada uma é uma espécie de sexo fixo com o
 * corpo JOVEM (`<id>_jovem`, YOUNG_SPECIES) e o ADULTO (`<id>`), a mesma virada dos deuses. Classe =
 * prefixo do id (vampir* / raposa*): dieta, bairro e golpes da classe. Kit da luta: o Rochedo luta com
 * os golpes do Brutamontes (pesada); os outros com o da classe (vampiro = espada, raposa = cajado).
 * Escolhe-se na entrada (POST /clan com `line`). [id, sexo, altura jovem, altura adulta, kit]
 * 06/12 (Alex, pelas inspirações dele — MEU MUNDO 3D/arte/personagens-novos/PLANO.md): 4 desenhos, cada um
 * com menino e menina — Brasa (diabrete → demônio de chama roxa), Rochedo (rapaz demônio → gigante de
 * armadura, pesada), Manopla (raposa das mãos mecânicas: atira com as mãos, o cajado fica nas costas — por
 * ora luta como a maga) e Bruxa (raposinho de chapéu → bruxo encapuzado, cajado).
 * 07/12 (os 16 do Tripo do Alex): o Rochedo adulto virou o demônio de cabelo branco e sobretudo prata (não é
 * mais o gigante de 4 m) → 2,8 m / 2,7 m; a Bruxa adulta é a fera de juba com o cristal verde.
 */
                                                            
const LINE_DEFS                                                          = [
  ["vampiro_brasa", "m", 1.7, 2.9, "sword"],
  ["vampira_brasa", "f", 1.65, 2.85, "sword"],
  ["vampiro_rochedo", "m", 1.6, 2.8, "hammer"],
  ["vampira_rochedo", "f", 1.6, 2.7, "hammer"],
  ["raposa_manopla", "m", 1.7, 2.8, "hands"],
  ["raposa_manopla_f", "f", 1.65, 2.7, "hands"],
  ["raposa_bruxa", "m", 1.3, 2.8, "staff"],
  ["raposa_bruxa_f", "f", 1.3, 2.7, "staff"],
]
const line = (id        , sex           , young        , adult        )             => ({ id, kind: "special", adult, young: { m: young, f: young }, sex })
/** As espécies das linhas de corpo (id = corpo adulto). */
const LINE_SPECIES                    = Object.freeze(LINE_DEFS.map((d) => d[0]))
/** Kit da luta de cada linha. */
const LINE_KIT                                    = Object.freeze(Object.fromEntries(LINE_DEFS.map((d) => [d[0], d[4]])))
/** As linhas de um kit (as listas de espada/martelo/cajado das classes leem daqui). */
// "hands" (a Manopla) entra no cajado: luta como a maga até a regra das mãos chegar
const lineSpeciesOfKit = (k         )           => LINE_DEFS.filter((d) => d[4] === k || (k === "staff" && d[4] === "hands")).map((d) => d[0])
/** Classe de uma linha de corpo (null = não é linha). */
function lineClan(species                           )                              {
  const s = species || ""
  if (!LINE_SPECIES.includes(s)) return null
  return s.slice(0, 6) === "raposa" ? "raposa" : "vampiro"
}
/** As linhas que a pessoa pode escolher na entrada de uma classe. */
const linesOfClan = (clan                           )           => LINE_SPECIES.filter((s) => lineClan(s) === clan)

const SPECIES                        = Object.freeze([
  { id: "raposa", kind: "clan", adult: 2.4, young: CLAN_YOUNG, sex: null },
  { id: "vampiro", kind: "clan", adult: 2.4, young: CLAN_YOUNG, sex: null },
  god("aurion", 3.2, "m"),
  god("morkhan", 3.2, "m"),
  god("kragor", 3.2, "m"),
  god("zephyra", 3.2, "f"),
  god("maru", 3.2, "m"),
  god("iris", 3.2, "f"),
  god("noctis", 3.2, "m"),
  god("aeryn", 3.2, "f"),
  god("varkos", 3.2, "m"),
  special("ciborgue", 2.7, "m"),
  special("cavaleiro", 2.0, "m"),
  special("golem", 4.0, "m"),
  special("garras", 2.0, "f"),
  special("brutamontes", 4.0, "m"),
  special("sergio", 1.8, "m"),
  special("ekaterina", 1.8, "f"),
  ...MONSTER_DEFS.map(([id, h]) => monster(id, h)),
  ...LINE_DEFS.map(([id, sex, young, adult]) => line(id, sex, young, adult)),
]                )

const SPECIES_IDS                    = Object.freeze(SPECIES.map((s) => s.id))

const speciesById = (id                           )                    => SPECIES.find((s) => s.id === id) ?? null

/** 08/12/2026 (vozes): o sexo de um CORPO (o avatar de agora) — classe pelo nome do corpo, espécie de sexo fixo
 *  pela ficha; o resto = m. Só apresentação (a voz do personagem). */
function bodySex(body                           )            {
  const b = adultBody(body)
  if (/^(raposa_f|raposa_adulta|vampira|vampira_adulta)$/.test(b)) return "f"
  return speciesById(b)?.sex === "f" ? "f" : "m"
}

/** 09/12/2026 (Alex: "jovem e adulto têm a mesma voz"; "de Morkhan a voz é normal"; "distorcer um pouco,
 *  deixar mais grave, mais agudo alguns personagens para dar uma mudada"): o TOM da voz do personagem por
 *  corpo, como fator sobre a voz gerada (1 = como saiu; 0,5 = uma oitava abaixo; >1 = mais agudo). A tabela
 *  é do ADULTO; o jovem do mesmo corpo fica um degrau acima (÷ VOICE_STEP, no máx. VOICE_MAX).
 *  Demônios, deuses e grandes: graves, nunca abaixo de 0,57 (10/12: mais fundo que isso não dava para
 *  entender; Morkhan 0,57 ≈ a amostra aprovada, 139 Hz); pequenos e leves: agudos;
 *  o resto: normal. Só apresentação (engine/audio/voice.ts toneOf). Ajuste fino = mudar os números. */
const VOICE_STEP = 0.88
const VOICE_MAX = 1.12
const VOICE_ADULT                         = {
  // demônios e deuses
  morkhan: 0.57, kragor: 0.58, golem: 0.58, vampiro_brasa: 0.62, vampiro_rochedo: 0.64, varkos: 0.66, maru: 0.68,
  aurion: 0.78, noctis: 0.82,
  zephyra: 0.86, aeryn: 0.88, iris: 0.94, vampira_brasa: 0.78, vampira_rochedo: 0.76,
  // grandes
  brutamontes: 0.65, raposa_bruxa: 0.68, raposa_bruxa_f: 0.82, ciborgue: 0.8, cavaleiro: 0.84, garras: 0.9,
  // o resto (classes e humanos): normal, o adulto um degrau abaixo do jovem
  vampiro_adulto: 0.88, vampira_adulta: 0.9, sergio: 0.88, ekaterina: 0.92,
  // leves: agudos
  raposa_adulto: 0.95, raposa_adulta: 0.98, raposa_manopla: 0.92, raposa_manopla_f: 0.96,
}
/** O adulto das classes pelo corpo jovem (os corpos de classe não têm sufixo _jovem). */
const CLAN_YOUNG_OF                         = { raposa: "raposa_adulto", raposa_f: "raposa_adulta", vampiro: "vampiro_adulto", vampira: "vampira_adulta" }
function adultVoice(a        )         {
  const v = VOICE_ADULT[a]
  if (v) return v
  const d = speciesById(a)
  // monstros dos Domínios pelo porte: 1,5 m agudo … 4 m no fundo grave
  if (d?.kind === "monster") return d.adult <= 1.5 ? 1.12 : d.adult <= 2.2 ? 1.0 : d.adult <= 2.5 ? 0.8 : d.adult <= 3.0 ? 0.68 : 0.58
  return 0.9
}
function bodyVoicePitch(body                           )         {
  const b = body || ""
  if (!b) return 1
  const clanAdult = CLAN_YOUNG_OF[b]
  const a = clanAdult ?? adultBody(b)
  const v = adultVoice(a)
  return clanAdult || a !== b ? Math.min(VOICE_MAX, v / VOICE_STEP) : v
}

/** [classe][sexo][fase] → corpo (espelho de meuMundoClans.js BODY / classes.ts). */
const CLAN_BODY                                                                      = {
  raposa: { m: { young: "raposa", adult: "raposa_adulto" }, f: { young: "raposa_f", adult: "raposa_adulta" } },
  vampiro: { m: { young: "vampiro", adult: "vampiro_adulto" }, f: { young: "vampira", adult: "vampira_adulta" } },
}

/**
 * 25/11 (Alex: "não tem skin — todos ficam adultos, assim como a raposa e o vampiro"): espécies de
 * corpo único que têm o modelo JOVEM. Até virar adulto (GROWTH da vida) a cena desenha
 * `<espécie>_jovem`; na virada troca para o adulto, a mesma transição das classes. Os deuses e os
 * dois monstros que eram Raposas (Ciborgue, Dama das Garras). Quem não está aqui tem um corpo só.
 */
const YOUNG_SUFFIX = "_jovem"
// 05/12: + as linhas de corpo das classes (LINE_SPECIES), jovem → adulto como os deuses.
const YOUNG_SPECIES                    = Object.freeze(["aurion", "morkhan", "kragor", "zephyra", "maru", "iris", "noctis", "aeryn", "varkos", "ciborgue", "garras", ...LINE_SPECIES])
/** Corpo jovem → o corpo adulto da espécie (o resto volta igual). Fichas de luta, armas e golpes valem pelo adulto. */
function adultBody(body                           )         {
  const b = body || ""
  if (b.length <= YOUNG_SUFFIX.length || b.slice(-YOUNG_SUFFIX.length) !== YOUNG_SUFFIX) return b
  const base = b.slice(0, -YOUNG_SUFFIX.length)
  return YOUNG_SPECIES.includes(base) ? base : b
}

/** Sexo que vale para a espécie (a espécie de sexo fixo manda; senão o do personagem; padrão m). */
function speciesSex(species                           , sex                           )            {
  const d = speciesById(species)
  if (d && d.sex) return d.sex
  return sex === "f" ? "f" : "m"
}

/** Corpo que a cena desenha para a espécie; null = espécie desconhecida (quem chama decide). */
function speciesBody(species                           , sex                           , stage                           )                {
  const d = speciesById(species)
  if (!d) return null
  if (d.kind === "clan") return CLAN_BODY[d.id][speciesSex(d.id, sex)][stage === "adult" ? "adult" : "young"]
  if (stage !== "adult" && YOUNG_SPECIES.includes(d.id)) return d.id + YOUNG_SUFFIX
  return d.id
}

// ═══ CRESCER ═══
// 25/11 (Alex): os DEUSES nascem com 1,40 m (GOD_BIRTH); os outros seguem com 1,00 m.
const GROW = Object.freeze({ BIRTH: 1.0, GOD_BIRTH: 1.4, YOUNG_DAYS: 30, ADULT_DAYS: 30 })
const DAY_MS = 86400000
const at01 = (v        ) => (v < 0 ? 0 : v > 1 ? 1 : v)
const r2 = (v        ) => Math.round(v * 100) / 100

/** Altura ao nascer (m) da espécie: deus 1,40; monstro já do tamanho final; o resto 1,00. */
function birthHeight(species                           )         {
  const d = speciesById(species)
  if (d && d.kind === "monster") return d.adult
  return d && d.kind === "god" ? GROW.GOD_BIRTH : GROW.BIRTH
}

                             
                       
                                                                                      
                      
                                                   
                    
                                                                                                            
                      
 

/**
 * Altura de agora (m, 2 casas): altura ao nascer (birthHeight) → altura de jovem em 30 dias de vida
 * ativa (em linha); fica nela até virar adulto; adulto → altura final em mais 30 dias.
 * Espécie desconhecida: 1,80 (a dos avatares do bairro).
 */
function speciesHeight(species                           , sex                           , growth                               , t        )         {
  const d = speciesById(species)
  if (!d) return 1.8
  const young = d.young[speciesSex(d.id, sex)]
  const from = growth && growth.from ? Number(growth.from) : 0
  const at = growth && growth.at ? Number(growth.at) : 0
  if (growth && growth.stage === "adult") {
    const k = at > 0 ? at01((t - at) / (GROW.ADULT_DAYS * DAY_MS)) : 1
    return r2(young + (d.adult - young) * k)
  }
  const k = from > 0 ? at01((t - from) / (GROW.YOUNG_DAYS * DAY_MS)) : 1
  const birth = birthHeight(d.id)
  return r2(birth + (young - birth) * k)
}

/** Dias de vida ATIVA (o nascimento já vem deslocado pelo tempo congelado). */
function activeDays(growth                               , t        )         {
  const from = growth && growth.from ? Number(growth.from) : 0
  return from > 0 ? Math.max(0, Math.floor((t - from) / DAY_MS)) : 0
}

/**
 * Dias TREINADOS (03/12/2026, Alex: "só os que eu já treinei um pouco, nenhum com nenhum dia"): os
 * dias de vida ativa com a pessoa, sem a idade que ele trouxe ao chegar (`head`). Congelado não conta.
 */
function trainedDays(growth                               , t        )         {
  const head = growth && growth.head ? Number(growth.head) : 0
  return Math.max(0, activeDays(growth, t) - Math.floor(head))
}

// ═══ CÁPSULA ═══
const CAPSULE = Object.freeze({ SLOTS: 5 })

// ═══ FUSÃO ═══
const FUSION = Object.freeze({ INHERIT: 0.2, MIN_DAYS: 1 })
/** Atributos herdados na fusão (os de prática; mesmo conjunto de ATTRS da vida). */
const FUSION_ATTRS                    = Object.freeze(["strength", "intelligence", "dexterity", "speed", "accuracy"])

/** O que o filho herda: 20% do MAIOR pico entre os dois pais, por atributo (2 casas). */
function fusionInherit(peaksA                                           , peaksB                                           )                         {
  const out                         = {}
  for (const k of FUSION_ATTRS) {
    const a = Number((peaksA && peaksA[k]) || 0)
    const b = Number((peaksB && peaksB[k]) || 0)
    out[k] = r2(FUSION.INHERIT * Math.max(a, b))
  }
  return out
}

/** Espécies que o filho pode ter (as dos pais, sem repetir; sem sorteio). */
function fusionSpecies(speciesA                           , speciesB                           )           {
  const out           = []
  for (const s of [speciesA, speciesB]) if (s && speciesById(s) && !out.includes(s)) out.push(s)
  return out
}

/** Semente do filho: mistura determinística das duas (a ordem dos pais não importa). */
function fusionSeed(seedA        , seedB        )         {
  const lo = Math.min(seedA | 0, seedB | 0) >>> 0
  const hi = Math.max(seedA | 0, seedB | 0) >>> 0
  let h = (Math.imul(lo ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(hi ^ 0xc2b2ae35, 0x27d4eb2f)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0
  h = (h ^ (h >>> 13)) >>> 0
  return (h % 2147483646) + 1
}

/** Gerador pela semente (mulberry32), o mesmo jeito da vida. */
function rngOf(seed        ) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Personalidade do filho: média dos pais ± 0,1 pela semente (0–1, 2 casas). */
function fusionPersonality(pA                                           , pB                                           , seed        )                         {
  const r = rngOf(seed)
  const keys = ["discipline", "anxiety", "optimism", "appetite", "resilience", "metabolism"]
  const out                         = {}
  for (const k of keys) {
    const a = Number((pA && pA[k]) ?? 0.5)
    const b = Number((pB && pB[k]) ?? 0.5)
    out[k] = r2(at01((a + b) / 2 + (r() - 0.5) * 0.2))
  }
  return out
}

/** Temperamento do filho: o de um dos pais, escolhido pela semente (nunca um terceiro). */
function fusionTemper(temperA                           , temperB                           , seed        )                {
  const opts = [temperA, temperB].filter((x)              => !!x)
  if (!opts.length) return null
  const r = rngOf(seed ^ 0x5bd1e995)
  return opts[Math.floor(r() * opts.length) % opts.length]
}

// ═══ MISTURA PELA QUALIDADE (03/12/2026, regra do Alex) ═══ — quanto o filho leva depende de
// como cada pai viveu (a idade pela experiência, back meuMundoLife.js AGE):
//  • velho com SELO DE QUALIDADE (chegou a velho com ≥ 20 vitórias por dia) = 15%;
//  • velho sem selo (ou levado pela Nívea sem selo) = 5%;
//  • quem ainda não está perto da morte (jovem ou adulto) = 2,5%.
// A soma dos dois vale sobre o MAIOR de cada atributo entre os pais: dois com selo = 30%, um com
// selo e um velho sem = 20%, dois velhos sem selo = 10%, dois longe da morte = 5%.
                                                  
const MIX_GRADE                                     = Object.freeze({ quality: 0.15, old: 0.05, young: 0.025 })
                          
                       
                          
                        
 
/** A nota de um pai na mistura: velho (ou já morto) com selo, velho sem selo, ou longe da morte. */
function mixGrade(age                            )           {
  const near = !!age && (age.stage === "old" || !!age.final)
  if (!near) return "young"
  return age && age.quality ? "quality" : "old"
}
/** A porcentagem dos atributos que o filho leva (a soma das notas dos dois, 4 casas). */
function mixPercent(a          , b          )         {
  return Math.round(((MIX_GRADE[a] || 0) + (MIX_GRADE[b] || 0)) * 10000) / 10000
}

// ═══ MISTURA NO LABORATÓRIO (pedido do Alex, 09/11; refeita em 02/12/2026) ═══
// Mistura = a FUSÃO de dois personagens da pessoa com pelo menos 1 dia treinado (canMix; até 02/12 eram só adultos) (a genética comprada saiu do jogo em 02/12/2026).
// Os dois somem (ficam no histórico) e nasce um filho, que sai andando com 15 anos (arrivalGrowth).
// RESULTADO FIXO, sem sorteio (decisão do Alex, 09/11 — nada de "caixa de sorteio paga"):
//  • o PRIMEIRO escolhido passa a PERSONALIDADE dele (temperamento e traços, iguais); os ATRIBUTOS
//    são a porcentagem da qualidade (mixPercent, 03/12/2026) sobre o maior pico dos dois;
//  • a ESPÉCIE do filho é escolhida pela pessoa entre as dos dois (mixSpecies), antes de
//    confirmar — a tela já mostra o resultado exato;
//  • tudo vai para a certidão de nascimento (quantas misturas, de quem, quanto).

/** O que o filho herda: `pct` (mixPercent) do MAIOR pico entre os dois pais, por atributo (2 casas). */
function mixInherit(peaksA                                           , peaksB                                           , pct        )                         {
  const out                         = {}
  const p = Math.max(0, Number(pct) || 0)
  for (const k of FUSION_ATTRS) {
    const a = Number((peaksA && peaksA[k]) || 0)
    const b = Number((peaksB && peaksB[k]) || 0)
    out[k] = r2(p * Math.max(a, b))
  }
  return out
}

/** Espécies que o filho pode ter (as dos dois, sem repetir) — a pessoa escolhe uma. */
function mixSpecies(speciesFirst                           , speciesSecond                           )           {
  return fusionSpecies(speciesFirst, speciesSecond)
}

/** Pode entrar na mistura: pelo menos FUSION.MIN_DAYS dia treinado (jovem também; 03/12/2026, Alex). */
function canMix(growth                               , t        )          {
  return trainedDays(growth, t) >= FUSION.MIN_DAYS
}

/**
 * O PADRÃO: os atributos com que um personagem novo chega (a faixa da vida, meuMundoLife.birth —
 * o teste do back confere). A semente do filho sai das dos dois, então o número dele é um dos da faixa.
 */
const BIRTH_ATTRS                                                      = Object.freeze({
  strength: [15, 30],
  intelligence: [15, 30],
  dexterity: [15, 30],
  speed: [20, 35],
  accuracy: [0, 0],
})

                                 
                                         
            
            
             
                                                                                
             
                                                                 
                  
                                                                                                
                    
                                                            
                
 

/**
 * O que a mistura dá EM CIMA DO PADRÃO, atributo a atributo (03/12/2026, Alex: "mostrar a
 * probabilidade de quantos % a mistura vai dar de status em cima do padrão"). O filho fica com o maior
 * entre o que ele nasceria (uniforme na faixa BIRTH_ATTRS) e a herança (Life.applyInheritance).
 * `total` = a soma dos esperados sobre a soma das médias.
 */
function mixOutlook(inherit                                           )                                                                                                   {
  const attrs                                 = {}
  let sumAvg = 0
  let sumExp = 0
  for (const k of FUSION_ATTRS) {
    const [lo, hi] = BIRTH_ATTRS[k] || [0, 0]
    const c = Math.max(0, Number((inherit && inherit[k]) || 0))
    const avg = (lo + hi) / 2
    let expected        
    let chance        
    if (hi <= lo) {
      expected = Math.max(lo, c)
      chance = c > lo ? 1 : 0
    } else if (c <= lo) {
      expected = avg
      chance = 0
    } else if (c >= hi) {
      expected = c
      chance = 1
    } else {
      // E[max(U, c)] com U uniforme em [lo, hi]
      expected = (c * (c - lo) + (hi * hi - c * c) / 2) / (hi - lo)
      chance = (c - lo) / (hi - lo)
    }
    attrs[k] = { lo, hi, avg: r2(avg), min: r2(Math.max(lo, c)), expected: r2(expected), pct: avg > 0 ? r2(expected / avg - 1) : null, chance: r2(chance) }
    sumAvg += avg
    sumExp += expected
  }
  return { attrs, total: { avg: r2(sumAvg), expected: r2(sumExp), pct: sumAvg > 0 ? r2(sumExp / sumAvg - 1) : 0 } }
}

/** Quantas misturas há na linha do filho: 1 + a maior dos dois (a genética conta 0). */
function mixCount(countA                           , countB                           )         {
  return 1 + Math.max(Number(countA) || 0, Number(countB) || 0)
}

// ═══ CLASSE DO PERSONAGEM (10/12/2026, pedido do Alex) ═══
// A mesma escala de classe dos itens (E … Lendária) e, no topo, "Mítica" (chave interna `divine`, a mesma
// cor/ordem dos itens). A classe é do INDIVÍDUO: sorteada pela semente ao despertar (deuses no mínimo S),
// sobe na mistura e nunca desce. Ela multiplica os 5 atributos NA ENTRADA DA FICHA (rankedStats: o que se vê
// e o que luta), não no estado da vida, e dá a faixa do vigor de nascença (longevidade). Gravada uma vez em
// `genetics.rank` pelo servidor; o cliente só desenha.

                                                                                                
const CHAR_RANKS                      = Object.freeze(["E", "D", "C", "B", "A", "S", "SS", "SSR", "legendary", "divine"]              )
/** Chance do sorteio ao despertar (%; somam 100). */
const CHAR_RANK_WEIGHT                                     = Object.freeze({ E: 30, D: 22, C: 16, B: 12, A: 8, S: 5, SS: 3.5, SSR: 2, legendary: 1, divine: 0.5 })
/** Bônus sobre os 5 atributos (%). */
const CHAR_RANK_PCT                                     = Object.freeze({ E: 0, D: 2, C: 4, B: 6, A: 9, S: 12, SS: 16, SSR: 20, legendary: 25, divine: 30 })
/** Faixa do vigor de nascença (fração sobre a base da expectativa de vida). */
const CHAR_RANK_VIGOR                                                        = Object.freeze({
  E: [-0.15, -0.08], D: [-0.08, -0.04], C: [-0.04, 0], B: [0, 0.03], A: [0.03, 0.06],
  S: [0.06, 0.09], SS: [0.09, 0.11], SSR: [0.11, 0.13], legendary: [0.13, 0.14], divine: [0.14, 0.15],
})
/** Piso dos deuses ao despertar. */
const GOD_RANK_FLOOR           = "S"
/** Mistura: chance de subir um degrau (mesma classe dos dois / classes diferentes) e o extra do selo de qualidade. */
const RANK_MIX = Object.freeze({ SAME: 0.25, DIFF: 0.1, QUALITY: 0.1 })

const RANK_SALT = 0x2c1a55
const RANK_MIX_SALT = 0x7a11e5

const isCharRank = (r         )                => typeof r === "string" && (CHAR_RANKS                     ).includes(r)
/** Posição na escala (0 = E); classe desconhecida = E. */
const charRankIndex = (r                           )         => Math.max(0, (CHAR_RANKS                     ).indexOf(String(r)))
/** A maior das duas classes. */
const maxCharRank = (a                           , b                           )           => CHAR_RANKS[Math.max(charRankIndex(a), charRankIndex(b))]

/** Piso de nascença da espécie: deus S, o resto E. */
function rankFloor(species                           )           {
  return speciesById(species)?.kind === "god" ? GOD_RANK_FLOOR : "E"
}

/** Sorteio pela semente (determinístico) entre as classes ≥ `floor`, nas mesmas proporções. */
function rollCharRank(seed        , floor                            = "E")           {
  const from = charRankIndex(floor)
  const pool = CHAR_RANKS.slice(from)
  const total = pool.reduce((a, k) => a + CHAR_RANK_WEIGHT[k], 0)
  let u = rngOf((Number(seed) || 1) ^ RANK_SALT)() * total
  for (const k of pool) {
    u -= CHAR_RANK_WEIGHT[k]
    if (u < 0) return k
  }
  return pool[pool.length - 1]
}

/** Classe de nascença de quem DESPERTA (fragmentos, prêmio, convocação): sorteio acima do piso da espécie. */
const birthRank = (seed        , species                           )           => rollCharRank(seed, rankFloor(species))

/**
 * Classe de quem já existia antes da regra: a própria semente sem piso (não rebaixa ninguém) e, se for deus
 * abaixo de S, sobe para S.
 */
const legacyRank = (seed        , species                           )           => maxCharRank(rollCharRank(seed, "E"), rankFloor(species))

/**
 * Classe do filho da mistura: a maior dos pais, com chance de subir um degrau (25% mesma classe, 10% classes
 * diferentes; +10 pontos se algum pai tem o selo de qualidade). Nunca desce; o topo é Mítica.
 */
function mixRank(rankA                           , rankB                           , quality         , seed        )                                                                  {
  const base = maxCharRank(rankA, rankB)
  const same = charRankIndex(rankA) === charRankIndex(rankB)
  const chance = Math.round(((same ? RANK_MIX.SAME : RANK_MIX.DIFF) + (quality ? RANK_MIX.QUALITY : 0)) * 100) / 100
  const top = charRankIndex(base) >= CHAR_RANKS.length - 1
  const up = !top && rngOf((Number(seed) || 1) ^ RANK_MIX_SALT)() < chance
  return { rank: up ? CHAR_RANKS[charRankIndex(base) + 1] : base, base, up, chance: top ? 0 : chance }
}

/** O multiplicador da classe (1 + bônus). */
const rankMult = (rank                           )         => 1 + (CHAR_RANK_PCT[CHAR_RANKS[charRankIndex(rank)]] || 0) / 100

/**
 * Os atributos com o bônus da classe (FUSION_ATTRS × rankMult, 2 casas). Entra na ficha, no Poder e na luta,
 * nunca no estado da vida. Os outros campos passam iguais. Sem classe (null) = sem bônus.
 */
function rankedStats                                   (stats   , rank                           )    {
  if (!stats || !rank) return stats
  const m = rankMult(rank)
  if (m === 1) return stats
  const out                          = { ...stats }
  for (const k of FUSION_ATTRS) {
    const v = Number(stats[k])
    if (Number.isFinite(v)) out[k] = Math.round(v * m * 100) / 100
  }
  return out     
}

/** Vigor de nascença pela classe e pela semente (fração; o mesmo valor sempre). */
function rankVigor(seed        , rank                           )         {
  const [lo, hi] = CHAR_RANK_VIGOR[CHAR_RANKS[charRankIndex(rank)]]
  const v = rngOf((Number(seed) || 1) ^ 0x10e6e7)()
  return Math.round((lo + (hi - lo) * v) * 10000) / 10000
}

// ═══ LABORATÓRIO DE CRIOGENIA (refeito em 02/12/2026, pedido do Alex) ═══
// O laboratório tem o FREEZER (congela e descongela), a MISTURA e USAR FRAGMENTOS. Embrião, genética,
// acelerador e o item Cápsula saíram do jogo. Todo personagem que chega (fragmentos, mistura, prêmio)
// já tem 15 anos: jovem completo (arrivalGrowth).

/** Fragmentos que despertam um personagem em "Usar fragmentos" (especial 200, deus 250). */
const FRAGMENT_NEED = Object.freeze({ special: 200, god: 250 })                                               

/**
 * Espécie JOGÁVEL (02/12/2026, Alex: "quem não tem versão jovem não pode virar personagem"): a classe
 * (raposa/vampiro) ou quem tem corpo jovem (YOUNG_SPECIES). Cavaleiro, Golem e Brutamontes ficam fora.
 */
function playableSpecies(species                           )          {
  const d = speciesById(species)
  // 04/12: os monstros v3 também (só nascem pelo teste do admin; fora de fragmento e loja)
  return !!d && (d.kind === "clan" || d.kind === "monster" || YOUNG_SPECIES.includes(d.id))
}

/** Fragmentos que despertam a espécie (null = não se desperta por fragmento: classe, sem jovem ou desconhecida). */
function fragmentNeed(species                           )                {
  const d = speciesById(species)
  if (!d || (d.kind !== "special" && d.kind !== "god") || !playableSpecies(d.id)) return null
  return FRAGMENT_NEED[d.kind]
}

// ═══ LOJA DE FRAGMENTOS (02/12/2026, pedido do Alex) ═══
// A Dra. Nívea vende os FRAGMENTOS dos jogáveis (especiais e deuses), um preço fixo por fragmento.
// Teto de FRAGMENT_SHOP.DAILY por personagem por dia (Brasília): o jogo continua sendo o caminho
// principal. Admin não paga, mas tem o mesmo teto.
const FRAGMENT_SHOP = Object.freeze({
  /** Esmeralda por fragmento. */
  PRICE: Object.freeze({ special: 1500, god: 3600 })                                               ,
  /** Fragmentos por personagem por dia. */
  DAILY: 10,
  /** Quantidades que o botão compra de uma vez. */
  BATCH: Object.freeze([1, 10])                     ,
})

/** Preço de 1 fragmento da espécie (null = não se vende: classe, sem jovem ou desconhecida). */
function fragmentPrice(species                           )                {
  const d = speciesById(species)
  if (!d || (d.kind !== "special" && d.kind !== "god") || !playableSpecies(d.id)) return null
  return FRAGMENT_SHOP.PRICE[d.kind]
}

/** Crescimento de quem CHEGA (fragmentos, mistura, prêmio): já com 15 anos — fase de jovem completa no instante `t`. */
function arrivalGrowth(growth                               , t        )             {
  return { ...(growth || {}), stage: "young", from: t - GROW.YOUNG_DAYS * DAY_MS, head: GROW.YOUNG_DAYS }
}

// ═══ CERTIFICADO ═══
/** Número de série visível: MM-000123. */
const serialText = (n                                    )         => `MM-${String(Number(n) || 0).padStart(6, "0")}`

// ═══ IDS ANTIGOS → ESPÉCIES (conversão da mig 340) ═══
/**
 * O visual que a pessoa tinha antes dos personagens (tabela antiga da mig 300) → espécie e sexo do personagem que ela ganha.
 * "feminina" era a versão feminina do padrão (não é espécie) e fica de fora; os visuais de
 * teste das classes viram a espécie da classe com o sexo do corpo.
 */
const LEGACY_SPECIES                                                                = Object.freeze({
  sergio: { species: "sergio", sex: "m" },
  ekaterina: { species: "ekaterina", sex: "f" },
  aurion: { species: "aurion", sex: "m" },
  morkhan: { species: "morkhan", sex: "m" },
  kragor: { species: "kragor", sex: "m" },
  zephyra: { species: "zephyra", sex: "f" },
  maru: { species: "maru", sex: "m" },
  iris: { species: "iris", sex: "f" },
  noctis: { species: "noctis", sex: "m" },
  aeryn: { species: "aeryn", sex: "f" },
  ciborgue: { species: "ciborgue", sex: "m" },
  cavaleiro: { species: "cavaleiro", sex: "m" },
  golem: { species: "golem", sex: "m" },
  garras: { species: "garras", sex: "f" },
  brutamontes: { species: "brutamontes", sex: "m" },
  raposa: { species: "raposa", sex: "m" },
  "raposa-f": { species: "raposa", sex: "f" },
  "raposa-adulto": { species: "raposa", sex: "m" },
  "raposa-adulta": { species: "raposa", sex: "f" },
  vampiro: { species: "vampiro", sex: "m" },
  vampira: { species: "vampiro", sex: "f" },
  "vampiro-adulto": { species: "vampiro", sex: "m" },
  "vampira-adulta": { species: "vampiro", sex: "f" },
})

module.exports = { MONSTER_KIT, monsterBodiesOfKit, LINE_SPECIES, LINE_KIT, lineSpeciesOfKit, lineClan, linesOfClan, SPECIES, SPECIES_IDS, speciesById, bodySex, bodyVoicePitch, YOUNG_SUFFIX, YOUNG_SPECIES, adultBody, speciesSex, speciesBody, GROW, birthHeight, speciesHeight, activeDays, trainedDays, CAPSULE, FUSION, FUSION_ATTRS, fusionInherit, fusionSpecies, fusionSeed, fusionPersonality, fusionTemper, MIX_GRADE, mixGrade, mixPercent, mixInherit, mixSpecies, canMix, BIRTH_ATTRS, mixOutlook, mixCount, CHAR_RANKS, CHAR_RANK_WEIGHT, CHAR_RANK_PCT, CHAR_RANK_VIGOR, GOD_RANK_FLOOR, RANK_MIX, isCharRank, charRankIndex, maxCharRank, rankFloor, rollCharRank, birthRank, legacyRank, mixRank, rankMult, rankedStats, rankVigor, FRAGMENT_NEED, playableSpecies, fragmentNeed, FRAGMENT_SHOP, fragmentPrice, arrivalGrowth, serialText, LEGACY_SPECIES };
