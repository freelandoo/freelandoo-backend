#!/usr/bin/env node
// scripts/politics-import-seguranca.js
// Roubos e furtos por município dos estados que publicam em formato aberto
// (hoje SP e RJ; ver src/integrations/politics/segurancaEstadual.js) →
// observatório da Política. Ficam FORA da nota; a taxa por 100 mil sai no
// crossDerive. Baixa tudo direto das fontes (sem arquivo local).
//
//   node scripts/politics-import-seguranca.js 2025 [--uf SP,RJ] [--dry] [--prod]

const seg = require("../src/integrations/politics/segurancaEstadual");
const { normCity } = require("../src/integrations/politics/transparencia");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const args = process.argv.slice(2);
const year = Number(args.find((a) => /^\d{4}$/.test(a)));
const ufs = (args.indexOf("--uf") >= 0 ? args[args.indexOf("--uf") + 1] : seg.STATES.join(",")).split(",");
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
    if (args.includes("--dry")) return;
    console.log(`${await PoliticsStorage.upsertObservations(pool, rows, "seguranca_estadual")} observações gravadas`);
    console.log(`retratos: ${await recomputeStatus(pool, [...new Set(rows.map((o) => o.cod))])} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
