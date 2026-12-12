// src/integrations/politics/segurancaEstadual.js
// Roubos e furtos registrados, por município, das secretarias estaduais que
// publicam por município em formato aberto. Cada estado conta do seu jeito, por
// isso o número NÃO entra na nota (o indicador não tem regra) e só se compara
// cidade com cidade do mesmo estado. Estado fora de STATES = fonte pendente.
//
// SP — SSP-SP "Dados mensais" (API JSON do próprio site, sem chave):
//   https://www.ssp.sp.gov.br/v1/OcorrenciasMensais/RecuperaDadosMensaisAgrupados?ano=<A>&grupoDelito=6&tipoGrupo=MUNICÍPIO&idGrupo=<id SSP>
//   roubos = "TOTAL DE ROUBO - OUTROS" (já inclui roubo de carga) + roubo de veículo + roubo a banco
//   furtos = "FURTO - OUTROS" + furto de veículo
// RJ — ISP (Instituto de Segurança Pública), base municipal mensal (CSV ";"):
//   https://www.ispdados.rj.gov.br/Arquivos/BaseMunicipioMensal.csv
//   roubos = total_roubos, furtos = total_furtos
// MG — Sejusp no portal dados.mg.gov.br (CSV ";" por município e mês):
//   "Crimes Violentos <ano>" → natureza ROUBO CONSUMADO; "Furtos Consumados" → FURTO.
//   O portal recusa cliente automático (403): os dois CSV são lidos no NAVEGADOR
//   e somados num resumo "cod6;roubos;furtos" (só município com os 12 meses),
//   que o importador recebe por arquivo (--mg-resumo).
// BA — SSP-BA, "Outros Delitos Estado" (xlsx do ano, janeiro a dezembro):
//   a SSP-BA não publica o total de roubos nem o de furtos: roubos = soma dos
//   tipos publicados (em ônibus, a residência, a transeunte, de carga, de
//   veículo); furto só "de veículo" → furtos da BA ficam SEM fonte no estado.
// Só entra ano com os 12 meses publicados.

/** Estados com fonte aberta por município, separado por indicador. */
const STATES = Object.freeze(["SP", "RJ", "MG", "BA"]); // roubos
const FURTO_STATES = Object.freeze(["SP", "RJ", "MG"]);

const SP_BASE = "https://www.ssp.sp.gov.br/v1";
const SP_URL = (year, id) =>
  `${SP_BASE}/OcorrenciasMensais/RecuperaDadosMensaisAgrupados?ano=${year}&grupoDelito=6&tipoGrupo=${encodeURIComponent("MUNICÍPIO")}&idGrupo=${id}`;
const SP_ROUBO = new Set([30, 37, 49]); // total roubo-outros (inclui carga), veículo, banco
const SP_FURTO = new Set([21, 22]); // furto-outros, furto de veículo

const RJ_URL = "https://www.ispdados.rj.gov.br/Arquivos/BaseMunicipioMensal.csv";

/** Grafias da SSP-SP que diferem do nome oficial do IBGE. */
const SP_ALIAS = Object.freeze({
  "Florínia": "Florínea",
  "Santa Rosa do Viterbo": "Santa Rosa de Viterbo",
  "São Luís do Paraitinga": "São Luiz do Paraitinga",
});

/** Resposta da SSP-SP de UM município → { roubos, furtos } ou null (ano incompleto). */
function parseSp(json) {
  const lista = json?.data?.[0]?.listaDados;
  if (!Array.isArray(lista) || !lista.length) return null;
  let roubos = 0, furtos = 0, ok = true;
  for (const d of lista) {
    const id = Number(d?.delito?.idDelito ?? d?.idDelito);
    if (!SP_ROUBO.has(id) && !SP_FURTO.has(id)) continue;
    if (Number(d.publicado) !== 12) ok = false;
    const t = Number(d.total);
    if (!Number.isFinite(t)) ok = false;
    if (SP_ROUBO.has(id)) roubos += t;
    else furtos += t;
  }
  return ok ? { roubos, furtos } : null;
}

