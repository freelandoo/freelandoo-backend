// Busca da biblioteca de áudio — índice em memória, pensado para a busca
// enquanto digita (a partir da 3ª letra; cada letra a mais refina).
//
// O que ela faz:
//  - sem acento e sem caixa ("ceia" acha "Ceia"; "pave" acha "Pavê");
//  - a ÚLTIMA palavra digitada vale como começo de palavra ("bol" → boleto);
//  - tolera erro de digitação (1 letra em palavras de 4+, 2 em 7+);
//  - sinônimos e assuntos vizinhos ("grana" → dinheiro, pix, salário…);
//  - pesa onde casou: título > etiqueta > tema/estilo > letra;
//  - devolve as EXATAS e, à parte, as RELACIONADAS (mesmo tema / etiquetas
//    em comum com as melhores), para a pessoa sempre ter opção.
// A biblioteca tem centenas de faixas (não milhões): varrer em memória é
// instantâneo e evita extensão nova no banco.

const STOP = new Set(
  "a o e de da do das dos em no na nos nas um uma uns umas que pra pro para por com sem se eu tu ele ela me te meu minha teu tua seu sua os as ao aos à é tá ta ja já mais muito so só".split(" ")
);

// Grupos de sinônimos e assuntos vizinhos (tudo normalizado: minúsculo, sem acento).
const GROUPS = [
  ["dinheiro", "grana", "pix", "salario", "decimo", "decimo terceiro", "sem dinheiro", "pobre", "liso", "duro", "quebrado", "falido", "carteira", "saldo", "conta no vermelho"],
  ["boleto", "conta", "contas", "fatura", "divida", "dividas", "cartao", "cartao de credito", "parcela", "parcelar", "cobranca", "vencimento", "fim do mes"],
  ["imposto", "impostos", "ipva", "iptu", "taxa", "leao", "receita"],
  ["traicao", "traiu", "trair", "traido", "traida", "chifre", "corno", "galha", "amante", "infiel", "falsidade"],
  ["ex", "traicao", "chifre", "termino", "terminar", "separacao", "fim de namoro", "recaida", "superacao", "bloqueia", "bloqueado", "vacuo"],
  ["amor", "paixao", "apaixonado", "apaixonada", "casal", "namoro", "namorados", "namorada", "namorado", "romantica", "romantico", "beijo", "declaracao", "declaracao de amor"],
  ["saudade", "triste", "tristeza", "sofrencia", "sofrer", "sofrendo", "chorar", "chorei", "coracao partido", "solidao", "fossa", "dor"],
  ["festa", "balada", "role", "baile", "resenha", "comemoracao", "comemorar", "brinde", "farra", "dancar", "paredao"],
  ["engracada", "engracado", "humor", "comedia", "meme", "zoeira", "piada", "rir", "deboche", "ironica"],
  ["natal", "ceia", "papai noel", "noel", "pave", "panetone", "chester", "peru", "amigo secreto", "pisca pisca", "arvore de natal", "dezembro", "presente", "presentes"],
  ["ano novo", "reveillon", "virada", "sete ondas", "roupa branca", "fogos", "contagem regressiva", "promessa", "promessas", "metas", "janeiro"],
  ["comida", "carne", "picanha", "churrasco", "mercado", "feira", "preco", "caro", "inflacao", "fome", "arroz", "feijao"],
  ["brasil", "pais", "governo", "politica", "crise", "economia", "gasolina"],
  ["trabalho", "firma", "emprego", "chefe", "patrao", "segunda feira", "clt", "salario", "freela", "cliente"],
  ["calor", "verao", "sol", "praia", "mar", "quarenta graus", "ventilador", "ar condicionado"],
  ["dieta", "academia", "regime", "emagrecer", "treino", "fitness"],
  ["familia", "tio", "tia", "sogra", "primo", "prima", "vovo", "parente", "parentes", "tio do pave"],
  ["preguica", "sofa", "pijama", "descanso", "em casa", "dormir"],
  // estilos
  ["sertanejo", "sertanejo universitario", "modao", "sofrencia", "viola", "sanfona"],
  ["funk", "baile funk", "mandelao", "tamborzao", "funk paulista", "pop funk"],
  ["rock", "rock nacional", "punk", "pop punk", "guitarra", "garage rock"],
  ["pagode", "samba", "roda de samba", "cavaquinho", "pandeiro"],
  ["piseiro", "forro", "pisadinha", "forro eletronico", "arrocha", "brega", "teclado"],
];

