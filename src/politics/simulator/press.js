// src/politics/simulator/press.js
// IMPRENSA (fatia A8): o jornal diário da cidade, só por MODELOS DE TEXTO
// (templates) determinísticos. Puro. Sem IA na v1: nada é inventado — cada
// frase sai de um fato simulado (evento registrado pelo motor) e aponta a
// origem. Toda edição traz o selo SIMULAÇÃO; nada daqui é publicado sozinho
// em rede social. Moradores citados são PERSONAGENS FICTÍCIOS (lista fixa,
// escolhidos por semente), nunca pessoas reais; o governo é "a prefeitura".

const crypto = require("crypto");

const SELO = "SIMULAÇÃO";
const DISCLAIMER = "Jornal fictício do Simulador de Governo. Fatos simulados a partir do jogo; não é notícia real.";

/** Moradores fictícios (nome + papel genérico). */
const NPCS = Object.freeze([
  ["Dona Lurdes", "aposentada"], ["Seu Tonho", "feirante"], ["Marina", "enfermeira"], ["Caio", "motorista"],
  ["Rita", "professora"], ["Juca", "comerciante"], ["Bia", "estudante"], ["Neide", "agente de saúde"],
  ["Paulo", "pedreiro"], ["Lia", "costureira"], ["Beto", "taxista"], ["Cida", "merendeira"],
]);

const PAPER = Object.freeze(["Diário da Cidade", "Folha do Município", "Gazeta Local"]);

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const h = (s) => parseInt(crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 8), 16);
const pick = (arr, key) => arr[h(key) % arr.length];
const clean = (s) => String(s ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 280);
const signed = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${Math.round(v * 10) / 10}`);

/** Frases por tipo de evento: {título, corpo, fala}. Só usam campos do fato. */
const T = {
  crise: [
    (e, c) => ({ title: `Crise: ${e.title.toLowerCase()} em ${c}`, body: `${e.cause}. A prefeitura acompanha o caso.`, quote: "A gente espera resposta rápida." }),
    (e, c) => ({ title: `${e.title} preocupa moradores de ${c}`, body: `Situação aberta desde o mês ${e.facts?.alert?.since_month ?? e.month}. ${e.cause}.`, quote: "Do jeito que está não dá para ficar." }),
  ],
  reclamacao: [
    (e, c) => ({ title: `Moradores reclamam: ${e.title.toLowerCase()}`, body: `${e.cause}.`, quote: "Já falei com os vizinhos, todo mundo sente." }),
    (e, c) => ({ title: `${e.title} em ${c}`, body: `${e.cause}. O assunto entrou na pauta da semana.`, quote: "Queria ver isso resolvido logo." }),
  ],
  elogio: [
    (e, c) => ({ title: e.title, body: `${e.cause}`, quote: "Melhorou, e a gente nota no dia a dia." }),
    (e, c) => ({ title: `Boa notícia em ${c}: ${e.title.toLowerCase()}`, body: `${e.cause}`, quote: "Tem que continuar assim." }),
  ],
  oportunidade: [
    (e, c) => ({ title: e.title, body: `${e.cause}`, quote: "Se trouxer emprego, é bem-vindo." }),
    (e, c) => ({ title: `${c}: ${e.title.toLowerCase()}`, body: `${e.cause}`, quote: "Vamos ver o resultado na prática." }),
  ],
};

const CALM = [
  (c) => ({ title: `Dia tranquilo em ${c}`, body: "Nenhum fato novo registrado pela prefeitura no período." }),
  (c) => ({ title: `${c} sem novidades`, body: "Serviços seguem como no último balanço." }),
];

const PRIORITY_RANK = { crise: 0, oportunidade: 1, elogio: 2, reclamacao: 3 };

/** Card de um evento (manchete, contexto, fala de morador fictício e link à origem). */
function card(e, ctx) {
  const key = `${ctx.seed}:${e.dedup_key}`;
  const tpl = pick(T[e.kind] || T.reclamacao, key);
  const t = tpl({ ...e, cause: clean(e.cause), title: clean(e.title) }, ctx.city);
  const [name, role] = pick(NPCS, `${key}:npc`);
  const bairro = 1 + (h(`${key}:bairro`) % Math.max(1, ctx.neighborhoods || 3));
  return {
    id: e.id != null ? String(e.id) : null, event_key: e.dedup_key, kind: e.kind, sector: e.sector || null, building: e.building || null,
    priority: e.priority ?? 3, title: clean(t.title), body: clean(t.body),
    quote: t.quote ? { npc: name, role, place: `Bairro ${bairro}`, text: clean(t.quote), ficticio: true } : null,
    source: e.source || null, month: e.month ?? e.facts?.month ?? null,
  };
}

/**
 * Edição do dia. `events` = eventos registrados neste dia (do banco);
 * `pop` = atributos agora; `popPrev` = no começo do passo. Mesma entrada →
 * mesma edição (o hash sela).
 */
function edition({ date, month, city, seed, neighborhoods, events = [], pop = null, popPrev = null }) {
  const ctx = { city: clean(city), seed, neighborhoods };
  const items = events
    .map((e) => card(e, ctx))
    .sort((a, b) => a.priority - b.priority || PRIORITY_RANK[a.kind] - PRIORITY_RANK[b.kind] || String(a.event_key).localeCompare(String(b.event_key)));
  const head = items[0] || null;
  const calm = head ? null : pick(CALM, `${seed}:${date}:calm`)(ctx.city);
  const col = (k) => (pop && pop[k] != null ? { value: pop[k], delta: popPrev && popPrev[k] != null ? Math.round((pop[k] - popPrev[k]) * 10) / 10 : null } : null);
  const columns = { popularity: col("popularity"), trust: col("trust"), governability: col("governability") };
  const pulse = columns.popularity
    ? `Popularidade em ${columns.popularity.value} (${signed(columns.popularity.delta)}); confiança em ${columns.trust?.value ?? "—"}.`
    : "Sem dado de popularidade para esta cidade.";
  const doc = {
    selo: SELO, disclaimer: DISCLAIMER, paper: pick(PAPER, `${seed}:paper`), date, month, city: ctx.city,
    headline: head ? { title: head.title, body: head.body, kind: head.kind, source: head.source, event_key: head.event_key }
      : { title: calm.title, body: calm.body, kind: "calmo", source: null, event_key: null },
    items, columns, pulse,
  };
  doc.hash = crypto.createHash("sha256").update(canonical(doc)).digest("hex");
  return doc;
}

module.exports = { edition, card, SELO, DISCLAIMER, NPCS };
