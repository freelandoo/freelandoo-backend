#!/usr/bin/env node
// scripts/politics-import-caged.js
// Novo CAGED → observatório da Política: admissões e desligamentos do ano
// fechado por município. Roda LOCAL com os .7z do FTP do PDET (link em
// src/integrations/politics/caged.js) numa pasta, e o 7-Zip instalado.
// Lê CAGEDMOV<ano>MM de todos os meses do ano e TODOS os CAGEDFOR/CAGEDEXC da
// pasta (as correções de um ano chegam nos arquivos dos meses seguintes).
//
//   node scripts/politics-import-caged.js 2025 --dir <pasta> [--7z <caminho do 7z.exe>] [--dry] [--prod]

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const caged = require("../src/integrations/politics/caged");
const { openPool, recomputeStatus } = require("./politics-prod-db");

const args = process.argv.slice(2);
const year = Number(args[0]);
const opt = (n, d) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : d);
const dir = opt("--dir");
const SEVEN = opt("--7z", "C:/Program Files/7-Zip/7z.exe");

async function* linesOf7z(file) {
  const p = spawn(SEVEN, ["e", "-so", file], { stdio: ["ignore", "pipe", "ignore"] });
  p.stdout.setEncoding("utf8"); // o PDET publica em UTF-8
  const rl = readline.createInterface({ input: p.stdout, crlfDelay: Infinity });
  for await (const l of rl) yield l;
  const code = await new Promise((res) => (p.exitCode != null ? res(p.exitCode) : p.on("close", res)));
  if (code) throw new Error(`7z saiu com ${code} em ${path.basename(file)}`);
}

async function main() {
  if (!Number.isInteger(year) || !dir) {
    console.error("uso: node scripts/politics-import-caged.js <ano> --dir <pasta> [--dry] [--prod]");
    process.exit(2);
  }
  const files = fs.readdirSync(dir).filter((f) => /^CAGED(MOV|FOR|EXC)\d{6}\.7z$/i.test(f)).sort();
  const mov = files.filter((f) => new RegExp(`^CAGEDMOV${year}\\d{2}`, "i").test(f));
  if (mov.length !== 12) throw new Error(`faltam meses de ${year}: achei ${mov.length} CAGEDMOV`);
  const use = [...mov, ...files.filter((f) => /^CAGED(FOR|EXC)/i.test(f))];
  const acc = new Map();
  for (const f of use) {
    const kind = f.slice(5, 8).toUpperCase();
    const push = caged.counter(kind, year, acc);
    for await (const l of linesOf7z(path.join(dir, f))) push(l);
    process.stdout.write(`${f} `);
  }
  let adm = 0, desl = 0;
  for (const a of acc.values()) { adm += a.adm; desl += a.desl; }
  console.log(`\nCAGED ${year}: ${acc.size} cidades, ${adm} admissões, ${desl} desligamentos, saldo ${adm - desl}`);
  for (const c of ["355030", "230440"]) console.log(`  ${c}:`, acc.get(c));
  if (args.includes("--dry")) return;
  const pool = await openPool();
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  try {
    const cods = (await pool.query(`SELECT cod_municipio FROM public.tb_ibge_municipio`)).rows.map((r) => r.cod_municipio);
    console.log(`${await PoliticsStorage.upsertObservations(pool, caged.toObservations(year, acc, cods), "caged")} observações gravadas`);
    console.log(`retratos: ${await recomputeStatus(pool, cods)} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
