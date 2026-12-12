// src/integrations/politics/siconfi.js
// Adaptador do Tesouro Nacional / SICONFI para o observatório (mig 475).
//
// Endpoints VERIFICADOS em 2026-11-30 (spec §0):
//   /tt/dca?an_exercicio=&no_anexo=DCA-Anexo I-C|I-D|I-E&id_ente=<ibge>
//   /tt/rgf?an_exercicio=&in_periodicidade=Q|S&nr_periodo=&co_tipo_demonstrativo=RGF
//          &no_anexo=RGF-Anexo 02&co_esfera=M&co_poder=E&id_ente=<ibge>
// Por CIDADE (não existe "todas" nesta API): é importado sob demanda e pelo
// varredor lento, nunca em rajada.
//
// `deriveFiscal` é PURO e é o coração da conta — os testes unitários prendem
// a dupla contagem (intraorçamentária fora; emenda "Pix" dentro da União,
// não somada de novo; FUNDEB separado de União e Estado).

const { SPENDING } = require("../../utils/politicsCatalog");

const BASE = "https://apidatalake.tesouro.gov.br/ords/siconfi/tt";
const TIMEOUT_MS = 60_000;

async function getItems(url, fetchImpl = fetch) {
  const items = [];
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    let body;
    try {
      const r = await fetchImpl(`${url}${offset ? `&offset=${offset}` : ""}`, {
        signal: ctrl.signal,
        headers: { Accept: "application/json" },
      });
      if (!r.ok) throw new Error(`SICONFI ${r.status}`);
      body = await r.json();
    } finally {
      clearTimeout(t);
    }
    const got = Array.isArray(body?.items) ? body.items : [];
    items.push(...got);
    if (!body?.hasMore || !got.length) break;
    offset += got.length;
  }
  return items;
}

const dcaUrl = (year, anexo, cod) =>
  `${BASE}/dca?an_exercicio=${year}&no_anexo=${encodeURIComponent(`DCA-Anexo ${anexo}`)}&id_ente=${cod}`;

// Município com menos de 50 mil habitantes pode entregar o "RGF Simplificado"
// (semestral): mesmas contas do Anexo 02, outro tipo de demonstrativo.
const rgfUrl = (year, per, n, cod, tipo = "RGF", esfera = "M") =>
  `${BASE}/rgf?an_exercicio=${year}&in_periodicidade=${per}&nr_periodo=${n}&co_tipo_demonstrativo=${encodeURIComponent(tipo)}` +
  `&no_anexo=${encodeURIComponent("RGF-Anexo 02")}&co_esfera=${esfera}&co_poder=E&id_ente=${cod}`;

const RO = (dotted) => `RO${dotted}`; // receita orçamentária (exceto intra)

/** Soma, na coluna pedida, as linhas cujo `cod_conta` está em `codes`. */
function sumCodes(items, column, codes) {
  let found = false;
  let total = 0;
  for (const i of items || []) {
    if (i.coluna !== column || !codes.includes(i.cod_conta)) continue;
    found = true;
    total += Number(i.valor) || 0;
  }
  return found ? total : null;
}

/** Despesa liquidada de uma função/subfunção (DCA I-E, pelo prefixo do rótulo). */
function sumFunction(ie, test) {
  let found = false;
  let total = 0;
  for (const i of ie || []) {
    if (i.coluna !== "Despesas Liquidadas") continue;
    const m = /^(\d{2})(?:\.(\d{3}))? - /.exec(String(i.conta || ""));
    if (!m || !test(m[1], m[2] || null)) continue;
    found = true;
    total += Number(i.valor) || 0;
  }
  return found ? total : null;
}

/**
 * Natureza da despesa (DCA I-D): só linhas EXCETO intra (`DO`), liquidadas.
 * `el:EE` soma o elemento em todo grupo/modalidade — só as linhas no nível de
 * elemento (`DOc.g.mm.ee.00.00`, mm ≠ 00), para não somar o agregado junto.
 */
function sumNature(id, test) {
  let found = false;
  let total = 0;
  for (const i of id || []) {
    if (i.coluna !== "Despesas Liquidadas") continue;
    const m = /^DO(\d)\.(\d)\.(\d{2})\.(\d{2})\.00\.00$/.exec(String(i.cod_conta || ""));
    if (!m || !test({ cat: m[1], group: m[2], mod: m[3], el: m[4] })) continue;
    found = true;
    total += Number(i.valor) || 0;
  }
  return found ? total : null;
}

