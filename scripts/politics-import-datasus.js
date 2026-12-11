#!/usr/bin/env node
// scripts/politics-import-datasus.js
// Importa SIM (óbitos) e SINASC (nascidos vivos) do DATASUS para o observatório
// da Política: homicídios, óbitos infantis e nascidos vivos por município de
// residência, para TODAS as cidades (zero é dado). As taxas saem no cálculo
// (politicsStatus.vitalRates). Roda LOCAL: os .dbc têm 50–80 MB e o leitor
// leva ~10 s por arquivo; não cabe no varredor do servidor.
//
// Uso:
//   node scripts/politics-import-datasus.js 2022 2023 2024 --dir <pasta com DOBR/DNBR*.dbc> [--dry]
//   (produção) ... --prod      lê a DATABASE_PUBLIC_URL do Postgres no Railway
//                              com o token do cofre, sem imprimir nada dele.
// Baixar antes (oficiais fechados; o ano preliminar fica de fora):
//   ftp://ftp.datasus.gov.br/dissemin/publicos/SIM/CID10/DORES/DOBR<ano>.dbc
//   ftp://ftp.datasus.gov.br/dissemin/publicos/SINASC/1996_/Dados/DNRES/DNBR<ano>.dbc

const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);
const years = args.filter((a) => /^\d{4}$/.test(a)).map(Number);
const dirIdx = args.indexOf("--dir");
const dir = dirIdx >= 0 ? args[dirIdx + 1] : null;
const dry = args.includes("--dry");
const prod = args.includes("--prod");

const VAULT_TOKENS = "C:/Users/Alex/.segredos-dev/freelandoo-backend/env.deploy-tokens-2026-12-10";
const PROJECT_ID = "87e344ca-fc16-4670-9308-64d1c313fd55";
const ENV_ID = "e0dafe12-9654-4b60-90f3-42353fe4fba6";
const POSTGRES_SERVICE_ID = "bbc55ce6-c0cd-42df-8e44-b5a1a432724a";

async function prodDatabaseUrl() {
  const line = fs.readFileSync(VAULT_TOKENS, "utf8").split(/\r?\n/).find((l) => l.startsWith("RAILWAY_PROJECT_TOKEN="));
  if (!line) throw new Error("RAILWAY_PROJECT_TOKEN ausente no cofre");
  const token = line.slice("RAILWAY_PROJECT_TOKEN=".length).trim();
  const r = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Project-Access-Token": token, "User-Agent": "freelandoo-scripts" },
    body: JSON.stringify({
      query: `query{ variables(projectId:"${PROJECT_ID}", environmentId:"${ENV_ID}", serviceId:"${POSTGRES_SERVICE_ID}") }`,
    }),
  });
  const j = await r.json();
  const url = j?.data?.variables?.DATABASE_PUBLIC_URL;
  if (!url) throw new Error("Railway não devolveu DATABASE_PUBLIC_URL");
  return url;
}

async function main() {
  if (!years.length || !dir) {
    console.error("uso: node scripts/politics-import-datasus.js 2022 2023 2024 --dir <pasta> [--dry] [--prod]");
    process.exit(2);
  }
  if (prod) {
    process.env.DATABASE_URL = await prodDatabaseUrl();
    process.env.DATABASE_SSL = "true";
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = "false";
  } else {
    require("dotenv").config();
  }
  require("../src/databases/prodGuard").assertDbAllowed(process.env.DATABASE_URL, { label: "DATABASE_URL" });

  const datasus = require("../src/integrations/politics/datasus");

  // Agrega primeiro (sem banco): o --dry confere os totais do Brasil.
  const perYear = [];
  for (const year of years) {
    const t0 = Date.now();
    const dob = path.join(dir, `DOBR${year}.dbc`);
    const dn = path.join(dir, `DNBR${year}.dbc`);
    const deaths = datasus.aggregateDeaths(fs.readFileSync(dob));
    const births = datasus.aggregateBirths(fs.readFileSync(dn));
    let infant = 0;
    let homic = 0;
    let born = 0;
    for (const v of deaths.byCity.values()) {
      infant += v.infant;
      homic += v.homic;
    }
    for (const v of births.byCity.values()) born += v;
    console.log(
      `${year}: óbitos lidos ${deaths.records}, nascidos ${births.records} · homicídios ${homic} · ` +
        `óbitos <1 ano ${infant} · TMI Brasil ${((infant / born) * 1000).toFixed(2)} ‰ · ${((Date.now() - t0) / 1000).toFixed(1)} s`
    );
    perYear.push({ year, deaths: deaths.byCity, births: births.byCity });
  }
  if (dry) return;

  const pool = require("../src/databases");
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  const { buildStatus } = require("../src/utils/politicsStatus");
  try {
    const cods = (await pool.query(`SELECT cod_municipio FROM public.tb_ibge_municipio`)).rows.map((r) => r.cod_municipio);
    for (const { year, deaths, births } of perYear) {
      const rows = datasus.toObservations(year, deaths, births, cods);
      const n = await PoliticsStorage.upsertObservations(pool, rows, "datasus_sim");
      await PoliticsStorage.markFetch(pool, 0, `datasus_sim_${year}`, { ok: true }).catch(() => {});
      console.log(`${year}: ${n} observações gravadas`);
    }

    // Retrato do ranking: recalcula já (o varredor faria 200 por tique).
    const rules = await PoliticsStorage.activeRules(pool);
    const sig = Object.keys(rules).sort().map((k) => `${k}:${rules[k].version}`).join(",");
    let done = 0;
    for (const cod of cods) {
      const status = buildStatus({ observations: await PoliticsStorage.observationsOf(pool, cod), rules });
      await PoliticsStorage.saveStatus(pool, cod, { color: status.overall.color, counts: status.overall.counts, signature: sig });
      if (++done % 1000 === 0) console.log(`retratos: ${done}/${cods.length}`);
    }
    console.log(`retratos: ${done} recalculados`);
  } finally {
    await pool.end?.();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
