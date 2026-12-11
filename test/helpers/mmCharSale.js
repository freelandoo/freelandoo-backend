// Tabelas da venda de personagens em R$ (migs 700/703/704) para as suítes do Meu Mundo que só aplicam
// as migrations *_meu_mundo*: desde a A7, descongelar/misturar/anunciar leem a trava de garantia
// (tb_mm_char_order + tb_escrow_hold). Chamar DEPOIS do laço das migrations do Meu Mundo. Idempotente.
const fs = require("node:fs");
const path = require("node:path");

const FILES = ["700_pagamentos_seller_account_escrow.sql", "703_mm_char_sale_checkout.sql", "704_mm_char_sale_warranty.sql"];

async function charSaleTables(pool) {
  const dir = path.join(__dirname, "../../src/databases/migrations");
  for (const f of FILES) await pool.query(fs.readFileSync(path.join(dir, f), "utf8"));
}

module.exports = { charSaleTables, FILES };