function matchSpending(match, { id, ie }) {
  let any = false;
  let total = 0;
  for (const m of match) {
    const [kind, arg] = m.split(":");
    let v = null;
    if (kind === "fn") v = sumFunction(ie, (f, s) => f === arg && s === null);
    else if (kind === "sub") {
      const [f, s] = arg.split(".");
      v = sumFunction(ie, (ff, ss) => ff === f && ss === s);
    } else if (kind === "anysub") v = sumFunction(ie, (_f, s) => s === arg);
    else if (kind === "el") v = sumNature(id, (n) => n.mod !== "00" && n.el === arg);
    else if (kind === "group") {
      const [c, g] = arg.split(".");
      v = sumNature(id, (n) => n.cat === c && n.group === g && n.mod === "00" && n.el === "00");
    }
    if (v != null) {
      any = true;
      total += v;
    }
  }
  if (any) return total;
  // Anexo entregue e a conta não aparece = a prefeitura não gastou nada nela
  // (o DCA só lista conta com movimento): zero é dado. Anexo não entregue = sem dado.
  const delivered = (rows) => (rows || []).some((i) => i.coluna === "Despesas Liquidadas");
  const needsId = match.some((m) => /^(el|group):/.test(m));
  const needsIe = match.some((m) => /^(fn|sub|anysub):/.test(m));
  return (!needsId || delivered(id)) && (!needsIe || delivered(ie)) ? 0 : null;
}

/** A linha do RGF no ÚLTIMO período disponível (3º quadrimestre ou 2º semestre). */
function rgfValue(rgf, cod) {
  const pref = ["Até o 3º Quadrimestre", "Até o 2º Semestre", "Até o 2º Quadrimestre", "Até o 1º Semestre", "Até o 1º Quadrimestre"];
  for (const col of pref) {
    const row = (rgf || []).find((i) => i.cod_conta === cod && i.coluna === col);
    if (row && row.valor != null) return Number(row.valor);
  }
  return null;
}

/**
 * Tudo o que sai de UM exercício de UMA cidade. Devolve [{key, value}] só com
 * o que existe: chave sem linha na fonte simplesmente não aparece (= cinza).
 */
function deriveFiscal({ ic, id, ie, rgf }) {
  const out = [];
  const put = (key, value) => {
    if (value != null && Number.isFinite(value)) out.push({ key, value: Math.round(value * 100) / 100 });
  };
  const REC = "Receitas Brutas Realizadas";
  const receita = sumCodes(ic, REC, ["ReceitasExcetoIntraOrcamentarias"]);
  const tc = sumCodes(ic, REC, [RO("1.7.0.0.00.0.0")]);
  const tk = sumCodes(ic, REC, [RO("2.4.0.0.00.0.0")]);
  const transf = tc == null && tk == null ? null : (tc || 0) + (tk || 0);
  const uniao = sumOrNull(sumCodes(ic, REC, [RO("1.7.1.0.00.0.0")]), sumCodes(ic, REC, [RO("2.4.1.0.00.0.0")]));
  const estado = sumOrNull(sumCodes(ic, REC, [RO("1.7.2.0.00.0.0")]), sumCodes(ic, REC, [RO("2.4.2.0.00.0.0")]));
  const fundeb = sumOrNull(sumCodes(ic, REC, [RO("1.7.5.0.00.0.0")]), sumCodes(ic, REC, [RO("2.4.5.0.00.0.0")]));
  const especial = sumCodes(ic, REC, [RO("2.4.1.9.51.0.0")]);

  put("fis.receita_total", receita);
  put("fis.arrecadacao", sumCodes(ic, REC, [RO("1.1.0.0.00.0.0")]));
  put("fis.transf_total", transf);
  put("fis.transf_uniao", uniao);
  put("fis.transf_estado", estado);
  put("fis.transf_fundeb", fundeb);
  put("fis.emendas_especiais", especial);
  if (receita != null && transf != null) put("fis.receita_propria", receita - transf);
  if (receita) {
    if (transf != null) put("dep.total", (transf / receita) * 100);
    if (uniao != null) put("dep.uniao", (uniao / receita) * 100);
    if (estado != null) put("dep.estado", (estado / receita) * 100);
    if (especial != null) put("dep.emendas", (especial / receita) * 100);
  }

  const despesa = (ie || []).find((i) => i.coluna === "Despesas Liquidadas" && /^Despesas Exceto Intra/i.test(String(i.conta)));
  const despesaTotal = despesa ? Number(despesa.valor) : null;
  put("fis.despesa_total", despesaTotal);
  if (receita && despesaTotal != null) put("fis.resultado", ((receita - despesaTotal) / receita) * 100);

  put("edu.gasto", sumFunction(ie, (f, s) => f === "12" && s === null));
  put("sau.gasto", sumFunction(ie, (f, s) => f === "10" && s === null));
  put("seg.gasto", sumFunction(ie, (f, s) => f === "06" && s === null));
  put("san.gasto", sumFunction(ie, (f, s) => f === "17" && s === null));
  put("ass.gasto", sumFunction(ie, (f, s) => f === "08" && s === null));

  const grp = (c, g) => sumNature(id, (n) => n.cat === c && n.group === g && n.mod === "00" && n.el === "00");
  const pessoal = grp("3", "1");
  const juros = grp("3", "2");
  const amort = grp("4", "6");
  const invest = grp("4", "4");
  if (receita && invest != null) put("fis.investimento_pct", (invest / receita) * 100);
  if (receita && pessoal != null) put("fis.obrigatorias_pct", ((pessoal + (juros || 0) + (amort || 0)) / receita) * 100);

  const rcl = rgfValue(rgf, "RGF2ReceitaCorrenteLiquida");
  if (rcl && pessoal != null) put("fis.pessoal_rcl", (pessoal / rcl) * 100);
  put("fis.dcl_rcl", rgfValue(rgf, "PercentualDaDCLSobreARCL"));

  for (const s of SPENDING) if (s.match) put(s.key, matchSpending(s.match, { id, ie }));
  return out;
}

