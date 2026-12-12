// scripts/politics-sim-lab.js — MODO LABORATÓRIO do Simulador (fatia A5).
// Relógio acelerado: roda o tique da meia-noite dia após dia num banco ISOLADO.
//
//   POLITICS_SIM_LAB=1 DATABASE_URL=postgres://…/banco_de_teste \
//     node scripts/politics-sim-lab.js 2041-02-01 28
//
// Recusa produção (NODE_ENV=production ou URL do Railway).
require("dotenv").config();

const url = process.env.DATABASE_URL || "";
if (process.env.POLITICS_SIM_LAB !== "1" || process.env.NODE_ENV === "production" || /railway|rlwy\.net/i.test(url)) {
  console.error("[lab] só com POLITICS_SIM_LAB=1, fora de produção e fora do Railway.");
  process.exit(1);
}
process.env.POLITICS_SWEEPER = "off";

(async () => {
  const [from, days = "1"] = process.argv.slice(2);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || "")) { console.error("uso: politics-sim-lab.js AAAA-MM-DD [dias]"); process.exit(1); }
  const Svc = require("../src/services/PoliticsSimulatorService");
  const pool = require("../src/databases");
  const r = await Svc.lab({ from: `${from}T12:00:00Z`, days: Number(days) });
  if (r.error) { console.error(r.error); process.exit(1); }
  for (const t of r.ticks) console.log(t.at, `avançou ${t.advanced}`, `fechou ${t.closed}`, `votou ${t.voted}`, `falhou ${t.failed}`, t.published ? "publicado" : "");
  await pool.end().catch(() => {});
})();
