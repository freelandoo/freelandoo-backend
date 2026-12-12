// src/utils/politicsStatus.js
// O CÁLCULO do Status da Cidade (mig 475) — puro, sem I/O, reproduzível: as
// mesmas observações + as mesmas regras dão sempre a mesma cor. É o que os
// testes unitários prendem (test/unit/politicsStatus.test.js).
//
// Spec §2 Q8/Q9 e §3. Três regras que não se negociam:
//   1. Sem dado = CINZA. Nunca zero, nunca média do estado, nunca estimativa.
//   2. Dependência financeira aparece, mas NÃO entra na nota geral.
//   3. Percentual tem um denominador declarado (a receita total, exceto
//      intraorçamentária). Nada que já está dentro de outro número é somado
//      de novo (as emendas "Pix" já estão dentro das transferências da União).

const { AREAS, INDICATORS, INDICATOR_BY_KEY, SOURCES, SPENDING } = require("./politicsCatalog");

const COLORS = Object.freeze(["green", "yellow", "red", "gray"]);
const SCORE = { green: 2, yellow: 1, red: 0 };

/** Percentual com 2 casas; null quando não há como dividir. */
function pct(part, whole) {
  const p = Number(part);
  const w = Number(whole);
  if (part == null || whole == null || !Number.isFinite(p) || !Number.isFinite(w) || w === 0) return null;
  return Math.round((p / w) * 10000) / 100;
}

/**
 * Cor de UM valor pela regra. `null` = indicador descritivo (sem cor); "gray"
 * = deveria ter cor, mas falta o dado.
 */
function classify(value, direction, rule) {
  if (!rule || direction === "none" || !direction) return null;
  if (value == null || !Number.isFinite(Number(value))) return "gray";
  const v = Number(value);
  if (direction === "higher") {
    if (v >= rule.green) return "green";
    if (v >= rule.yellow) return "yellow";
    return "red";
  }
  if (direction === "lower") {
    if (v <= rule.green) return "green";
    if (v <= rule.yellow) return "yellow";
    return "red";
  }
  return null;
}

/** Cor da ÁREA: média das cores com dado (verde=2, amarelo=1, vermelho=0). */
function areaColor(colors) {
  const scored = colors.filter((c) => c in SCORE);
  if (!scored.length) return "gray";
  const avg = scored.reduce((s, c) => s + SCORE[c], 0) / scored.length;
  if (avg >= 1.5) return "green";
  if (avg >= 0.75) return "yellow";
  return "red";
}

/**
 * Cor GERAL, multidimensional: só as áreas que entram na nota e têm dado.
 * Menos de 3 áreas com dado = cinza (não dá para dizer nada da cidade).
 */
function overallColor(areaColors) {
  const known = areaColors.filter((c) => c in SCORE);
  const counts = { green: 0, yellow: 0, red: 0, gray: areaColors.length - known.length };
  for (const c of known) counts[c] += 1;
  if (known.length < 3) return { color: "gray", counts };
  if (counts.red * 2 >= known.length) return { color: "red", counts };
  if (counts.green * 2 >= known.length && counts.red === 0) return { color: "green", counts };
  return { color: "yellow", counts };
}

/**
 * A observação mais recente de cada chave: `obs` é [{key, year, value}].
 * Devolve Map(key → {value, year}).
 */
function latestByKey(obs) {
  const m = new Map();
  for (const o of obs || []) {
    const cur = m.get(o.key);
    if (!cur || Number(o.year) > cur.year) m.set(o.key, { value: o.value == null ? null : Number(o.value), year: Number(o.year) });
  }
  return m;
}

/** O valor de `key` no ano `year`, ou o mais recente anterior a ele. */
function valueAtOrBefore(obs, key, year) {
  let best = null;
  for (const o of obs || []) {
    if (o.key !== key || o.value == null) continue;
    const y = Number(o.year);
    if (y > year) continue;
    if (!best || y > best.year) best = { value: Number(o.value), year: y };
  }
  return best;
}

/**
 * Derivações que cruzam FONTES (SICONFI × SIDRA, SIDRA × SIDRA de tabelas
 * diferentes): feitas na leitura, com o ano do numerador e a população do
 * mesmo ano (ou do ano anterior mais próximo). As que ficam dentro de uma
 * fonte só já chegam prontas do importador.
 */
function crossDerive(obs) {
  const out = [];
  const latest = latestByKey(obs);
  const per = (numKey, denKey, key, factor = 1) => {
    const n = latest.get(numKey);
    if (!n || n.value == null) return;
    const d = valueAtOrBefore(obs, denKey, n.year);
    if (!d || !d.value) return;
    out.push({ key, year: n.year, value: Math.round((n.value / d.value) * factor * 100) / 100 });
  };
  per("sau.gasto", "pop", "sau.gasto_pc");
  per("eco.pib", "pop", "eco.pib_pc");
  per("eco.pib", "eco.pessoal_ocupado", "eco.pib_trabalhador");
  per("eco.empregos", "pop", "eco.emprego_formal", 100);
  per("sau.leitos_n", "pop", "sau.disponibilidade", 1000);
  per("edu.creche_matriculas", "edu.pop_0a3", "edu.creches", 100);
  per("edu.gasto", "edu.matriculas_municipais", "edu.gasto_aluno");
  per("san.drsai_n", "pop", "san.internacoes", 100000);
  per("seg.roubos_n", "pop", "seg.roubos", 100000);
  per("seg.furtos_n", "pop", "seg.furtos", 100000);
  out.push(...vitalRates(obs));
  return out;
}

