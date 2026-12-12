#!/usr/bin/env node
// scripts/politics-import-sih.js
// Internações do SIH/SUS (um ano de processamento, os 27 estados) →
// observatório da Política: internações evitáveis (ICSAP, %) e internações por
// doenças ligadas ao saneamento (DRSAI; a taxa por 100 mil sai no crossDerive).
//
//   node scripts/politics-import-sih.js 2025 --dir <pasta com RD<UF>25MM.dbc> [--dry] [--prod]
// Baixar: ftp://ftp.datasus.gov.br/dissemin/publicos/SIHSUS/200801_/Dados/RD<UF><AAMM>.dbc

const fs = require("fs");
const path = require("path");
const sih = require("../src/integrations/politics/sih");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const UFS = "AC AL AM AP BA CE DF ES GO MA MG MS MT PA PB PE PI PR RJ RN RO RR RS SC SE SP TO".split(" ");
const args = process.argv.slice(2);
const year = Number(args.find((a) => /^\d{4}$/.test(a)));
const dir = args.indexOf("--dir") >= 0 ? args[args.indexOf("--dir") + 1] : null;

async function main() {
  if (!year || !dir) {
    console.error("uso: node scripts/politics-import-sih.js <ano> --dir <pasta> [--dry] [--prod]");
    process.exit(2);
  }
  const yy = String(year).slice(2);
  const acc = new Map();
  for (const uf of UFS) {
    for (let m = 1; m <= 12; m++) {
      const f = path.join(dir, `RD${uf}${yy}${String(m).padStart(2, "0")}.dbc`);
      if (!fs.existsSync(f)) throw new Error(`falta ${path.basename(f)}`);
      sih.aggregate(fs.readFileSync(f), acc);
    }
    process.stdout.write(`${uf} `);
  }
  const t = { total: 0, icsap: 0, drsai: 0 };
  for (const a of acc.values()) for (const k in t) t[k] += a[k];
  console.log(`\nSIH ${year}: ${acc.size} municípios de residência, ${t.total} internações (sem partos), ICSAP ${t.icsap} (${((t.icsap / t.total) * 100).toFixed(1)}%), DRSAI ${t.drsai}`);
  for (const c of ["355030", "230440"]) console.log(`  ${c}:`, acc.get(c));
  if (args.includes("--dry")) return;

  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    const cods = (await pool.query(`SELECT cod_municipio FROM public.tb_ibge_municipio`)).rows.map((r) => r.cod_municipio);
    console.log(`${await PoliticsStorage.upsertObservations(pool, sih.toObservations(year, acc, cods), "datasus")} observações gravadas`);
    console.log(`retratos: ${await recomputeStatus(pool, cods)} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
