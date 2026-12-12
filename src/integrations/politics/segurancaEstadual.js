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
// Só entra ano com os 12 meses publicados.

const STATES = Object.freeze(["SP", "RJ"]);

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

function toObservations(year, byCod, ref) {
  const out = [];
  for (const [cod, v] of byCod) {
    out.push({ cod, key: "seg.roubos_n", year, value: v.roubos, source_ref: ref });
    out.push({ cod, key: "seg.furtos_n", year, value: v.furtos, source_ref: ref });
  }
  return out;
}

module.exports = { STATES, SP_BASE, SP_URL, SP_ALIAS, RJ_URL, parseSp, parseRj, toObservations };
