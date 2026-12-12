// src/politics/simulator/development.js
// Desenvolvimento do setor (Contrato RPG v1, fatia A4). Puro e determinístico.
//
// Trilha própria de pontos por prédio de gestão, separada do nível de
// qualidade (`levels`, com histerese, que continua igual e é o que a nota usa):
// - Ganho só por RESULTADO: a qualidade do prédio no fim do mês passou da
//   "marca já paga" (`ref`). Dinheiro investido não dá ponto; a ação só conta
//   quando o indicador melhora depois da implantação.
// - Perda só por queda PERSISTENTE: a qualidade caiu `persistMonths` meses
//   seguidos. Aí perde a distância até a marca e a marca desce junto (a
//   recuperação depois volta a pagar). Oscilação curta não paga duas vezes.
// - Nível 1–5 a cada `perLevel` pontos (Básico…Excelência), teto `maxPoints`.
// - Sem dado (qualidade nula) = nada muda (cinza, nunca vira perda).
// - XP administrativo na subida: o serviço grava o marco `setor_subiu` com
//   chave por temporada × prédio × nível (subir de novo a um nível já
//   alcançado não paga) e teto por temporada. Regressão não toca no XP.
// Cosmético para a nota: não mexe em nota, caixa, voto, população nem ranking.

const LABELS = Object.freeze(["Básico", "Estruturado", "Desenvolvido", "Avançado", "Excelência"]);
const CAUSE_TEXT = Object.freeze({
  resultado_melhorou: "Os resultados do setor melhoraram",
  queda_persistente: "A qualidade caiu por meses seguidos",
});
const causeKey = (c) => `sim3dDev_${c}`;
const EPS = 1e-4;

const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function levelOfPoints(points, D) {
  return clamp(Math.floor(points / D.perLevel) + 1, 1, LABELS.length);
}

/** Ponto de partida: meio do nível de qualidade atual (nem sobe nem cai de cara). */
function seedPoints(qualityLevel, D) {
  const lv = clamp(Number(qualityLevel) || 1, 1, LABELS.length);
  return (lv - 1) * D.perLevel + Math.round(D.perLevel / 2);
}

/** A qualidade caiu `n` meses seguidos no fim da trilha (cada mês abaixo do anterior). */
function fellFor(trail, n) {
  const t = (trail || []).map(num);
  if (t.length < n + 1) return false;
  const tail = t.slice(-(n + 1));
  for (let i = 1; i < tail.length; i++) {
    if (tail[i] == null || tail[i - 1] == null || !(tail[i] < tail[i - 1] - EPS)) return false;
  }
  return true;
}

/**
 * Um mês de um prédio. `prev` = entrada anterior (ou undefined), `q` = qualidade
 * do fim do mês, `trail` = trilha de qualidade já com o mês atual, `qLevel` =
 * nível de qualidade (semente), `month` = mês do fecho. Devolve a nova entrada
 * (ou undefined, se ainda não há dado nenhum).
 */
function stepBuilding(prev, { q, trail, qLevel, month }, D) {
  const qq = num(q);
  if (!prev) {
    if (qq == null) return undefined;
    const points = seedPoints(qLevel, D);
    return { points, ref: qq, level: levelOfPoints(points, D), last: null };
  }
  if (qq == null) return prev;
  let { points, ref } = prev;
  let cause = null;
  if (qq > ref + EPS) {
    points += Math.round((qq - ref) * D.ptsPerQuality);
    ref = qq;
    cause = "resultado_melhorou";
  } else if (qq < ref - EPS && fellFor(trail, D.persistMonths)) {
    points -= Math.round((ref - qq) * D.ptsPerQuality);
    ref = qq;
    cause = "queda_persistente";
  }
  points = clamp(points, 0, D.maxPoints);
  const level = levelOfPoints(points, D);
  let last = prev.last || null;
  if (level !== prev.level) {
    last = { dir: level > prev.level ? "sobe" : "cai", from: prev.level, to: level, cause_key: causeKey(cause || "resultado_melhorou"), cause: cause || "resultado_melhorou", month };
  }
  return { points, ref: Math.round(ref * 10000) / 10000, level, last };
}

/**
 * Fecho do mês (chamado por Sectors.commitMonth, 2027.2+ com DEVELOPMENT).
 * `rows` = [{ building, q, trail, qLevel }].
 */
function commit(s, rows, model) {
  const D = model.DEVELOPMENT;
  if (!D) return;
  const dev = s.dev || {};
  for (const r of rows) {
    const next = stepBuilding(dev[r.building], { ...r, month: s.month }, D);
    if (next) dev[r.building] = next;
  }
  s.dev = dev;
}

/** Como o jogador vê (`summary.development`). null sem modelo ou sem dado. */
function view(state, building, model, { quality = null, qualityLevel = null } = {}) {
  const D = model.DEVELOPMENT;
  if (!D) return null;
  let e = state.dev?.[building];
  if (!e) {
    // Sessão que ainda não fechou mês com a A4: mostra a semente (sem mudança).
    if (num(quality) == null || qualityLevel == null) return null;
    const points = seedPoints(qualityLevel, D);
    e = { points, level: levelOfPoints(points, D), last: null };
  }
  const level = e.level;
  return {
    points: e.points,
    level_start: (level - 1) * D.perLevel,
    next_level: level >= LABELS.length ? null : level * D.perLevel,
    level,
    label: LABELS[level - 1],
    last_change: e.last ? {
      dir: e.last.dir, from: e.last.from, to: e.last.to, cause_key: e.last.cause_key,
      text_fallback: CAUSE_TEXT[e.last.cause] || null, month: e.last.month,
    } : null,
  };
}

/** Níveis de desenvolvimento por prédio (para o serviço comparar antes × depois do tique). */
function levelsOf(state) {
  return Object.fromEntries(Object.entries(state?.dev || {}).map(([b, e]) => [b, e.level]));
}

/**
 * Subidas de um passo (antes × depois). Cada nível novo é um candidato a XP;
 * a chave única por temporada × prédio × nível impede pagar duas vezes.
 */
function ups(before, after) {
  const out = [];
  for (const [b, to] of Object.entries(after)) {
    const from = before[b];
    if (from == null) continue;
    for (let l = from + 1; l <= to; l++) out.push({ building: b, level: l });
  }
  return out;
}

/** Mudanças de nível recentes (mês atual e o anterior) para os balões da A2. */
function recentChanges(state, month, window = 1) {
  const out = [];
  for (const [b, e] of Object.entries(state?.dev || {})) {
    if (e.last && e.last.month != null && e.last.month >= month - window) out.push({ building: b, ...e.last });
  }
  return out;
}

module.exports = { LABELS, CAUSE_TEXT, levelOfPoints, seedPoints, fellFor, stepBuilding, commit, view, levelsOf, ups, recentChanges };
