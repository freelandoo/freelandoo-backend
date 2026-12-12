#!/usr/bin/env node
// scripts/politics-import-sinisa.js
// Esgoto tratado do SINISA → observatório da Política. Roda LOCAL com a
// planilha "SINISA_ESGOTO_Indicadores_Base Municipal_<ano>.xlsx" (de dentro do
// zip anual; link em src/integrations/politics/sinisa.js).
//
//   node scripts/politics-import-sinisa.js --file <xlsx> [--dry] [--prod]

const fs = require("fs");
const { readXlsx } = require("../src/integrations/politics/xlsx");
const { parseTratamento } = require("../src/integrations/politics/sinisa");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const args = process.argv.slice(2);
const file = args.indexOf("--file") >= 0 ? args[args.indexOf("--file") + 1] : null;

async function main() {
  if (!file) {
    console.error("uso: node scripts/politics-import-sinisa.js --file <xlsx> [--dry] [--prod]");
    process.exit(2);
  }
  const rows = parseTratamento(readXlsx(fs.readFileSync(file)));
  const vals = rows.map((r) => r.value).sort((a, b) => a - b);
  console.log(`esgoto tratado ${rows[0]?.year}: ${rows.length} cidades, mediana ${vals[Math.floor(vals.length / 2)]}`);
  if (args.includes("--dry")) return;
  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    console.log(`${await PoliticsStorage.upsertObservations(pool, rows, "sinisa")} observações gravadas`);
    console.log(`retratos: ${await recomputeStatus(pool, [...new Set(rows.map((r) => r.cod))])} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