/** CSV do ISP → Map cod7 → { roubos, furtos } do ano (só cidade com 12 meses). */
function parseRj(text, year) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const h = lines[0].split(";").map((s) => s.replace(/"/g, "").trim());
  const c = (n) => {
    const i = h.indexOf(n);
    if (i < 0) throw new Error(`ISP: coluna ${n} ausente`);
    return i;
  };
  const cCod = c("fmun_cod"), cAno = c("ano"), cMes = c("mes"), cR = c("total_roubos"), cF = c("total_furtos");
  const acc = new Map();
  for (const l of lines.slice(1)) {
    const f = l.split(";");
    if (Number(f[cAno]) !== year) continue;
    const cod = Number(f[cCod]);
    const r = f[cR], fu = f[cF];
    if (!Number.isInteger(cod) || r === "" || fu === "") continue;
    const a = acc.get(cod) || { roubos: 0, furtos: 0, months: new Set() };
    a.roubos += Number(r);
    a.furtos += Number(fu);
    a.months.add(Number(f[cMes]));
    acc.set(cod, a);
  }
  const out = new Map();
  for (const [cod, a] of acc) if (a.months.size === 12) out.set(cod, { roubos: a.roubos, furtos: a.furtos });
  return out;
}

/** Resumo de MG ("cod6;roubos;furtos", 1ª linha cabeçalho) → Map cod6 → { roubos, furtos }. */
function parseMgResumo(text) {
  const out = new Map();
  for (const l of String(text).split(/\r?\n/).slice(1)) {
    const [cod, r, f] = l.split(";");
    if (!/^31\d{4}$/.test(cod || "") || !/^\d+$/.test(r || "") || !/^\d+$/.test(f || "")) continue;
    out.set(cod, { roubos: Number(r), furtos: Number(f) });
  }
  return out;
}

const BA_URL_2025 = "https://www.ba.gov.br/ssp/sites/site-ssp/files/2026-03/05_OUTROS_DELITOS_ESTADO_2025.xlsx";
const BA_ROUBOS = ["ROUBO EM ONIBUS", "ROUBO A RESIDÊNCIA", "ROUBO A TRANSEUNTE", "ROUBO DE CARGA", "ROUBO DE VEÍCULO"];

/** Linhas do xlsx da SSP-BA → { year, byCod6: Map cod6 → { roubos } }. */
function parseBa(rows) {
  let year = null;
  for (const r of rows.slice(0, 8)) {
    const m = /JANEIRO A DEZEMBRO DE (\d{4})/i.exec(String(r?.[0] ?? ""));
    if (m) year = Number(m[1]);
  }
  if (!year) throw new Error("SSP-BA: planilha não é de janeiro a dezembro (ano fechado)");
  const hi = rows.findIndex((r) => Array.isArray(r) && r[0] === "ID" && r[1] === "MUNICÍPIO");
  if (hi < 0) throw new Error("SSP-BA: cabeçalho ID/MUNICÍPIO não encontrado");
  const h = rows[hi].map((c) => String(c ?? "").trim().toUpperCase());
  const cols = BA_ROUBOS.map((n) => h.indexOf(n));
  if (cols.some((c) => c < 0)) throw new Error(`SSP-BA: faltam colunas de roubo (${BA_ROUBOS.filter((_, i) => cols[i] < 0).join(", ")})`);
  const byCod6 = new Map();
  for (const r of rows.slice(hi + 1)) {
    const cod = String(r?.[0] ?? "").trim();
    if (!/^29\d{4}$/.test(cod)) continue;
    const vals = cols.map((c) => r[c]);
    if (vals.some((v) => typeof v !== "number")) continue;
    byCod6.set(cod, { roubos: vals.reduce((a, b) => a + b, 0) });
  }
  return { year, byCod6 };
}

/** Observações; furtos só quando o estado publica (v.furtos numérico). */
function toObservations(year, byCod, ref) {
  const out = [];
  for (const [cod, v] of byCod) {
    if (Number.isFinite(v.roubos)) out.push({ cod, key: "seg.roubos_n", year, value: v.roubos, source_ref: ref });
    if (Number.isFinite(v.furtos)) out.push({ cod, key: "seg.furtos_n", year, value: v.furtos, source_ref: ref });
  }
  return out;
}

module.exports = { STATES, FURTO_STATES, SP_BASE, SP_URL, SP_ALIAS, RJ_URL, BA_URL_2025, BA_ROUBOS, parseSp, parseRj, parseMgResumo, parseBa, toObservations };
