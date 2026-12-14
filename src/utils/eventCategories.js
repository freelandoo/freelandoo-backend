// Eventos (mig 763) — FONTE ÚNICA das categorias e das regras puras do
// catálogo (período, preço, normalização, distância). Espelho no front:
// `features/eventos/eventCategories.ts` — mudar aqui = mudar lá.
//
// Categoria nova = uma entrada em CATEGORIES (chave estável, nunca renomear:
// ela fica gravada em tb_event.category).

const TZ_OFFSET_MIN = -180; // America/Sao_Paulo (sem horário de verão desde 2019)

const CATEGORIES = Object.freeze([
  { key: "music", label: "Shows e música", icon: "music", color: "#E8505B", subs: ["show", "festival_musica", "erudita", "samba_pagode", "sertanejo", "rock", "eletronica", "rap_hiphop"] },
  { key: "festival", label: "Festivais", icon: "sparkles", color: "#F2B705", subs: [] },
  { key: "cinema", label: "Cinema", icon: "film", color: "#7C5CFF", subs: ["estreia", "mostra", "cineclube"] },
  { key: "theater", label: "Teatro", icon: "drama", color: "#C2410C", subs: ["infantil", "musical", "danca"] },
  { key: "comedy", label: "Comédia e stand-up", icon: "laugh", color: "#FF8A00", subs: [] },
  { key: "geek", label: "Cultura geek e anime", icon: "sword", color: "#14B8A6", subs: ["anime", "quadrinhos", "cosplay"] },
  { key: "games", label: "Games e e-sports", icon: "gamepad", color: "#22C55E", subs: ["esports", "lan"] },
  { key: "food", label: "Gastronomia", icon: "utensils", color: "#D97706", subs: ["feira_gastronomica", "degustacao"] },
  { key: "fair", label: "Feiras e exposições", icon: "store", color: "#0EA5E9", subs: ["exposicao", "artesanato"] },
  { key: "tech", label: "Tecnologia", icon: "cpu", color: "#2563EB", subs: ["hackathon", "meetup"] },
  { key: "business", label: "Negócios e empreendedorismo", icon: "briefcase", color: "#475569", subs: [] },
  { key: "education", label: "Educação", icon: "graduation", color: "#0891B2", subs: ["oficina", "palestra", "curso", "literatura"] },
  { key: "art", label: "Arte e cultura", icon: "palette", color: "#DB2777", subs: ["artes_visuais", "patrimonio", "cultura_popular", "museu"] },
  { key: "sports", label: "Esportes", icon: "trophy", color: "#16A34A", subs: ["corrida", "campeonato"] },
  { key: "family", label: "Eventos familiares", icon: "baby", color: "#F472B6", subs: [] },
  { key: "community", label: "Eventos comunitários", icon: "users", color: "#65A30D", subs: [] },
  { key: "tourism", label: "Turismo", icon: "map", color: "#0D9488", subs: [] },
  { key: "free", label: "Eventos gratuitos", icon: "ticket", color: "#F2B705", subs: [], virtual: true },
]);

const CATEGORY_KEYS = new Set(CATEGORIES.filter((c) => !c.virtual).map((c) => c.key));

function isCategory(key) {
  return CATEGORY_KEYS.has(String(key || ""));
}

/** Sem acento, minúsculo, espaço único — chave de busca e de deduplicação. */
function normText(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 300);
}

// "Linguagem" do Mapas Culturais → categoria. A primeira que casar vence.
const MAPAS_LINGUAGEM = [
  [/cinema|audiovisual|filme/, "cinema", null],
  [/teatro|circo/, "theater", null],
  [/danca/, "theater", "danca"],
  [/musica|show|cancao|coral|orquestra/, "music", null],
  [/humor|comedia|stand/, "comedy", null],
  [/game|jogo eletronico|esport/, "games", null],
  [/anime|quadrinho|geek|cosplay/, "geek", null],
  [/gastronomia|culinaria/, "food", null],
  [/feira|exposic|artesanato/, "fair", null],
  [/tecnologia|inovacao|cultura digital/, "tech", null],
  [/empreend|economia criativa|negocio/, "business", null],
  [/livro|literatura|leitura|oficina|palestra|formacao|curso|seminario|educac/, "education", null],
  [/esporte|corrida/, "sports", null],
  [/infantil|crianca|famil/, "family", null],
  [/turismo|passeio|roteiro/, "tourism", null],
  [/festival|festa|carnaval|sao joao|junin/, "festival", null],
  [/artes visuais|fotografia|museu|patrimonio|arte|cultura popular|cultura tradicional|cultura indigena|cultura afro/, "art", null],
];

