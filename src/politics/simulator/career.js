// src/politics/simulator/career.js
// CARREIRA (fatia A10). Puro e determinístico.
//
// Limites (constituição do projeto):
// - XP vem SÓ de marco validado pelo servidor no tique (ano de mandato, lei
//   aprovada, entrega concluída, alerta resolvido, projeto de empresa, mandato
//   concluído) e das conquistas. Nunca de clique, login, publicação ou compra.
// - Anti-farming: cada marco tem chave única por usuário (o mesmo fato nunca
//   conta duas vezes) e teto por temporada (`cap`). Conquista de conta = uma
//   vez na vida; de temporada = uma vez por temporada.
// - XP e nível são cosméticos: não mexem em nota, caixa, voto, empresas nem
//   ranking de governo.
// - Promoção: top 1 nacional ELEGÍVEL de prefeitos da temporada vira
//   governador na seguinte (o de governadores vira presidente — cargo da A11).
//   Inelegível = responsabilizado pela fiscalização (A9) dentro da janela de
//   `ineligible_seasons`. Ordem = a do ranking congelado no fecho (snapshot):
//   nota desc → nota antes das penalidades desc → auditHash asc → id asc.
//   Sem elegível = ninguém sobe (o cargo segue NPC). Na 1ª temporada,
//   governador e presidente são NPC.

const crypto = require("crypto");

const SELO = "SIMULAÇÃO";
const DISCLAIMER = "Carreira fictícia do Simulador de Governo. Cargos, XP e conquistas são do jogo e não representam cargo público real.";

const MILESTONE_LABELS = Object.freeze({
  posse: "Tomou posse do mandato",
  ano_de_mandato: "Completou um ano de mandato",
  mandato_concluido: "Concluiu o mandato",
  lei_aprovada: "Lei aprovada na Câmara",
  entrega_concluida: "Entrega concluída",
  alerta_resolvido: "Problema da cidade resolvido",
  projeto_empresa: "Projeto de empresa conquistado",
  setor_subiu: "Setor subiu de nível",
});

/** Conquistas. `scope`: "conta" = uma vez na vida; "temporada" = uma por temporada. */
const ACHIEVEMENTS = Object.freeze([
  { code: "primeira_lei", kind: "conquista", scope: "conta", xp: 50, label: "Primeira lei", description: "Teve a primeira proposta aprovada na Câmara." },
  { code: "investidor", kind: "conquista", scope: "conta", xp: 100, label: "Investidor", description: "Trouxe o primeiro projeto de empresa para a cidade." },
  { code: "primeiro_mandato", kind: "conquista", scope: "conta", xp: 200, label: "Primeiro mandato", description: "Concluiu o primeiro mandato completo." },
  { code: "veterano", kind: "conquista", scope: "conta", xp: 300, label: "Veterano", description: "Concluiu 3 mandatos." },
  { code: "contas_em_dia", kind: "conquista", scope: "temporada", xp: 150, label: "Contas em dia", description: "Terminou o mandato com caixa positivo e sem nenhuma penalidade (pisos, pessoal, déficit, imprevisto)." },
  { code: "mao_limpa", kind: "conquista", scope: "temporada", xp: 150, label: "Mão limpa", description: "Recusou todos os dilemas éticos do mandato (pelo menos um)." },
  { code: "gestao_exemplar", kind: "conquista", scope: "temporada", xp: 200, label: "Gestão exemplar", description: "Terminou o mandato com nota 70 ou mais." },
  { code: "entre_os_melhores", kind: "conquista", scope: "temporada", xp: 250, label: "Entre os melhores", description: "Terminou entre os 10% melhores do ranking nacional." },
  { code: "campeao_nacional", kind: "trofeu", scope: "temporada", xp: 500, label: "Campeão nacional", description: "Terminou em 1º lugar no ranking nacional da temporada." },
]);
const ACH_BY_CODE = Object.freeze(Object.fromEntries(ACHIEVEMENTS.map((a) => [a.code, a])));

const ROLES = Object.freeze({ prefeito: "Prefeito(a)", governador: "Governador(a)", presidente: "Presidente" });

/** XP mínimo do nível L. */
const xpForLevel = (L, C) => C.levelBase * L * (L - 1);

/** Nível e progresso a partir do XP total. */
function levelOf(xp, C) {
  const x = Math.max(0, Math.floor(Number(xp) || 0));
  let L = Math.floor((1 + Math.sqrt(1 + (8 * x) / (2 * C.levelBase))) / 2);
  while (L > 1 && xpForLevel(L, C) > x) L -= 1;
  while (xpForLevel(L + 1, C) <= x) L += 1;
  L = Math.min(Math.max(1, L), C.levelMax);
  const start = xpForLevel(L, C);
  const next = L >= C.levelMax ? null : xpForLevel(L + 1, C);
  return { level: L, xp: x, level_start_xp: start, next_level_xp: next, progress: next ? Math.round(((x - start) / (next - start)) * 1000) / 1000 : 1 };
}

