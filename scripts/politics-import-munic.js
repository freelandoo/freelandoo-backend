#!/usr/bin/env node
// scripts/politics-import-munic.js
// MUNIC/IBGE (aba "Recursos humanos") → linha "Gabinetes e assessorias" do
// "Para onde vai o dinheiro?": pessoal só comissionado da prefeitura (contagem,
// não R$). Link da planilha em src/integrations/politics/munic.js.
//
//   node scripts/politics-import-munic.js 2024 --file <Base_MUNIC_2024_*.xlsx> [--dry] [--prod]

const fs = require("fs");
const { readXlsx } = require("../src/integrations/politics/xlsx");
const munic = require("../src/integrations/politics/munic");
const { openPool } = require("./politics-prod-db");

const args = process.argv.slice(2);
const year = Number(args.find((a) => /^\d{4}$/.test(a)));
const file = args.indexOf("--file") >= 0 ? args[args.indexOf("--file") + 1] : null;

async function main() {
  if (!year || !file) {
    console.error("uso: node scripts/politics-import-munic.js <ano> --file <xlsx> [--dry] [--prod]");
    process.exit(2);
  }
  const rows = munic.parseComissionados(readXlsx(fs.readFileSync(file), { sheet: munic.SHEET }), year);
  const tot = rows.reduce((a, o) => a + o.value, 0);
  console.log(`MUNIC ${year}: ${rows.length} prefeituras com resposta, ${tot} servidores só comissionados; SP = ${rows.find((o) => o.cod === 3550308)?.value}`);
  if (args.includes("--dry")) return;
  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    // Linha do "para onde vai o dinheiro": não entra na nota, então o retrato não muda.
    console.log(`${await PoliticsStorage.upsertObservations(pool, rows, "ibge_munic")} observações gravadas`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
