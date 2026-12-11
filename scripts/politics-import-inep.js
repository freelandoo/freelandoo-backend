#!/usr/bin/env node
// scripts/politics-import-inep.js
// IDEB (anos iniciais e finais) e taxa de abandono do INEP → observatório da
// Política. Roda LOCAL com as planilhas .xlsx já baixadas e descompactadas
// (links em src/integrations/politics/inep.js).
//
//   node scripts/politics-import-inep.js --ai <xlsx> --af <xlsx> --rend <xlsx> [--dry] [--prod]

const fs = require("fs");
const { readXlsx } = require("../src/integrations/politics/xlsx");
const inep = require("../src/integrations/politics/inep");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const args = process.argv.slice(2);
const opt = (k) => (args.indexOf(k) >= 0 ? args[args.indexOf(k) + 1] : null);

async function main() {
  const rows = [];
  const load = (file, fn, label) => {
    if (!file) return;
    const obs = fn(readXlsx(fs.readFileSync(file)));
    const vals = obs.map((o) => o.value).sort((a, b) => a - b);
    const med = vals.length ? vals[Math.floor(vals.length / 2)] : null;
    console.log(`${label}: ${obs.length} cidades, ano ${obs[0]?.year}, mediana ${med}, mín ${vals[0]}, máx ${vals[vals.length - 1]}`);
    rows.push(...obs);
  };
  load(opt("--ai"), (r) => inep.parseIdeb(r, "ai"), "IDEB anos iniciais");
  load(opt("--af"), (r) => inep.parseIdeb(r, "af"), "IDEB anos finais");
  load(opt("--rend"), inep.parseAbandono, "Abandono (fundamental, rede pública)");
  if (!rows.length) {
    console.error("uso: --ai <xlsx> --af <xlsx> --rend <xlsx> [--dry] [--prod]");
    process.exit(2);
  }
  if (args.includes("--dry")) return;

  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    const n = await PoliticsStorage.upsertObservations(pool, rows, "inep_ideb");
    console.log(`${n} observações gravadas`);
    const cods = [...new Set(rows.map((r) => r.cod))];
    console.log(`retratos: ${await recomputeStatus(pool, cods)} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
