#!/usr/bin/env node
// scripts/politics-import-cnes.js
// Leitos de internação do CNES (uma competência, os 27 estados) → observatório
// da Política. A taxa por mil habitantes sai no cálculo (crossDerive).
//
//   node scripts/politics-import-cnes.js 2610 --dir <pasta com LT<UF>2610.dbc> [--dry] [--prod]
// Baixar: ftp://ftp.datasus.gov.br/dissemin/publicos/CNES/200508_/Dados/LT/LT<UF><AAMM>.dbc

const fs = require("fs");
const path = require("path");
const cnes = require("../src/integrations/politics/cnes");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const UFS = "AC AL AM AP BA CE DF ES GO MA MG MS MT PA PB PE PI PR RJ RN RO RR RS SC SE SP TO".split(" ");
const args = process.argv.slice(2);
const aamm = args.find((a) => /^\d{4}$/.test(a));
const dir = args[args.indexOf("--dir") + 1];

async function main() {
  if (!aamm || args.indexOf("--dir") < 0) {
    console.error("uso: node scripts/politics-import-cnes.js <AAMM> --dir <pasta> [--dry] [--prod]");
    process.exit(2);
  }
  const beds = new Map();
  for (const uf of UFS) cnes.aggregateBeds(fs.readFileSync(path.join(dir, `LT${uf}${aamm}.dbc`)), beds);
  let total = 0;
  for (const v of beds.values()) total += v;
  const year = 2000 + Number(aamm.slice(0, 2));
  console.log(`competência ${aamm}: ${total} leitos de internação em ${beds.size} municípios (ano ${year})`);
  if (args.includes("--dry")) return;

  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    const cods = (await pool.query(`SELECT cod_municipio FROM public.tb_ibge_municipio`)).rows.map((r) => r.cod_municipio);
    const n = await PoliticsStorage.upsertObservations(pool, cnes.toObservations(year, aamm, beds, cods), "datasus_cnes");
    console.log(`${n} observações gravadas`);
    console.log(`retratos: ${await recomputeStatus(pool, cods)} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
