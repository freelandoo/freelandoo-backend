// Tabelas que o fechamento do mês lê desde a B9 (habitualidade do vendedor PF): a conta de recebimento do
// vendedor (mig 700, do Projeto A) e os limites/alertas (mig 745). Para as suítes que rodam no Postgres local
// (esboço) dentro de BEGIN/ROLLBACK. Idempotente; aplica só o que faltar.
const fs = require("node:fs");
const path = require("node:path");

const DIR = path.join(__dirname, "../../src/databases/migrations");

async function habitualityTables(query) {
  const has = async (t) => (await query(`SELECT to_regclass('public.${t}') AS t`)).rows[0].t;
  if (!(await has("tb_seller_account"))) await query(fs.readFileSync(path.join(DIR, "700_pagamentos_seller_account_escrow.sql"), "utf8"));
  if (!(await has("tb_fin_habituality_settings"))) await query(fs.readFileSync(path.join(DIR, "745_fin_habituality.sql"), "utf8"));
}

module.exports = { habitualityTables };
