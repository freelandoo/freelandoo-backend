// Eventos (E10) — selos por contagem de experiências autodeclaradas (Q16):
// nunca por compra; calculados só do que está VISÍVEL na vitrine (seguem a
// privacidade dela — vitrine fechada = selo invisível).

const LEVELS = [
  { level: 1, name: "bronze" },
  { level: 2, name: "prata" },
  { level: 3, name: "ouro" },
];

// chave → limites de cada nível
const RULES = {
  cinephile: [10, 25, 50], // filmes "vi" (Cinéfilo = 10)
  explorer: [3, 5, 10], // cidades diferentes
  critic: [5, 15, 40], // resenhas escritas
  regular: [10, 30, 80], // experiências no total
  category: [3, 10, 25], // por categoria (cat:<categoria>)
};

function levelOf(count, limits) {
  let lv = 0;
  for (let i = 0; i < limits.length; i += 1) if (count >= limits[i]) lv = i + 1;
  return lv;
}

function badge(key, count, limits) {
  const level = levelOf(count, limits);
  if (!level) return null;
  return {
    key,
    level,
    tier: LEVELS[level - 1].name,
    count,
    next: level < limits.length ? limits[level] : null,
  };
}

/**
 * items = experiências da vitrine (shapeItem), movies = filmes da vitrine.
 * Itens/filmes ocultos (hidden) não contam.
 */
function badgesOf(items = [], movies = []) {
  const vis = items.filter((i) => !i.hidden && !i.removed);
  const mov = movies.filter((m) => !m.hidden);
  const out = [];
  const byCat = new Map();
  const cities = new Set();
  let reviews = 0;
  for (const it of vis) {
    if (it.category) byCat.set(it.category, (byCat.get(it.category) || 0) + 1);
    if (it.municipio) cities.add(`${it.municipio}/${it.uf || ""}`);
    if (it.review) reviews += 1;
  }
  for (const m of mov) if (m.review) reviews += 1;
  const push = (b) => b && out.push(b);
  push(badge("cinephile", mov.length, RULES.cinephile));
  push(badge("regular", vis.length, RULES.regular));
  push(badge("explorer", cities.size, RULES.explorer));
  push(badge("critic", reviews, RULES.critic));
  for (const [cat, n] of [...byCat.entries()].sort((a, b) => b[1] - a[1])) push(badge(`cat:${cat}`, n, RULES.category));
  return out.sort((a, b) => b.level - a.level || b.count - a.count);
}

module.exports = { RULES, levelOf, badgesOf };
