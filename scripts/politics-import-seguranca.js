#!/usr/bin/env node
// scripts/politics-import-seguranca.js
// Roubos e furtos por município dos estados que publicam em formato aberto
// (SP, RJ, MG, BA; ver src/integrations/politics/segurancaEstadual.js) →
// observatório da Política. Ficam FORA da nota; a taxa por 100 mil sai no
// crossDerive. SP, RJ e BA baixam direto da fonte; MG vem de um resumo lido no
// navegador (o portal de MG recusa cliente automático).
//
//   node scripts/politics-import-seguranca.js 2025 [--uf SP,RJ,MG,BA] [--mg-resumo <csv>] [--ba-file <xlsx>] [--dry] [--prod]

const fs = require("fs");
const seg = require("../src/integrations/politics/segurancaEstadual");
const { readXlsx } = require("../src/integrations/politics/xlsx");
const { normCity } = require("../src/integrations/politics/transparencia");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const args = process.argv.slice(2);
const year = Number(args.find((a) => /^\d{4}$/.test(a)));
const opt = (n) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : null);
const ufs = (opt("--uf") || seg.STATES.join(",")).split(",");
const UA = { "User-Agent": "Mozilla/5.0 (observatorio-politica)", Accept: "application/json" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: UA });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await sleep(1500 * i);
    }
  }
}

/** SP: município a município pela API da SSP, casando o nome com o IBGE. */
async function fetchSp(ibgeIndex) {
  const muns = (await getJson(`${seg.SP_BASE}/Municipios/RecuperaMunicipios`)).data;
  const out = new Map();
  const miss = [];
  let incompletos = 0;
  for (const m of muns) {
    const cod = ibgeIndex.get(`SP|${normCity(seg.SP_ALIAS[m.nome] || m.nome)}`);
    if (!cod) {
      miss.push(m.nome);
      continue;
    }
    const v = seg.parseSp(await getJson(seg.SP_URL(year, m.idMunicipio)));
    if (v) out.set(cod, v);
    else incompletos++;
    await sleep(150);
  }
  console.log(`SP: ${muns.length} municípios na SSP, ${out.size} com o ano completo, ${incompletos} incompletos, sem casar no IBGE: ${miss.join(", ") || "nenhum"}`);
  return out;
}

async function fetchRj() {
  const r = await fetch(seg.RJ_URL, { headers: { "User-Agent": UA["User-Agent"], Accept: "text/csv,*/*" } });
  if (!r.ok) throw new Error(`ISP ${r.status}`);
  const text = new TextDecoder("latin1").decode(await r.arrayBuffer());
  const out = seg.parseRj(text, year);
  console.log(`RJ: ${out.size} municípios com o ano completo`);
  return out;
}

/** Map cod6 → cod7 de um estado (as fontes de MG e BA usam 6 dígitos). */
function byCod7(byCod6, cods) {
  const m = new Map(cods.map((c) => [String(c).slice(0, 6), c]));
  const out = new Map();
  for (const [c6, v] of byCod6) if (m.has(c6)) out.set(m.get(c6), v);
  return out;
}

async function fetchBa() {
  let buf;
  if (opt("--ba-file")) buf = fs.readFileSync(opt("--ba-file"));
  else {
    if (year !== 2025) throw new Error("BA: passe --ba-file com o xlsx do ano (o link muda a cada publicação)");
    const r = await fetch(seg.BA_URL_2025);
    if (!r.ok) throw new Error(`SSP-BA ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
  }
  const { year: y, byCod6 } = seg.parseBa(readXlsx(buf));
  if (y !== year) throw new Error(`BA: a planilha é de ${y}, não de ${year}`);
  return byCod6;
}

async function main() {
  if (!year) {
    console.error("uso: node scripts/politics-import-seguranca.js <ano> [--uf SP,RJ] [--dry] [--prod]");
    process.exit(2);
  }
  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    const index = await PoliticsStorage.ibgeIndex(pool);
    const rows = [];
    if (ufs.includes("SP")) {
      const sp = await fetchSp(index);
      console.log("  São Paulo:", sp.get(3550308));
      rows.push(...seg.toObservations(year, sp, `${seg.SP_BASE}/OcorrenciasMensais (SSP-SP, dados mensais ${year})`));
    }
    if (ufs.includes("RJ")) {
      const rj = await fetchRj();
      console.log("  Rio de Janeiro:", rj.get(3304557));
      rows.push(...seg.toObservations(year, rj, seg.RJ_URL));
    }
    const cods = (await pool.query(`SELECT cod_municipio FROM public.tb_ibge_municipio`)).rows.map((r) => r.cod_municipio);
    if (ufs.includes("MG")) {
      if (!opt("--mg-resumo")) throw new Error("MG: passe --mg-resumo <cod6;roubos;furtos> (lido no navegador em dados.mg.gov.br)");
      const mg = byCod7(seg.parseMgResumo(fs.readFileSync(opt("--mg-resumo"), "utf8")), cods);
      console.log(`MG: ${mg.size} municípios; Belo Horizonte:`, mg.get(3106200));
      rows.push(...seg.toObservations(year, mg, `https://dados.mg.gov.br/dataset/crimes-violentos + sejusp_furto_consumado (${year})`));
    }
    if (ufs.includes("BA")) {
      const ba = byCod7(await fetchBa(), cods);
      console.log(`BA: ${ba.size} municípios; Salvador:`, ba.get(2927408));
      rows.push(...seg.toObservations(year, ba, seg.BA_URL_2025));
    }
    if (args.includes("--dry")) return;
    const furtos = rows.filter((o) => o.key === "seg.furtos_n");
    const roubos = rows.filter((o) => o.key !== "seg.furtos_n");
    console.log(`${await PoliticsStorage.upsertObservations(pool, roubos, "seguranca_estadual")} + ${await PoliticsStorage.upsertObservations(pool, furtos, "seguranca_estadual_furtos")} observações gravadas`);
    console.log(`retratos: ${await recomputeStatus(pool, [...new Set(rows.map((o) => o.cod))])} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