const THEME_LABEL = { natal: "natal", "ano-novo": "ano novo" };

function norm(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const baseTitle = (t) => t.replace(/ versao d+$/, "");

const words = (s) => norm(s).split(" ").filter(Boolean);

// Levenshtein com teto (para cedo quando passa do limite).
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

const fuzzyMax = (t) => (t.length >= 7 ? 2 : t.length >= 4 ? 1 : 0);

// Mapa palavra/expressão → índices dos grupos onde ela aparece.
const GROUP_OF = new Map();
GROUPS.forEach((g, gi) => g.forEach((w) => {
  if (!GROUP_OF.has(w)) GROUP_OF.set(w, new Set());
  GROUP_OF.get(w).add(gi);
}));

/** Palavras relacionadas a um termo (o termo inteiro, ou começo dele se for a última palavra). */
function expand(term, partial) {
  const out = new Set();
  for (const [w, gs] of GROUP_OF) {
    const hit = w === term || (partial && term.length >= 3 && w.startsWith(term)) || w.split(" ").includes(term);
    if (!hit) continue;
    for (const gi of gs) for (const r of GROUPS[gi]) if (r !== term) out.add(r);
  }
  return out;
}

function buildEntry(t) {
  const theme = THEME_LABEL[t.theme] || norm(t.theme);
  const tags = (t.tags || []).map(norm).filter(Boolean);
  const lyrics = norm(t.lyrics);
  const e = {
    track: t,
    title: norm(t.title),
    titleW: new Set(words(t.title)),
    tags,
    tagW: new Set(tags.flatMap((x) => x.split(" "))),
    metaW: new Set([...words(theme), ...words(t.genre), ...words(t.artist)]),
    theme,
    genre: norm(t.genre),
    lyrics,
    lyricW: new Set(lyrics.split(" ").filter(Boolean)),
  };
  e.all = new Set([...e.titleW, ...e.tagW, ...e.metaW]);
  return e;
}

// Pontua um termo numa faixa. Devolve 0 se não casou em lugar nenhum.
function scoreTerm(e, term, partial, related) {
  let s = 0;
  const pre = (set, w) => { if (set.has(w)) return 2; if (partial) for (const x of set) if (x.startsWith(w)) return 1; return 0; };

  const t = pre(e.titleW, term); if (t) s = Math.max(s, t === 2 ? 10 : 8);
  const g = pre(e.tagW, term); if (g) s = Math.max(s, g === 2 ? 7 : 6);
  const m = pre(e.metaW, term); if (m) s = Math.max(s, m === 2 ? 6 : 5);
  const l = pre(e.lyricW, term); if (l) s = Math.max(s, l === 2 ? 4 : 3);

  let syn = 0;
  // sinônimo / assunto vizinho
  if (s < 5 && related.size) {
    for (const r of related) {
      const hit = r.includes(" ") ? e.tags.some((x) => x.includes(r)) || e.title.includes(r) || e.theme === r : e.all.has(r);
      if (hit) { syn = Math.max(syn, e.titleW.has(r) ? 5 : 4); break; }
      if (!r.includes(" ") && e.lyricW.has(r)) syn = Math.max(syn, 2);
    }
  }

  // erro de digitação (só nos campos fortes)
  // palavra conhecida do dicionário: confia nos sinônimos, não chuta erro de digitação (grana≠graça, funk≠punk)
  if (s < 5 && !syn && !GROUP_OF.has(term)) {
    const max = fuzzyMax(term);
    if (max) for (const w of e.all) {
      const cut = partial && w.length > term.length ? w.slice(0, term.length) : w;
      if (editDistance(term, cut, max) <= max) { s = Math.max(s, e.titleW.has(w) ? 6 : 4.5); break; }
    }
  }

  return { s, syn };
}

/**
 * Busca. tracks = linhas ativas de tb_audio_track (com theme/genre/tags/lyrics).
 * Retorna { tracks: [...exatas], related: [...relacionadas] } (as linhas originais).
 */
function search(entries, q, { limit = 40, relatedLimit = 12 } = {}) {
  const qn = norm(q);
  let terms = qn.split(" ").filter(Boolean);
  const content = terms.filter((w) => !STOP.has(w));
  if (content.length) terms = content;
  if (!terms.length) return { tracks: [], related: [] };
  const endsWithSpace = /\s$/.test(String(q || ""));

  const plan = terms.map((term, i) => {
    const partial = i === terms.length - 1 && !endsWithSpace;
    return { term, partial, related: expand(term, partial) };
  });

  const scored = [];
  for (const e of entries) {
    let total = 0;
    let matched = 0;
    let direct = 0;
    for (const p of plan) {
      const { s, syn } = scoreTerm(e, p.term, p.partial, p.related);
      if (s > 0) { matched++; direct++; total += s; } else if (syn > 0) { matched++; total += syn; }
    }
    if (!matched) continue;
    // frase inteira junta
    if (qn.length >= 3) {
      if (e.title.startsWith(qn)) total += 20;
      else if (e.title.includes(qn)) total += 15;
      if (e.tags.some((x) => x === qn)) total += 12;
      else if (e.tags.some((x) => x.startsWith(qn))) total += 8;
      if (e.theme === qn || e.genre === qn) total += 10;
      if (e.lyrics.includes(qn)) total += 6;
    }
    scored.push({ e, total, all: matched === plan.length, direct: direct === plan.length });
  }

  // Todas as palavras precisam casar; se nenhuma faixa casa todas, cai para "a maioria".
  // Exatas = casaram todas as palavras de verdade (título, etiqueta, tema, letra ou erro de digitação).
  // Achadas só por sinônimo vão para o topo das relacionadas.
  let pool = scored.filter((x) => x.direct);
  if (!pool.length) pool = scored.filter((x) => x.all && x.total >= 6 && x.direct);
  const bySyn = scored.filter((x) => !x.direct).sort((a, b) => b.total - a.total);
  pool.sort((a, b) => b.total - a.total || a.e.title.localeCompare(b.e.title));
  const exact = pool.slice(0, limit);
  const exactIds = new Set(exact.map((x) => x.e.track.id_audio_track));

  // Relacionadas: parecidas com as 5 melhores (etiquetas em comum, mesmo tema, mesmo estilo).
  const seeds = (exact.length ? exact : bySyn).slice(0, 5).map((x) => x.e);
  const rel = bySyn.filter((x) => !exactIds.has(x.e.track.id_audio_track)).map((x) => ({ e: x.e, s: 100 + x.total }));
  const relIds = new Set(rel.map((x) => x.e.track.id_audio_track));
  if (seeds.length) {
    const seedTags = new Map();
    seeds.forEach((s) => s.tags.forEach((t) => seedTags.set(t, (seedTags.get(t) || 0) + 1)));
    const seedThemes = new Set(seeds.map((s) => s.theme).filter(Boolean));
    const seedGenres = new Set(seeds.map((s) => s.genre).filter(Boolean));
    for (const e of entries) {
      if (exactIds.has(e.track.id_audio_track) || relIds.has(e.track.id_audio_track)) continue;
      let s = 0;
      for (const t of e.tags) if (seedTags.has(t)) s += 1 + seedTags.get(t) * 0.5;
      if (seedThemes.has(e.theme)) s += 3;
      if (seedGenres.has(e.genre)) s += 1;
      // sinônimos da busca que aparecem na faixa
      for (const p of plan) for (const r of p.related) if (e.all.has(r)) { s += 1.5; break; }
      if (s >= 3) rel.push({ e, s });
    }
    rel.sort((a, b) => b.s - a.s);
  }

  const relSeen = new Set(exact.map((x) => baseTitle(x.e.title)));
  return {
    tracks: exact.map((x) => x.e.track),
    // nas relacionadas, uma versão por música (as "(versão 2)" ficam nas exatas)
    related: rel.filter((x) => { const k = baseTitle(x.e.title); if (relSeen.has(k)) return false; relSeen.add(k); return true; })
      .slice(0, relatedLimit).map((x) => x.e.track),
  };
}

// ---- cache do índice (o service carrega as linhas; o admin invalida) ----
let cache = { at: 0, entries: null };
const TTL_MS = 5 * 60 * 1000;

async function getIndex(loadRows) {
  if (cache.entries && Date.now() - cache.at < TTL_MS) return cache.entries;
  const rows = await loadRows();
  cache = { at: Date.now(), entries: rows.map(buildEntry) };
  return cache.entries;
}

function invalidate() { cache = { at: 0, entries: null }; }

module.exports = { norm, search, buildEntry, getIndex, invalidate, editDistance, expand };
