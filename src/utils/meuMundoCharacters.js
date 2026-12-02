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
]                )

const SPECIES_IDS                    = Object.freeze(SPECIES.map((s) => s.id))

const speciesById = (id                           )                    => SPECIES.find((s) => s.id === id) ?? null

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
const YOUNG_SPECIES                    = Object.freeze(["aurion", "morkhan", "kragor", "zephyra", "maru", "iris", "noctis", "aeryn", "varkos", "ciborgue", "garras"])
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

/** Altura ao nascer (m) da espécie: deus 1,40; o resto 1,00. */
function birthHeight(species                           )         {
  const d = speciesById(species)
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

// ═══ CÁPSULA ═══
const CAPSULE = Object.freeze({ SLOTS: 5 })

// ═══ FUSÃO ═══
const FUSION = Object.freeze({ INHERIT: 0.2 })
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

// ═══ MISTURA NO LABORATÓRIO (pedido do Alex, 09/11 — no molde do laboratório de Monster Rancher 2) ═══
// Mistura = a FUSÃO de dois personagens adultos, ou de um adulto com uma GENÉTICA comprada
// (ex.: "genética de Aurion"). Os dois somem (ficam no histórico) e nasce um filho.
// RESULTADO FIXO, sem sorteio (decisão do Alex, 09/11 — nada de "caixa de sorteio paga"):
//  • o PRIMEIRO escolhido (sempre um personagem) passa a PERSONALIDADE dele (temperamento e
//    traços, iguais) e 20% de cada ATRIBUTO dele (o pico);
//  • a ESPÉCIE do filho é escolhida pela pessoa entre as dos dois (mixSpecies), antes de
//    confirmar — a tela já mostra o resultado exato;
//  • o segundo (outro personagem ou a genética) entra com a espécie;
//  • tudo vai para a certidão de nascimento (quantas misturas, de quem, quanto).

const MIX = Object.freeze({
  /** Preço da genética por tipo de espécie (Esmeralda): metade do embrião. */
  GENE_PRICE: Object.freeze({ clan: 5000, special: 75000, god: 450000 })                                                ,
})

/** Preço da genética da espécie (null = espécie desconhecida). */
function genePrice(species                           )                {
  const d = speciesById(species)
  return d ? MIX.GENE_PRICE[d.kind] : null
}

/** O que o filho herda do PRIMEIRO: 20% do pico de cada atributo dele (2 casas). */
function mixInherit(peaksFirst                                           )                         {
  return fusionInherit(peaksFirst, null)
}

/** Espécies que o filho pode ter (as dos dois, sem repetir) — a pessoa escolhe uma. */
function mixSpecies(speciesFirst                           , speciesSecond                           )           {
  return fusionSpecies(speciesFirst, speciesSecond)
}

/** Quantas misturas há na linha do filho: 1 + a maior dos dois (a genética conta 0). */
function mixCount(countA                           , countB                           )         {
  return 1 + Math.max(Number(countA) || 0, Number(countB) || 0)
}

// ═══ LABORATÓRIO DE CRIOGENIA (B12) ═══
// 02/12/2026 (Alex): TODO personagem que entra na cápsula — embrião comprado, Cápsula de fragmentos,
// prêmio — chega com 15 anos (jovem completo: `accelerated` no nascimento, ver arrivalGrowth). O
// acelerador sobra para quem nasce de outro jeito (filho de mistura) e para os antigos.
// Pedido do Alex (08/11): o laboratório vende o EMBRIÃO de um personagem e o ACELERADOR
// que o leva aos 15 anos. Embrião = personagem recém-nascido (birthHeight: 1,00 m; deus 1,40 m; 0 dia de vida
// ativa) entregue na cápsula, congelado; descongelado, cresce como qualquer um até a
// altura de jovem em GROW.YOUNG_DAYS. O acelerador pula essa fase na hora: deixa o
// personagem com GROW.YOUNG_DAYS dias de vida ativa (o "jovem de 15 anos", a idade com que
// os iniciais nascem). Preços em Esmeralda (a moeda do jogo, A7); admin não paga (testes).
/** Preço do embrião por tipo de espécie (Esmeralda; 1 Gold = 1.000). */
const EMBRYO_PRICE                                               = Object.freeze({ clan: 10000, special: 150000, god: 900000 })
const LAB = Object.freeze({
  EMBRYO_PRICE,
  /** Preço de uma dose do acelerador (Esmeralda). */
  ACCEL_PRICE: 5000,
  /** Idade (anos) que o acelerador dá — só texto; a regra é a vida ativa abaixo. */
  ACCEL_YEARS: 15,
})

// ═══ LOJA DE FRAGMENTOS (02/12/2026, pedido do Alex) ═══
// A Dra. Nívea vende FRAGMENTOS DE CÁPSULA dos jogáveis (especiais e deuses). Preço = o da
// Cápsula inteira dividido pelos fragmentos que ela pede (especial 100, deus 250): quem compra
// tudo paga o mesmo que o embrião custava. Teto de FRAGMENT_SHOP.DAILY por personagem por dia
// (Brasília): o jogo continua sendo o caminho principal. Admin não paga, mas tem o mesmo teto.
const FRAGMENT_SHOP = Object.freeze({
  /** Esmeralda por fragmento. */
  PRICE: Object.freeze({ special: 1500, god: 3600 })                                               ,
  /** Fragmentos por personagem por dia. */
  DAILY: 10,
  /** Quantidades que o botão compra de uma vez. */
  BATCH: Object.freeze([1, 10])                     ,
})

/** Preço de 1 fragmento de cápsula da espécie (null = não se vende: classe ou desconhecida). */
function fragmentPrice(species                           )                {
  const d = speciesById(species)
  if (!d || (d.kind !== "special" && d.kind !== "god")) return null
  return FRAGMENT_SHOP.PRICE[d.kind]
}

/** Preço do embrião da espécie (null = espécie desconhecida). */
function embryoPrice(species                           )                {
  const d = speciesById(species)
  return d ? LAB.EMBRYO_PRICE[d.kind] : null
}

/** O acelerador serve para este personagem? Só para quem ainda não chegou aos 15 anos (jovem incompleto). */
function canAccelerate(growth                               , t        )          {
  if (!growth || growth.stage === "adult") return false
  return activeDays(growth, t) < GROW.YOUNG_DAYS
}

/** Crescimento depois do acelerador: nascimento recuado até completar a fase de jovem no instante `t`. */
function accelerated(growth                               , t        )             {
  return { ...(growth || {}), stage: "young", from: t - GROW.YOUNG_DAYS * DAY_MS }
}

/** Crescimento de quem CHEGA na cápsula (embrião, Cápsula, prêmio): já com 15 anos (02/12/2026). */
function arrivalGrowth(growth                               , t        )             {
  return accelerated(growth, t)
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

module.exports = { SPECIES, SPECIES_IDS, speciesById, YOUNG_SUFFIX, YOUNG_SPECIES, adultBody, speciesSex, speciesBody, GROW, birthHeight, speciesHeight, activeDays, CAPSULE, FUSION, FUSION_ATTRS, fusionInherit, fusionSpecies, fusionSeed, fusionPersonality, fusionTemper, MIX, genePrice, mixInherit, mixSpecies, mixCount, LAB, FRAGMENT_SHOP, fragmentPrice, embryoPrice, canAccelerate, accelerated, arrivalGrowth, serialText, LEGACY_SPECIES };
