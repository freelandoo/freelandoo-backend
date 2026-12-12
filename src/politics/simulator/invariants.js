// src/politics/simulator/invariants.js — Simulador 3D, fatia A12.
//
// INVARIANTES que valem para QUALQUER estado salvo, em qualquer carga. Puro:
// recebe o estado (ou as linhas da carteira) e devolve a lista de violações
// (vazia = tudo certo). Usado pelos testes de carga/segurança e, no tique,
// como alarme (só registra; nunca bloqueia o lote nem inventa correção).
//
//   ledger(state)      ledger público: centavos inteiros, cada lançamento sai
//                      do caixa ou entra nele (nunca os dois, nunca nenhum),
//                      o caixa anda exatamente pela soma, a corrente de
//                      `cash_after_cents` fecha mês a mês, uma conta nunca é
//                      receita e despesa ao mesmo tempo (sem dupla contagem) e
//                      os totais por conta reconciliam com o caixa.
//   wallet(rows)       carteira pessoal: centavos inteiros, salário positivo,
//                      compra/multa negativas, irregular só de dilema e nunca
//                      gasto, patrimônio legítimo nunca negativo.
//   score(r, model)    nota finita, dentro da faixa do modelo, sem passar do bruto.
//
// RPG A10 (fechamento da trilha A):
//   development(state, model)  pontos inteiros dentro de [0, maxPoints] e o
//                      nível sempre o da tabela (1–5); a marca paga é finita.
//   attributes(snapshot, state, model)  os 7 atributos são null (cinza) ou
//                      finitos em 0–100; o ledger tem no máximo LOG_MAX
//                      linhas, cada uma com atributo conhecido, variação
//                      finita ≥ MIN_DELTA, motivo da lista e mês dentro da sessão.
//   xp(rows, career)   cada chave uma vez só; marco de código conhecido, com o
//                      XP da tabela e no máximo `cap` por temporada; subida de
//                      setor só para os níveis 2–5 e uma vez por prédio × nível.
//   wardrobe(rows, w)  roupa comprada uma vez, pelo preço do catálogo, sempre
//                      do patrimônio legítimo; o que veste é possuído, do slot
//                      certo, e os slots obrigatórios nunca ficam vazios.

const isInt = (v) => Number.isSafeInteger(v);

function ledger(state) {
  const out = [];
  if (!state || state.cashCents == null) return out; // 2027.1: sem ledger
  if (!isInt(state.cashCents)) out.push({ code: "caixa_nao_inteiro", value: state.cashCents });
  const rows = Array.isArray(state.ledger) ? state.ledger : [];
  const dir = {}; // conta → "in" | "out"
  let prev = null;
  for (const row of rows) {
    let delta = 0;
    for (const e of row.entries || []) {
      if (!isInt(e.cents) || e.cents <= 0) out.push({ code: "lancamento_invalido", month: row.month, entry: e });
      const intoCash = e.to === "caixa";
      const fromCash = e.from === "caixa";
      if (intoCash === fromCash) { out.push({ code: "lancamento_sem_caixa", month: row.month, entry: e }); continue; }
      const acc = intoCash ? e.from : e.to;
      const d = intoCash ? "in" : "out";
      if (dir[acc] && dir[acc] !== d) out.push({ code: "conta_nos_dois_sentidos", account: acc, month: row.month });
      dir[acc] = d;
      delta += intoCash ? e.cents : -e.cents;
    }
    if (!isInt(row.cash_after_cents)) out.push({ code: "saldo_nao_inteiro", month: row.month });
    if (prev) {
      if (row.month !== prev.month + 1) out.push({ code: "mes_fora_de_ordem", month: row.month, prev: prev.month });
      else if (prev.cash_after_cents + delta !== row.cash_after_cents) {
        out.push({ code: "corrente_quebrada", month: row.month, expected: prev.cash_after_cents + delta, got: row.cash_after_cents });
      }
    } else if (row.month === 1 && delta !== row.cash_after_cents) {
      out.push({ code: "saldo_inicial", month: 1, expected: delta, got: row.cash_after_cents });
    }
    prev = row;
  }
  if (prev && prev.cash_after_cents !== state.cashCents) {
    out.push({ code: "caixa_diferente_do_ledger", expected: prev.cash_after_cents, got: state.cashCents });
  }
  // Totais por conta: toda conta conhecida tem sentido → receitas − despesas = caixa.
  const totals = state.ledgerTotals || {};
  let net = 0;
  let known = true;
  for (const [acc, v] of Object.entries(totals)) {
    if (!isInt(v) || v < 0) out.push({ code: "total_invalido", account: acc, value: v });
    if (!dir[acc]) { known = false; continue; }
    net += dir[acc] === "in" ? v : -v;
  }
  if (known && isInt(state.cashCents) && net !== state.cashCents) {
    out.push({ code: "totais_nao_reconciliam", expected: net, got: state.cashCents });
  }
  return out;
}