/** Cidade abaixo deste porte usa a soma de 3 anos (como o Atlas da Violência). */
const SMALL_CITY = 100000;

/**
 * Taxas do SIM/SINASC, no ano mais recente com contagem:
 *   sau.mortalidade_infantil = óbitos < 1 ano ÷ nascidos vivos × 1.000
 *   seg.homicidios           = homicídios ÷ população × 100.000
 * Cidade com menos de 100 mil habitantes (ou sem população conhecida) usa a
 * SOMA dos 3 últimos anos, e só se os 3 existirem: um único óbito numa cidade
 * pequena faria a taxa saltar de 0 para 40 de um ano para o outro.
 */
function vitalRates(obs) {
  const out = [];
  const byYear = (key) => {
    const m = new Map();
    for (const o of obs || []) if (o.key === key && o.value != null) m.set(Number(o.year), Number(o.value));
    return m;
  };
  const popNow = latestByKey((obs || []).filter((o) => o.key === "pop")).get("pop");
  const small = !popNow || popNow.value == null || popNow.value < SMALL_CITY;

  const rate = (numKey, denOf, key, factor) => {
    const num = byYear(numKey);
    if (!num.size) return;
    const year = Math.max(...num.keys());
    const years = small ? [year - 2, year - 1, year] : [year];
    let n = 0;
    let d = 0;
    for (const y of years) {
      if (!num.has(y)) return;
      const den = denOf(y);
      if (den == null) return;
      n += num.get(y);
      d += den;
    }
    if (!d) return;
    out.push({ key, year, value: Math.round((n / d) * factor * 100) / 100 });
  };

  const births = byYear("sau.nascidos_vivos");
  rate("sau.obitos_infantis", (y) => (births.has(y) ? births.get(y) : null), "sau.mortalidade_infantil", 1000);
  rate("seg.homicidios_n", (y) => valueAtOrBefore(obs, "pop", y)?.value || null, "seg.homicidios", 100000);
  return out;
}

/**
 * O STATUS DA CIDADE inteiro.
 * @param {object} a
 * @param {{key:string, year:number, value:number|null, source_ref?:string}[]} a.observations
 * @param {Record<string,{green:number,yellow:number,version:number}>} a.rules  regra ativa por chave
 */
function buildStatus({ observations, rules, live = {} }) {
  // `live`: status atual das fontes que dependem de chave (ex.: portal_transparencia),
  // que o catálogo não sabe.
  const all = [...(observations || []), ...crossDerive(observations)];
  const latest = latestByKey(all);
  const refOf = new Map();
  for (const o of observations || []) if (o.source_ref) refOf.set(`${o.key}|${o.year}`, o.source_ref);

  const indicatorView = (ind) => {
    const cur = latest.get(ind.key) || null;
    const rule = rules?.[ind.key] || ind.rule || null;
    const src = SOURCES[ind.source] || null;
    const value = cur ? cur.value : null;
    return {
      key: ind.key,
      label: ind.label,
      unit: ind.unit,
      value,
      year: cur ? cur.year : null,
      color: classify(value, ind.direction, rule),
      direction: ind.direction,
      rule: rule ? { green: rule.green, yellow: rule.yellow, version: rule.version ?? 1 } : null,
      method: ind.method,
      source: src ? { key: ind.source, name: src.name, status: live[ind.source] || src.status, url: src.url } : null,
      source_ref: cur ? refOf.get(`${ind.key}|${cur.year}`) || null : null,
    };
  };

  const areas = AREAS.map((a) => {
    const indicators = INDICATORS.filter((i) => i.area === a.key).map(indicatorView);
    return {
      key: a.key,
      label: a.label,
      in_overall: a.inOverall,
      color: areaColor(indicators.map((i) => i.color)),
      indicators,
    };
  });

  const overall = overallColor(areas.filter((a) => a.in_overall).map((a) => a.color));

  const v = (k) => latest.get(k) || null;
  const header = {
    populacao: v("pop"),
    pib: v("eco.pib"),
    pib_pc: v("eco.pib_pc"),
    produtividade: v("eco.pib_trabalhador"),
    receita_total: v("fis.receita_total"),
    receita_propria: v("fis.receita_propria"),
    transferencias: v("fis.transf_total"),
    emendas_especiais: v("fis.emendas_especiais"),
  };

  return {
    overall,
    header,
    areas,
    spending: buildSpending(all),
    amendments: buildAmendments(all),
    subsidies: buildSubsidies(all),
  };
}