function sumOrNull(a, b) {
  return a == null && b == null ? null : (a || 0) + (b || 0);
}

/**
 * Busca o exercício mais recente entregue (tenta do ano passado para trás) e
 * devolve as observações. `null` = a cidade não entregou nada nos anos tentados.
 */
async function fetchCity(cod, { now = new Date(), fetchImpl, yearsBack = 3 } = {}) {
  const first = now.getUTCFullYear() - 1;
  for (let year = first; year > first - yearsBack; year--) {
    const ic = await getItems(dcaUrl(year, "I-C", cod), fetchImpl);
    if (!ic.length) continue;
    const [id, ie] = await Promise.all([
      getItems(dcaUrl(year, "I-D", cod), fetchImpl),
      getItems(dcaUrl(year, "I-E", cod), fetchImpl),
    ]);
    let rgf = await getItems(rgfUrl(year, "Q", 3, cod), fetchImpl);
    if (!rgf.length) rgf = await getItems(rgfUrl(year, "S", 2, cod), fetchImpl);
    if (!rgf.length) rgf = await getItems(rgfUrl(year, "S", 2, cod, "RGF Simplificado"), fetchImpl);
    const ref = dcaUrl(year, "I-C", cod);
    return { year, observations: deriveFiscal({ ic, id, ie, rgf }).map((o) => ({ ...o, year, source_ref: ref })) };
  }
  return null;
}

/**
 * Simulador (A11): o mesmo exercício para um ESTADO (código IBGE da UF) ou
 * para a UNIÃO (1), do SICONFI do próprio ente — nunca a soma de municípios.
 * RGF com co_esfera E (estado/DF) ou U (União). `null` = nada entregue.
 */
async function fetchEnte(cod, { now = new Date(), fetchImpl, yearsBack = 3 } = {}) {
  const esfera = Number(cod) === 1 ? "U" : "E";
  const first = now.getUTCFullYear() - 1;
  for (let year = first; year > first - yearsBack; year--) {
    const ic = await getItems(dcaUrl(year, "I-C", cod), fetchImpl);
    if (!ic.length) continue;
    const [id, ie] = await Promise.all([
      getItems(dcaUrl(year, "I-D", cod), fetchImpl),
      getItems(dcaUrl(year, "I-E", cod), fetchImpl),
    ]);
    let rgf = await getItems(rgfUrl(year, "Q", 3, cod, "RGF", esfera), fetchImpl);
    if (!rgf.length) rgf = await getItems(rgfUrl(year, "S", 2, cod, "RGF", esfera), fetchImpl);
    const ref = dcaUrl(year, "I-C", cod);
    return { year, observations: deriveFiscal({ ic, id, ie, rgf }).map((o) => ({ ...o, year, source_ref: ref })) };
  }
  return null;
}

/** Cadastro de entes do SICONFI: população oficial (IBGE) de cada UF e da União. */
async function fetchEntes({ fetchImpl } = {}) {
  const items = await getItems(`${BASE}/entes?`, fetchImpl);
  return items.filter((i) => ["E", "D", "U"].includes(i.esfera))
    .map((i) => ({ cod: Number(i.cod_ibge), esfera: i.esfera, nome: i.ente, populacao: i.populacao == null ? null : Number(i.populacao), year: i.exercicio ?? null }));
}

module.exports = { deriveFiscal, fetchCity, fetchEnte, fetchEntes, sumFunction, sumNature, dcaUrl, rgfUrl, BASE };
