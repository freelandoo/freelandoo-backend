#!/usr/bin/env node
// Meu Mundo: ZERA o progresso de TODAS as contas (administradores incluídos), pedido do Alex em 07/12/2026.
//
// O que zera: toda tabela `public.tb_mm_*` (classe, personagens, nível, idade, moedas, itens, equipamento,
// fragmentos, convocações, casa e bairro, missões, Domínios, néctar, placar, Hall, correio, recibos…).
// O que fica: `tb_mm_statue_config` (regra da estátua, configuração do admin). O resto da Freelandoo
// (perfis, feed, comunidades, pagamentos) não é tocado: o TRUNCATE vai SEM cascade, então se alguma
// tabela de fora apontar para o jogo o Postgres recusa e nada acontece.
// Bairros, lotes e casas são recriados pelo próprio jogo quando alguém entra (MeuMundoStorage).
//
// Uso (no freelandoo-backend):
//   node scripts/mm-reset-all.js [--prod]                                   só lê: tabelas e linhas
//   node scripts/mm-reset-all.js [--prod] --apply --confirm ZERAR-MEU-MUNDO   cópia + zera (1 transação)
//   node scripts/mm-reset-all.js [--prod] --restore <schema> --confirm VOLTAR-MEU-MUNDO
// A cópia fica no próprio banco, no schema `mm_backup_AAAAMMDD_HHMM` (apagar à mão depois de conferido:
// DROP SCHEMA <nome> CASCADE). Banco remoto exige `--prod` (prodGuard).
"use strict";

require("dotenv").config();

const KEEP = new Set(["tb_mm_statue_config"]);
const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : null;
};
const q = (id) => `"${String(id).replace(/"/g, '""')}"`;

async function gameTables(db, schema = "public") {
  const r = await db.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND c.relname LIKE 'tb\\_mm\\_%'
      ORDER BY c.relname`,
    [schema],
  );
  return r.rows.map((x) => x.relname)
}

/** Tabelas de FORA do jogo que apontam para uma tabela do jogo (o TRUNCATE sem cascade recusaria). */
async function outsideRefs(db) {
  const r = await db.query(
    `SELECT src.relname AS src, dst.relname AS dst, con.conname
       FROM pg_constraint con
       JOIN pg_class src ON src.oid = con.conrelid
       JOIN pg_class dst ON dst.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = dst.relnamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'
        AND dst.relname LIKE 'tb\\_mm\\_%' AND src.relname NOT LIKE 'tb\\_mm\\_%'`,
  );
  return r.rows
}

/** Ordem de inserção: quem é apontado entra antes de quem aponta. */
async function fkOrder(db, tables) {
  const set = new Set(tables);
  const r = await db.query(
    `SELECT src.relname AS src, dst.relname AS dst FROM pg_constraint con
       JOIN pg_class src ON src.oid = con.conrelid JOIN pg_class dst ON dst.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'`,
  );
  const deps = new Map(tables.map((t) => [t, new Set()]));
  for (const { src, dst } of r.rows) if (set.has(src) && set.has(dst) && src !== dst) deps.get(src).add(dst);
  const out = [];
  const seen = new Set();
  const visit = (t, path = new Set()) => {
    if (seen.has(t)) return;
    if (path.has(t)) throw new Error("ciclo de chave estrangeira em " + t);
    path.add(t);
    for (const d of deps.get(t)) visit(d, path);
    path.delete(t);
    seen.add(t);
    out.push(t);
  };
  tables.forEach((t) => visit(t));
  return out
}

async function counts(db, tables, schema = "public") {
  const out = {};
  for (const t of tables) out[t] = Number((await db.query(`SELECT COUNT(*)::bigint AS n FROM ${q(schema)}.${q(t)}`)).rows[0].n);
  return out
}

function printCounts(c, keep) {
  const rows = Object.entries(c);
  const w = Math.max(...rows.map(([t]) => t.length));
  let total = 0;
  for (const [t, n] of rows) {
    const k = keep.has(t);
    if (!k) total += n;
    console.log(`  ${t.padEnd(w)}  ${String(n).padStart(9)}${k ? "   (fica)" : ""}`);
  }
  console.log(`  ${"".padEnd(w, "-")}  ---------\n  ${"zera (linhas)".padEnd(w)}  ${String(total).padStart(9)}`);
}

async function main() {
  const pool = require("../src/databases");
  const apply = args.includes("--apply");
  const restore = opt("--restore");
  const confirm = opt("--confirm");
  try {
    const all = await gameTables(pool);
    const zap = all.filter((t) => !KEEP.has(t));
    const refs = await outsideRefs(pool);

    if (restore) {
      if (confirm !== "VOLTAR-MEU-MUNDO") throw new Error("para voltar a cópia: --confirm VOLTAR-MEU-MUNDO");
      if (!/^mm_backup_\d{8}_\d{4}$/.test(restore)) throw new Error("schema de cópia inválido: " + restore);
      const saved = new Set(await gameTables(pool, restore));
      if (!saved.size) throw new Error("cópia não encontrada: " + restore);
      const order = (await fkOrder(pool, zap)).filter((t) => saved.has(t));
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`TRUNCATE ${zap.map((t) => `public.${q(t)}`).join(", ")}`);
        for (const t of order) {
          const cols = (
            await c.query(
              `SELECT a.attname FROM pg_attribute a JOIN pg_class cl ON cl.oid = a.attrelid
                 JOIN pg_namespace n ON n.oid = cl.relnamespace
                WHERE n.nspname = 'public' AND cl.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped
                  AND a.attgenerated = '' ORDER BY a.attnum`,
              [t],
            )
          ).rows.map((x) => q(x.attname));
          await c.query(`INSERT INTO public.${q(t)} (${cols.join(", ")}) SELECT ${cols.join(", ")} FROM ${q(restore)}.${q(t)}`);
        }
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
      console.log("Voltou a cópia", restore);
      printCounts(await counts(pool, all), KEEP);
      return;
    }

    console.log(`Meu Mundo: ${all.length} tabelas (${zap.length} zeram, ${all.length - zap.length} ficam)`);
    printCounts(await counts(pool, all), KEEP);
    if (refs.length) {
      console.log("\nTabelas de FORA do jogo que apontam para ele (o TRUNCATE vai recusar):");
      for (const r of refs) console.log(`  ${r.src} -> ${r.dst} (${r.conname})`);
    }
    if (!apply) {
      console.log("\nSó leitura. Para zerar: --apply --confirm ZERAR-MEU-MUNDO");
      return;
    }
    if (confirm !== "ZERAR-MEU-MUNDO") throw new Error("para zerar: --apply --confirm ZERAR-MEU-MUNDO");
    if (refs.length) throw new Error("há tabela de fora apontando para o jogo; nada foi feito");

    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const backup = `mm_backup_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`CREATE SCHEMA ${q(backup)}`);
      for (const t of all) await c.query(`CREATE TABLE ${q(backup)}.${q(t)} AS TABLE public.${q(t)}`);
      await c.query(`TRUNCATE ${zap.map((t) => `public.${q(t)}`).join(", ")}`);
      if (zap.includes("tb_mm_nivea")) await c.query(`INSERT INTO public.tb_mm_nivea (id, total_ml) VALUES (1, 0)`);
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    console.log(`\nZerado. Cópia em ${backup} (voltar: --restore ${backup} --confirm VOLTAR-MEU-MUNDO).`);
    printCounts(await counts(pool, all), KEEP);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error("ERRO:", e.message);
    process.exit(1);
  });
}

module.exports = { main, gameTables, outsideRefs, fkOrder, KEEP };
