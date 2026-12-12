#!/usr/bin/env node
// scripts/politics-import-inep-censo.js
// Censo Escolar (microdados por escola) + população 0–3 anos (Censo 2022) →
// observatório da Política: cobertura de creche e investimento por aluno.
// Roda LOCAL com o CSV extraído do zip anual do INEP (link em
// src/integrations/politics/inepCenso.js).
//
//   node scripts/politics-import-inep-censo.js --file <microdados_ed_basica_AAAA.csv> [--dry] [--prod]

const fs = require("fs");
const readline = require("readline");
const censo = require("../src/integrations/politics/inepCenso");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const args = process.argv.slice(2);
const file = args.indexOf("--file") >= 0 ? args[args.indexOf("--file") + 1] : null;

async function readLines(path) {
  const out = [];
  const rl = readline.createInterface({ input: fs.createReadStream(path, { encoding: "latin1" }), crlfDelay: Infinity });
  for await (const l of rl) out.push(l);
  return out;
}

async function main() {
  if (!file) {
    console.error("uso: node scripts/politics-import-inep-censo.js --file <csv> [--dry] [--prod]");
    process.exit(2);
  }
  const agg = censo.aggregateSchools(await readLines(file));
  const rows = censo.toObservations(agg);
  const r = await fetch(censo.POP03_URL, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`SIDRA ${r.status}`);
  const pop = censo.parsePop03(await r.json());
  let cre = 0, kids = 0;
  for (const o of rows) if (o.key === "edu.creche_matriculas") cre += o.value;
  for (const o of pop) kids += o.value;
  console.log(`Censo Escolar ${agg.year}: ${agg.byCity.size} cidades, ${cre} matrículas em creche; 0–3 anos (2022): ${pop.length} cidades, ${kids} crianças → Brasil ${(cre / kids * 100).toFixed(1)}%`);
  for (const c of [3550308, 2304400]) {
    const a = agg.byCity.get(c);
    const p = pop.find((o) => o.cod === c);
    console.log(`  ${c}: creche ${a?.creche} ÷ ${p?.value} = ${p ? ((a.creche / p.value) * 100).toFixed(1) : "-"}%; rede municipal ${a?.municipal}`);
  }
  if (args.includes("--dry")) return;
  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    console.log(`${await PoliticsStorage.upsertObservations(pool, rows, "inep_censo")} observações do Censo Escolar gravadas`);
    console.log(`${await PoliticsStorage.upsertObservations(pool, pop, "ibge_sidra")} observações de população 0–3 gravadas`);
    const cods = [...new Set([...rows, ...pop].map((o) => o.cod))];
    console.log(`retratos: ${await recomputeStatus(pool, cods)} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