const SIGN = { salario: 1, restituicao: 1, compra: -1, multa: -1 };

function wallet(rows) {
  const out = [];
  let legit = 0;
  // Em ordem de lançamento: o legítimo nunca fica negativo em nenhum momento.
  for (const r of [...rows].sort((a, b) => Number(a.id) - Number(b.id))) {
    const c = Number(r.cents);
    if (!isInt(c)) { out.push({ code: "centavos_nao_inteiros", id: r.id }); continue; }
    if (r.class === "irregular") {
      if (r.kind !== "dilema") out.push({ code: "irregular_fora_de_dilema", id: r.id, kind: r.kind });
      if (c < 0) out.push({ code: "irregular_gasto", id: r.id });
      continue;
    }
    if (r.kind === "dilema") { out.push({ code: "dilema_como_legitimo", id: r.id }); continue; }
    const s = SIGN[r.kind];
    if (s && Math.sign(c) !== s && c !== 0) out.push({ code: "sinal_errado", id: r.id, kind: r.kind, cents: c });
    legit += c;
    if (legit < 0) out.push({ code: "legitimo_negativo", id: r.id, balance: legit });
  }
  return out;
}

function score(r, model) {
  const out = [];
  if (!r) return out;
  if (!Number.isFinite(r.score)) out.push({ code: "nota_nao_finita", value: r.score });
  if (!Number.isFinite(r.gross)) out.push({ code: "bruto_nao_finito", value: r.gross });
  // Teto do bruto: faixas máximas × o maior multiplicador de dificuldade (vermelho) × escala.
  const lim = model?.SCORE ? model.SCORE.maxBands * Math.max(1, ...Object.values(model.SCORE.difficulty || {})) * model.SCORE.scale : null;
  if (lim != null && Math.abs(r.gross) > lim + 1e-6) out.push({ code: "bruto_fora_da_faixa", value: r.gross, limit: lim });
  if (Number.isFinite(r.score) && Number.isFinite(r.gross) && r.score > r.gross + 1e-6) out.push({ code: "nota_acima_do_bruto", score: r.score, gross: r.gross });
  return out;
}

function development(state, model) {
  const out = [];
  const D = model?.DEVELOPMENT;
  if (!D || !state?.dev) return out;
  const Dev = require("./development");
  for (const [b, e] of Object.entries(state.dev)) {
    if (!e || !isInt(e.points) || e.points < 0 || e.points > D.maxPoints) { out.push({ code: "dev_pontos_invalidos", building: b, value: e?.points }); continue; }
    if (e.level !== Dev.levelOfPoints(e.points, D)) out.push({ code: "dev_nivel_diferente_dos_pontos", building: b, level: e.level, points: e.points });
    if (e.ref != null && !Number.isFinite(e.ref)) out.push({ code: "dev_marca_invalida", building: b, value: e.ref });
  }
  return out;
}