/** "AAAA-MM" + n meses. */
function seasonAdd(id, n) {
  const [y, m] = id.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}
const seasonIndex = (id) => { const [y, m] = id.split("-").map(Number); return y * 12 + (m - 1); };

/**
 * Marcos de um passo do tique (candidatos; o teto e a chave são aplicados na
 * gravação). `ctx` = { season, sessionId, from, to, months, voted, completed,
 * resolved, won }. Cada item: { kind:"marco", code, xp, dedup_key, month, meta }.
 */
function stepMilestones(ctx, C) {
  const M = C.milestones;
  const out = [];
  const add = (code, key, month, meta = {}) => out.push({ kind: "marco", code, xp: M[code].xp, dedup_key: key, month, meta: { label: MILESTONE_LABELS[code], ...meta } });
  const { season, from, to, months } = ctx;
  if (to > 0) add("posse", `marco:posse:${season}`, Math.min(to, 1));
  for (let y = 1; y * 12 <= months; y++) {
    const m = y * 12;
    if (from < m && to >= m) add("ano_de_mandato", `marco:ano:${season}:${y}`, m, { ano: y });
  }
  if (from < months && to >= months) add("mandato_concluido", `marco:mandato:${season}`, months);
  for (const v of ctx.voted || []) {
    if (v.result === "approved") add("lei_aprovada", `marco:lei:${v.id}`, to, { proposal_id: String(v.id), code: v.code });
  }
  for (const c of ctx.completed || []) add("entrega_concluida", `marco:entrega:${c.id}`, to, { proposal_id: String(c.id), code: c.code });
  for (const r of ctx.resolved || []) add("alerta_resolvido", `marco:alerta:${season}:${r.building}:${r.id}:${to}`, to, { building: r.building, alert: r.id });
  for (const w of ctx.won || []) add("projeto_empresa", `marco:projeto:${season}:${w.id}`, to, { project_id: String(w.id), label_projeto: w.label });
  // RPG A4: subida de nível de desenvolvimento; uma vez por temporada × prédio × nível (regressão e nova subida não pagam de novo).
  if (M.setor_subiu) for (const u of ctx.devUps || []) add("setor_subiu", `marco:setor:${season}:${u.building}:${u.level}`, to, { building: u.building, level: u.level });
  return out;
}

/**
 * Aplica o teto por temporada: `seasonCounts` = { code: quantos já tem na
 * temporada }. Devolve os que cabem, na ordem.
 */
function capMilestones(items, seasonCounts, C) {
  const used = { ...seasonCounts };
  const out = [];
  for (const it of items) {
    const cap = C.milestones[it.code]?.cap ?? Infinity;
    if ((used[it.code] || 0) >= cap) continue;
    used[it.code] = (used[it.code] || 0) + 1;
    out.push(it);
  }
  return out;
}

function achievement(code, season, month, meta = {}) {
  const a = ACH_BY_CODE[code];
  return {
    kind: a.kind, code, xp: a.xp, month,
    dedup_key: a.scope === "conta" ? `conquista:${code}` : `conquista:${code}:${season}`,
    meta: { label: a.label, ...meta },
  };
}

/**
 * Conquistas que o passo destravou. `ctx` = { season, to, months, approvedLaw,
 * wonProject, closedNow, cashCents, fiscalPenalties, score, dilemmas:{answered,
 * accepted}, mandatesDone (já contando este) }.
 */
function stepAchievements(ctx, C) {
  const out = [];
  const { season, to } = ctx;
  if (ctx.approvedLaw) out.push(achievement("primeira_lei", season, to));
  if (ctx.wonProject) out.push(achievement("investidor", season, to));
  if (ctx.closedNow) {
    out.push(achievement("primeiro_mandato", season, to));
    if (ctx.mandatesDone >= C.veteranMandates) out.push(achievement("veterano", season, to, { mandatos: ctx.mandatesDone }));
    if (ctx.cashCents != null && ctx.cashCents >= 0 && !ctx.fiscalPenalties) out.push(achievement("contas_em_dia", season, to));
    if (ctx.dilemmas && ctx.dilemmas.answered > 0 && ctx.dilemmas.accepted === 0) out.push(achievement("mao_limpa", season, to));
    if (ctx.score != null && ctx.score >= C.goodScore) out.push(achievement("gestao_exemplar", season, to, { score: ctx.score }));
  }
  return out;
}

/** Conquistas de colocação, no fecho da temporada (a partir do ranking congelado). */
function placementAchievements({ season, position, total, months }, C) {
  const out = [];
  if (!position || !total) return out;
  const cut = Math.max(1, Math.floor((total * C.topPct) / 100));
  if (position <= cut) out.push(achievement("entre_os_melhores", season, months, { position, total }));
  if (position === 1) out.push(achievement("campeao_nacional", season, months, { position, total }));
  return out;
}

/**
 * Elegibilidade para a promoção no fecho de `season`. `records` = registros
 * de responsabilização do usuário ({season_id, status, sanctions}). Inelegível
 * se responsabilizado numa temporada S com S ≤ season < S + ineligible_seasons.
 */