/** @returns {{category:string, subcategory:string|null}} */
function categoryFromTerms(terms = []) {
  const list = (Array.isArray(terms) ? terms : [terms]).map(normText);
  for (const [re, category, sub] of MAPAS_LINGUAGEM) {
    if (list.some((t) => re.test(t))) return { category, subcategory: sub };
  }
  return { category: "community", subcategory: null };
}

/**
 * Preço livre ("Gratuito", "R$ 20,00", "Entrada franca", "20 reais") →
 * { is_free, price_min_cents }. NULL quando não dá para saber — nunca chutar.
 */
function parsePrice(text) {
  const t = normText(text);
  if (!t) return { is_free: null, price_min_cents: null };
  // Só conta número que é dinheiro ("R$ 20", "20 reais") — "doe 1 kg" não é preço.
  const raw = String(text);
  const nums = [
    ...raw.matchAll(/R\$\s*(\d{1,5})(?:[.,](\d{2}))?/gi),
    ...raw.matchAll(/(\d{1,5})(?:[.,](\d{2}))?\s*reais/gi),
  ]
    .map((m) => Number(m[1]) * 100 + Number(m[2] || 0))
    .filter((n) => n > 0);
  if (nums.length) return { is_free: false, price_min_cents: Math.min(...nums) };
  if (/gratuit|gratis|entrada franca|entrada livre|^livre$|^free$/.test(t)) return { is_free: true, price_min_cents: 0 };
  return { is_free: null, price_min_cents: null };
}

const DAY_MS = 86_400_000;

/** Meia-noite (horário de Brasília) do dia de `d`, em UTC. */
function localMidnight(d) {
  const local = new Date(d.getTime() + TZ_OFFSET_MIN * 60_000);
  const mid = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(mid - TZ_OFFSET_MIN * 60_000);
}

const PERIODS = Object.freeze(["today", "tomorrow", "weekend", "week", "month", "next_month", "custom", "upcoming"]);

/**
 * Período nomeado → intervalo [from, to) em UTC. "custom" usa from/to
 * (AAAA-MM-DD, dias inteiros de Brasília, máx. 366 dias). Padrão: próximos 30 dias.
 */
function periodRange(period, now = new Date(), custom = {}) {
  const today = localMidnight(now);
  const dow = new Date(today.getTime() - TZ_OFFSET_MIN * 60_000).getUTCDay(); // 0=dom
  const local = new Date(today.getTime() - TZ_OFFSET_MIN * 60_000);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const at = (yy, mm, dd) => new Date(Date.UTC(yy, mm, dd) - TZ_OFFSET_MIN * 60_000);
  switch (period) {
    case "today":
      return { from: now, to: new Date(today.getTime() + DAY_MS) };
    case "tomorrow":
      return { from: new Date(today.getTime() + DAY_MS), to: new Date(today.getTime() + 2 * DAY_MS) };
    case "weekend": {
      // sexta 18h → domingo 24h; se já é fim de semana, de agora até domingo.
      const toSat = (6 - dow + 7) % 7;
      const sat = new Date(today.getTime() + toSat * DAY_MS);
      const fri18 = new Date(sat.getTime() - DAY_MS + 18 * 3_600_000);
      const end = new Date(sat.getTime() + 2 * DAY_MS);
      if (dow === 0) return { from: now, to: new Date(today.getTime() + DAY_MS) };
      return { from: now > fri18 ? now : fri18, to: end };
    }
    case "week": {
      const toMon = ((8 - dow) % 7) || 7;
      return { from: now, to: new Date(today.getTime() + toMon * DAY_MS) };
    }
    case "month":
      return { from: now, to: at(y, m + 1, 1) };
    case "next_month":
      return { from: at(y, m + 1, 1), to: at(y, m + 2, 1) };
    case "custom": {
      const re = /^\d{4}-\d{2}-\d{2}$/;
      if (!re.test(custom.from || "") || !re.test(custom.to || "")) return null;
      const [fy, fm, fd] = custom.from.split("-").map(Number);
      const [ty, tm, td] = custom.to.split("-").map(Number);
      const from = at(fy, fm - 1, fd);
      const to = at(ty, tm - 1, td + 1);
      if (!(to > from) || to - from > 366 * DAY_MS) return null;
      return { from, to };
    }
    default:
      return { from: now, to: new Date(today.getTime() + 31 * DAY_MS) };
  }
}

/** Distância em km entre dois pontos (haversine). */
function distanceKm(lat1, lon1, lat2, lon2) {
  const r = (x) => (x * Math.PI) / 180;
  const dLat = r(lat2 - lat1);
  const dLon = r(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

const RADII_KM = Object.freeze([0, 25, 50, 100]);

module.exports = {
  CATEGORIES,
  CATEGORY_KEYS,
  PERIODS,
  RADII_KM,
  isCategory,
  normText,
  categoryFromTerms,
  parsePrice,
  periodRange,
  localMidnight,
  distanceKm,
  TZ_OFFSET_MIN,
};
