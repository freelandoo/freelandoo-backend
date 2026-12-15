#!/usr/bin/env node
// Prepara as contas do teste de carga no banco LOCAL: põe a senha de teste
// (LOADTEST_SENHA, padrão "carga-local-123") nos usuários SINTÉTICOS da F5
// (e-mail terminado em @f5.sintetico) e grava loadtest/data/usuarios.json.
//
//   DATABASE_URL=postgres://postgres@127.0.0.1:55432/freelandoo_dev node loadtest/seed/preparar-usuarios.js 2000
//
// Recusa qualquer banco que não seja localhost. Não toca conta real.
"use strict";
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
const bcrypt = require("bcrypt");

const url = process.env.DATABASE_URL || "";
const host = (() => {
  try { return new URL(url).hostname; } catch { return ""; }
})();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.error(`Recusado: DATABASE_URL precisa ser local (host atual: "${host || "vazio"}").`);
  process.exit(1);
}

const N = Math.max(1, Math.min(50000, Number(process.argv[2] || 2000)));
const SENHA = process.env.LOADTEST_SENHA || "carga-local-123";

(async () => {
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const hash = await bcrypt.hash(SENHA, 10);
    const r = await db.query(
      `UPDATE tb_user SET senha = $1, ativo = true
        WHERE id_user IN (
          SELECT id_user FROM tb_user WHERE email LIKE '%@f5.sintetico' ORDER BY id_user LIMIT $2)
        RETURNING email`,
      [hash, N],
    );
    const out = path.join(__dirname, "..", "data", "usuarios.json");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(r.rows.map((x) => ({ email: x.email }))));
    console.log(`${r.rowCount} contas sintéticas prontas → ${path.relative(process.cwd(), out)}`);
    if (!r.rowCount) console.log("Nenhum usuário @f5.sintetico: rodar os seeds de docs/auditoria-global/f5/ antes.");
  } finally {
    await db.end();
  }
})().catch((e) => {
  console.error("falhou:", e.message);
  process.exit(1);
});