function eligibility(records, season) {
  const idx = seasonIndex(season);
  for (const r of records || []) {
    if (r.status !== "responsabilizado") continue;
    const n = Number(r.sanctions?.ineligible_seasons ?? 1);
    const s = seasonIndex(r.season_id);
    if (idx >= s && idx < s + n) {
      return { eligible: false, reason: "responsabilizado", accountability_id: String(r.id), until_season: seasonAdd(r.season_id, n - 1) };
    }
  }
  return { eligible: true, reason: null };
}

/**
 * Promoção de uma categoria a partir do ranking congelado (já na ordem).
 * `rows` = [{session_id, id_user, position, score, gross, audit_hash, eligible, final}].
 */
function promote(rows, { category, season }) {
  const winner = (rows || []).find((r) => r.eligible && r.final);
  const skipped = (rows || []).filter((r) => winner ? r.position < winner.position : true).filter((r) => !r.eligible).length;
  const rule = {
    criterio: "1º lugar nacional elegível da temporada",
    desempate: ["nota desc", "nota antes das penalidades desc", "audit_hash asc", "id asc"],
    inelegivel: "responsabilizado pela fiscalização dentro da janela de inelegibilidade",
  };
  if (!winner) return { category, season, for_season: seasonAdd(season, 1), status: "sem_elegiveis", id_user: null, session_id: null, position: null, score: null, skipped_ineligible: skipped, rule };
  return {
    category, season, for_season: seasonAdd(season, 1), status: "promovido", id_user: winner.id_user, session_id: winner.session_id,
    position: winner.position, score: winner.score, skipped_ineligible: skipped, rule,
  };
}

/** NPC de um cargo (quando ninguém foi promovido para a temporada). */
function npcHolder(role, season) {
  return { npc: true, role, label: ROLES[role], name: `${ROLES[role]} NPC`, season, selo: SELO, note: "Cargo ocupado por personagem fictício do jogo enquanto nenhum jogador é promovido." };
}

/** Card de compartilhar (só por ação do jogador; rotulado "simulação"). */
function shareCard({ kind, profile, season = null, mandate = null, achievement: ach = null }) {
  const lines = [];
  let title;
  if (kind === "temporada") {
    title = `Mandato ${season} — ${mandate.municipio.nome}/${mandate.municipio.uf}`;
    if (mandate.score != null) lines.push(`Nota final: ${mandate.score}`);
    if (mandate.position) lines.push(`Posição nacional: ${mandate.position}º de ${mandate.total}`);
  } else if (kind === "conquista") {
    title = `Conquista: ${ach.label}`;
    lines.push(ach.description);
  } else {
    title = `Carreira no Simulador de Governo`;
  }
  lines.push(`Nível ${profile.level} · ${profile.xp} XP`);
  return { selo: SELO, disclaimer: DISCLAIMER, kind, title, lines, season };
}

function tokenFor(idUser, kind, ref) {
  return crypto.createHash("sha256").update(`card:${idUser}:${kind}:${ref}`).digest("hex").slice(0, 24);
}

/** Regras públicas (o jogador vê de onde sai cada XP). */
function rules(C) {
  return {
    selo: SELO,
    xp: Object.entries(C.milestones).map(([code, m]) => ({ code, label: MILESTONE_LABELS[code], xp: m.xp, cap_per_season: m.cap })),
    achievements: ACHIEVEMENTS.map((a) => ({ code: a.code, kind: a.kind, scope: a.scope, xp: a.xp, label: a.label, description: a.description })),
    level: { formula: `XP mínimo do nível L = ${C.levelBase} × L × (L − 1)`, max: C.levelMax },
    not_counted: ["login", "cliques", "publicação na rede social", "compras cosméticas"],
    cosmetic: "XP, nível e conquistas não mexem em nota, caixa, voto, empresas nem no ranking de governo.",
    promotion: {
      rule: "No fecho da temporada, o 1º lugar nacional ELEGÍVEL de prefeitos vira governador na temporada seguinte; o 1º de governadores vira presidente.",
      tiebreak: ["nota desc", "nota antes das penalidades desc", "audit_hash asc", "id asc"],
      ineligible: "Responsabilizado pela fiscalização (A9) na temporada (ou dentro de ineligible_seasons) não sobe; vale o próximo elegível.",
      none: "Sem elegível, ninguém sobe e o cargo segue NPC.",
      first_season: "Na 1ª temporada, governador e presidente são NPC.",
      president: "O presidente cumpre uma temporada e volta ao pool de governadores com título histórico (cargo na A11).",
      to_validate: "Regra proposta, a validar pelo dono do jogo.",
    },
  };
}

module.exports = {
  SELO, DISCLAIMER, ACHIEVEMENTS, ACH_BY_CODE, MILESTONE_LABELS, ROLES,
  levelOf, xpForLevel, seasonAdd, seasonIndex, stepMilestones, capMilestones, stepAchievements, placementAchievements,
  eligibility, promote, npcHolder, shareCard, tokenFor, rules,
};
