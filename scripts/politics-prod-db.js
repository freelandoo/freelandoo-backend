// scripts/politics-prod-db.js
// Banco para os importadores LOCAIS da Política (DATASUS, INEP…): com --prod,
// pega a DATABASE_PUBLIC_URL do Postgres no Railway com o token do cofre (sem
// imprimir nada dele); sem --prod, o .env local. A trava de produção vale igual.

const fs = require("fs");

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

/** Configura process.env e devolve o pool (require tardio: o pool lê o env ao carregar). */
async function openPool(argv = process.argv) {
  if (argv.includes("--prod")) {
    process.env.DATABASE_URL = await prodDatabaseUrl();
    process.env.DATABASE_SSL = "true";
    process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = "false";
  } else {
    require("dotenv").config();
  }
  require("../src/databases/prodGuard").assertDbAllowed(process.env.DATABASE_URL, { label: "DATABASE_URL" });
  return require("../src/databases");
}

/** Recalcula o retrato do ranking das cidades dadas (o varredor faria 200 por tique). */
async function recomputeStatus(pool, cods) {
  const PoliticsStorage = require("../src/storages/PoliticsStorage");
  const { buildStatus } = require("../src/utils/politicsStatus");
  const rules = await PoliticsStorage.activeRules(pool);
  const sig = Object.keys(rules).sort().map((k) => `${k}:${rules[k].version}`).join(",");
  let done = 0;
  for (const cod of cods) {
    const status = buildStatus({ observations: await PoliticsStorage.observationsOf(pool, cod), rules });
    await PoliticsStorage.saveStatus(pool, cod, { color: status.overall.color, counts: status.overall.counts, signature: sig });
    if (++done % 1000 === 0) console.log(`retratos: ${done}/${cods.length}`);
  }
  return done;
}

module.exports = { openPool, recomputeStatus };
