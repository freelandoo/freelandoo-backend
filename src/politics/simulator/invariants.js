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

module.exports = { ledger, wallet, score };