function attributes(snapshot, state, model) {
  const out = [];
  if (!state) return out;
  const A = require("./attributes");
  const now = A.attributesOf(snapshot, state, model);
  for (const k of A.KEYS) {
    const v = now[k];
    if (v != null && (!Number.isFinite(v) || v < 0 || v > 100)) out.push({ code: "atributo_fora_da_faixa", key: k, value: v });
  }
  const log = Array.isArray(state.attrLog) ? state.attrLog : [];
  if (log.length > A.LOG_MAX) out.push({ code: "ledger_atributo_grande", size: log.length });
  const reasons = new Set(Object.keys(A.REASON_TEXT).map((r) => `sim3dAttr_${r}`));
  for (const l of log) {
    if (!A.KEYS.includes(l.key)) out.push({ code: "atributo_desconhecido", key: l.key });
    if (!Number.isFinite(l.delta) || Math.abs(l.delta) < A.MIN_DELTA - 1e-9) out.push({ code: "variacao_invalida", key: l.key, delta: l.delta });
    if (!reasons.has(l.reason_key)) out.push({ code: "motivo_desconhecido", key: l.key, reason: l.reason_key });
    if (!isInt(l.month) || l.month < 1 || l.month > (state.month ?? Infinity)) out.push({ code: "mes_do_motivo_invalido", key: l.key, month: l.month });
  }
  return out;
}

function xp(rows, C) {
  const out = [];
  if (!C) return out;
  const keys = new Set();
  const perSeason = {};
  const devLevels = new Set();
  for (const r of rows || []) {
    if (keys.has(r.dedup_key)) out.push({ code: "xp_chave_repetida", key: r.dedup_key });
    keys.add(r.dedup_key);
    if (!isInt(Number(r.xp)) || Number(r.xp) < 0) out.push({ code: "xp_invalido", key: r.dedup_key, xp: r.xp });
    if (r.kind !== "marco") continue;
    const m = C.milestones?.[r.code];
    if (!m) { out.push({ code: "marco_desconhecido", key: r.dedup_key, code_: r.code }); continue; }
    if (Number(r.xp) !== m.xp) out.push({ code: "xp_fora_da_tabela", key: r.dedup_key, xp: r.xp, expected: m.xp });
    const k = `${r.season_id}:${r.code}`;
    perSeason[k] = (perSeason[k] || 0) + 1;
    if (perSeason[k] > (m.cap ?? Infinity)) out.push({ code: "xp_acima_do_teto", season: r.season_id, code_: r.code, n: perSeason[k], cap: m.cap });
    if (r.code === "setor_subiu") {
      const lv = Number(r.meta?.level);
      const b = r.meta?.building;
      if (!isInt(lv) || lv < 2 || lv > 5 || !b) out.push({ code: "subida_invalida", key: r.dedup_key, level: r.meta?.level });
      const dk = `${r.season_id}:${b}:${lv}`;
      if (devLevels.has(dk)) out.push({ code: "subida_paga_duas_vezes", key: dk });
      devLevels.add(dk);
    }
  }
  return out;
}

/**
 * Guarda-roupa de um usuário: `rows` = lançamentos da carteira; `w` =
 * { equipped, owned:Set } já saneados pelo serviço; `catalog` por chave.
 */
function wardrobe(rows, w, Wd) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const dk = String(r.dedup_key || "");
    if (!dk.startsWith("roupa:")) continue;
    const key = dk.slice(6);
    const it = Wd.itemOf(key);
    if (r.kind !== "compra" || r.class !== "legitimo") out.push({ code: "roupa_fora_da_compra_legitima", id: r.id, kind: r.kind, class: r.class });
    if (!it) { out.push({ code: "roupa_desconhecida", id: r.id, item: key }); continue; }
    if (Number(r.cents) !== -it.price_cents) out.push({ code: "roupa_preco_errado", id: r.id, item: key, cents: r.cents, price: it.price_cents });
    if (seen.has(key)) out.push({ code: "roupa_comprada_duas_vezes", item: key });
    seen.add(key);
  }
  if (w) {
    for (const slot of Wd.SLOTS) {
      const k = w.equipped?.[slot] ?? null;
      if (k == null) { if (Wd.REQUIRED_SLOTS.includes(slot) && Wd.DEFAULT_EQUIPPED[slot] && Wd.itemOf(Wd.DEFAULT_EQUIPPED[slot])) out.push({ code: "slot_obrigatorio_vazio", slot }); continue; }
      const it = Wd.itemOf(k);
      if (!it || it.slot !== slot) out.push({ code: "peca_fora_do_slot", slot, item: k });
      else if (!w.owned?.has(k)) out.push({ code: "veste_sem_possuir", slot, item: k });
    }
  }
  return out;
}

module.exports = { ledger, wallet, score, development, attributes, xp, wardrobe };