/** "Para onde vai o dinheiro?" — o ano é o da receita total mais recente. */
function buildSpending(obs) {
  const rec = latestByKey(obs).get("fis.receita_total");
  const year = rec ? rec.year : null;
  const latestAll = latestByKey(obs);
  const items = SPENDING.map((s) => {
    const src = s.match ? SOURCES.siconfi : SOURCES[s.source];
    if (s.unit && s.unit !== "brl") {
      // Linha que não é dinheiro (ex.: contagem de comissionados da MUNIC):
      // ano próprio, sem % da receita, sem barra.
      const cur = latestAll.get(s.key) || null;
      return {
        key: s.key,
        label: s.label,
        unit: s.unit,
        value: cur ? cur.value : null,
        year: cur ? cur.year : null,
        pct_receita: null,
        emendas: { value: null, reason: "sem_evidencia" },
        outras_fontes: { value: null, reason: "sem_evidencia" },
        available: src?.status === "active",
        note: s.note || null,
        source: src ? { name: src.name, status: src.status, url: src.url } : null,
      };
    }
    const row = year != null ? (obs || []).find((o) => o.key === s.key && Number(o.year) === year) : null;
    const value = row && row.value != null ? Number(row.value) : null;
    return {
      key: s.key,
      label: s.label,
      unit: "brl",
      value,
      pct_receita: value != null && rec ? pct(value, rec.value) : null,
      // ⚠️ Nunca presumir que foi emenda: a DCA não liga despesa a emenda.
      // Fica explícito até existir evidência documental (Portal/Transferegov).
      emendas: { value: null, reason: "sem_evidencia" },
      outras_fontes: { value: null, reason: "sem_evidencia" },
      available: !!s.match,
      note: s.note || null,
      source: src ? { name: src.name, status: s.match ? "active" : src.status, url: src.url } : null,
    };
  });
  return { year, receita_total: rec ? rec.value : null, items };
}

/**
 * EMENDAS: o que há de documento hoje é a transferência especial (conta
 * 2.4.1.9.51). Ela é mostrada como PARTE das transferências da União — a
 * soma "receita + emendas" seria dupla contagem.
 */
function buildAmendments(obs) {
  const latest = latestByKey(obs);
  const esp = latest.get("fis.emendas_especiais") || null;
  const uniao = esp ? valueAtOrBefore(obs, "fis.transf_uniao", esp.year) : null;
  const rec = esp ? valueAtOrBefore(obs, "fis.receita_total", esp.year) : null;
  // Emendas detalhadas do Portal da Transparência: chaves amend.* (quando a chave existir).
  const byArea = (obs || [])
    .filter((o) => o.key.startsWith("amend.area.") && esp && Number(o.year) === esp.year)
    .map((o) => ({ area: o.key.slice("amend.area.".length), value: Number(o.value) }));
  const total = byArea.reduce((s, a) => s + a.value, 0);
  return {
    especial: esp ? { value: esp.value, year: esp.year } : null,
    pct_das_transferencias_uniao: esp && uniao ? pct(esp.value, uniao.value) : null,
    pct_da_receita: esp && rec ? pct(esp.value, rec.value) : null,
    by_area: byArea.map((a) => ({ ...a, pct: pct(a.value, total) })),
    detalhado_disponivel: byArea.length > 0,
    pendente: byArea.length > 0 ? null : "portal_transparencia",
  };
}

/** SUBSÍDIOS: despesa realizada ≠ receita renunciada (pedido §12). */
function buildSubsidies(obs) {
  const latest = latestByKey(obs);
  const pick = (k) => latest.get(k) || null;
  return {
    despesa_realizada: {
      subvencoes_economicas: pick("spend.subsidios_empresas"),
      subvencoes_sociais: pick("spend.subsidios_cultura"),
    },
    receita_renunciada: { value: null, reason: "sem_fonte_nacional", source: SOURCES.ldo_municipal.name },
  };
}

/** Uma regra ativa nova é válida? (Admin muda limite pela API.) */
function validateRule(key, body) {
  const ind = INDICATOR_BY_KEY[key];
  if (!ind) return { error: "Indicador desconhecido." };
  if (!ind.direction || ind.direction === "none") return { error: "Este indicador é descritivo e não tem cor." };
  const green = Number(body?.green);
  const yellow = Number(body?.yellow);
  if (!Number.isFinite(green) || !Number.isFinite(yellow)) return { error: "Informe os limites verde e amarelo." };
  if (ind.direction === "higher" && !(green >= yellow)) return { error: "Para 'maior é melhor', verde precisa ser ≥ amarelo." };
  if (ind.direction === "lower" && !(green <= yellow)) return { error: "Para 'menor é melhor', verde precisa ser ≤ amarelo." };
  return { green, yellow };
}

module.exports = {
  COLORS,
  pct,
  classify,
  areaColor,
  overallColor,
  latestByKey,
  crossDerive,
  buildStatus,
  buildSpending,
  buildAmendments,
  validateRule,
};
