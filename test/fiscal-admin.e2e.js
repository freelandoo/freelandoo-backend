// test/fiscal-admin.e2e.js
//
// Painel admin fiscal — configuração (Projeto B, B3). Chama as rotas REAIS de
// /admin/fiscal pelo HTTP (JWT de sessão + trava de papel de verdade) contra o
// Postgres local.
//
// ⚠️ SEM COMMIT: o pool do app é desviado para UM cliente que abriu BEGIN; as
// transações do serviço viram SAVEPOINTs e tudo termina em ROLLBACK. Se as migs
// 740/741 ainda não rodaram no banco apontado, o SQL delas é aplicado dentro
// da transação.
require("dotenv").config({ quiet: true });
const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const express = require("express");
const pool = require("../src/databases");

const dbUrl = process.env.DATABASE_URL || "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL precisa apontar para o Postgres LOCAL.");
  process.exit(2);
}

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  if (cond === true) { pass++; console.log("  ok   " + label); }
  else { fail++; console.error("  FAIL " + label + (extra !== undefined ? " :: " + JSON.stringify(extra) : "")); }
}

(async () => {
  const client = await pool.connect();
  const rawQuery = client.query.bind(client);
  const origQuery = pool.query.bind(pool);
  const origConnect = pool.connect.bind(pool);

  // Fila única: as consultas do app nunca se intercalam no cliente da transação.
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  let sp = 0;
  const guarded = (sql, params) => serial(async () => {
    const name = `q${++sp}`;
    await rawQuery(`SAVEPOINT ${name}`);
    try {
      const r = await rawQuery(sql, params);
      await rawQuery(`RELEASE SAVEPOINT ${name}`);
      return r;
    } catch (err) {
      await rawQuery(`ROLLBACK TO SAVEPOINT ${name}`);
      throw err;
    }
  });

  let server;
  try {
    await rawQuery("BEGIN");
    const { rows: has } = await rawQuery("SELECT to_regclass('public.tb_fin_ledger') AS t");
    if (!has[0].t) {
      await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/740_payment_route_tax_ledger.sql"), "utf8"));
      console.log("  (mig 740 aplicada dentro da transação)");
    }
    const { rows: typ } = await rawQuery(
      "SELECT data_type FROM information_schema.columns WHERE table_name='tb_payment_route' AND column_name='updated_by'");
    if (typ[0].data_type !== "uuid") {
      await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/741_fin_ledger_user_uuid.sql"), "utf8"));
      console.log("  (mig 741 aplicada dentro da transação)");
    }

    // Desvio do pool do app para a transação.
    // B11: a fila de NFS-e e as categorias usam as colunas da 747 (idempotente).
    await rawQuery(fs.readFileSync(path.join(__dirname, "../src/databases/migrations/747_fin_nfse_emission.sql"), "utf8"));
    pool.query = guarded;
    pool.connect = async () => {
      let n = 0;
      return {
        query: (sql, params) => {
          const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
          // Fora do SAVEPOINT por consulta: soltar o qN soltaria o txN junto.
          if (s === "BEGIN") return serial(() => rawQuery(`SAVEPOINT tx${++n}`));
          if (s === "COMMIT") return serial(() => rawQuery(`RELEASE SAVEPOINT tx${n}`));
          if (s === "ROLLBACK") return serial(() => rawQuery(`ROLLBACK TO SAVEPOINT tx${n}`));
          return guarded(sql, params);
        },
        release: () => {},
      };
    };

    // Administrador = um usuário com o papel ativo; comum = UUID sem papel.
    const { rows: adm } = await rawQuery(
      `SELECT ur.id_user FROM tb_user_role ur JOIN tb_role r ON r.id_role = ur.id_role
        WHERE r.desc_role = 'Administrator' AND ur.is_active AND r.is_active LIMIT 1`);
    if (!adm.length) throw new Error("nenhum Administrator no banco local");
    const adminId = adm[0].id_user;
    const { signSession } = require("../src/utils/sessionToken");
    const adminTok = signSession({ id_user: adminId, email: "admin@freelandoo.test" });
    const userTok = signSession({ id_user: crypto.randomUUID(), email: "comum@freelandoo.test" });

    const app = express();
    app.use(express.json());
    app.use("/admin/fiscal", require("../src/routes/fiscalAdmin.routes"));
    app.use((err, req, res, _next) => res.status(500).json({ error: "internal", message: err.message }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}/admin/fiscal`;
    const call = async (method, p, body, tok = adminTok) => {
      const res = await fetch(base + p, {
        method,
        headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => null);
      await serial(async () => {}); // espera a trilha de auditoria (res.finish)
      return { status: res.status, body: json };
    };

    // Porta ───────────────────────────────────────────────────────────────
    check("sem login → 401", (await call("GET", "/", undefined, null)).status === 401);
    check("conta comum → 403", (await call("GET", "/", undefined, userTok)).status === 403);
    check("conta comum não troca rota → 403",
      (await call("PUT", "/routes/booking_deposit", { platform_fee_percent: 9 }, userTok)).status === 403);

    // Visão geral ─────────────────────────────────────────────────────────
    const ov = await call("GET", "/");
    check("GET / → 200", ov.status === 200, ov.status);
    check("26 rotas, 8 categorias, ≥1 perfil", ov.body.routes.length === 26 && ov.body.streams.length >= 8 && ov.body.profiles.length >= 1,
      [ov.body.routes.length, ov.body.streams.length, ov.body.profiles.length]);
    check("rotas marcam receita própria (14)", ov.body.routes.filter((r) => r.own_revenue).length === 14);
    check("categoria lista os fluxos dela", ov.body.streams.find((s) => s.revenue_stream === "ADS").flows.includes("ads_impulso"));
    check("prévia da alíquota sem erro", ov.body.preview && !ov.body.preview.error && ov.body.preview.rate > 0, ov.body.preview);

    // Categorias ──────────────────────────────────────────────────────────
    const st = await call("PUT", "/streams/ADS", { lc116_item: "17.25", cnae: "7319-0/02", simples_anexo: "III", needs_accountant: false, nfse_service_code: "172501" });
    check("categoria editada (LC 116, CNAE, anexo, confirmada pelo contador)",
      st.status === 200 && st.body.stream.cnae === "7319-0/02" && st.body.stream.needs_accountant === false && st.body.stream.nfse_service_code === "172501", st.body);
    check("anexo inválido → 400", (await call("PUT", "/streams/ADS", { simples_anexo: "VI" })).status === 400);
    check("item LC 116 mal escrito → 400", (await call("PUT", "/streams/ADS", { lc116_item: "1725" })).status === 400);
    check("categoria inexistente → 404", (await call("PUT", "/streams/NAO_EXISTE", { cnae: "6319-4/00" })).status === 404);
    check("corpo vazio → 400", (await call("PUT", "/streams/ADS", {})).status === 400);

    // Folha do mês (Fator R) ─────────────────────────────────────────────
    const { brDate } = require("../src/services/tax/TaxEngine");
    const today = brDate(new Date());
    const months = require("../src/services/tax/TaxEngine").previous12Months(today);
    for (const ym of months) {
      const r = await call("PUT", `/months/${ym}`, { payroll_cents: 300000, revenue_cents_declared: 1000000 });
      if (r.status !== 200) { check(`folha ${ym}`, false, r.body); break; }
    }
    const last = await call("PUT", `/months/${months[11]}`, { payroll_cents: 300000, revenue_cents_declared: 1000000 });
    check("folha lançada devolve a prévia com Fator R 30% → anexo III",
      last.status === 200 && Math.abs(last.body.preview.fatorR - 0.3) < 1e-9 && last.body.preview.anexoApplied === "III", last.body.preview);
    const low = await call("PUT", `/months/${months[11]}`, { payroll_cents: 0, revenue_cents_declared: 10000000 });
    check("folha zerada num mês de receita alta derruba o Fator R abaixo de 28% → anexo V",
      low.status === 200 && low.body.preview.fatorR < 0.28 && low.body.preview.anexoApplied === "V", low.body.preview);
    const nul = await call("PUT", `/months/${months[11]}`, { payroll_cents: 0, revenue_cents_declared: null });
    check("receita declarada vazia volta a NULL (o motor usa o livro)",
      nul.status === 200 && nul.body.month.revenue_cents_declared === null, nul.body.month);
    check("mês inválido → 400", (await call("PUT", "/months/202613", { payroll_cents: 1 })).status === 400);
    check("folha negativa → 400", (await call("PUT", `/months/${months[11]}`, { payroll_cents: -5 })).status === 400);
    check("folha fracionada → 400", (await call("PUT", `/months/${months[11]}`, { payroll_cents: 10.5 })).status === 400);

    // Perfil tributário ───────────────────────────────────────────────────
    const { rows: before } = await rawQuery("SELECT id_tax_profile, valid_from::text vf, valid_to FROM tb_tax_profile WHERE valid_to IS NULL");
    const tomorrow = new Date(today + "T12:00:00Z"); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tIso = tomorrow.toISOString().slice(0, 10);
    check("perfil retroativo → 400", (await call("POST", "/profiles", { regime: "SIMPLES_NACIONAL", valid_from: "2026-01-02" })).status === 400);
    check("fora do Simples sem alíquota manual → 400",
      (await call("POST", "/profiles", { regime: "LUCRO_PRESUMIDO", valid_from: tIso })).status === 400);
    check("manual sem alíquota → 400",
      (await call("POST", "/profiles", { regime: "SIMPLES_NACIONAL", valid_from: tIso, rate_source: "MANUAL" })).status === 400);
    const op = await call("POST", "/profiles", { regime: "SIMPLES_NACIONAL", valid_from: tIso, rate_source: "MANUAL", rate_override: 0.0712, note: "contador mandou travar" });
    check("perfil novo aberto (201) e o vigente fechado na véspera",
      op.status === 201 && op.body.profile.valid_from === tIso && op.body.closed && op.body.closed.valid_to === today, op.body);
    const { rows: old } = await rawQuery("SELECT regime, valid_from::text vf, rate_source FROM tb_tax_profile WHERE id_tax_profile = $1", [before[0].id_tax_profile]);
    check("perfil antigo só ganhou a data de fim (resto intacto)", old[0].vf === before[0].vf && old[0].rate_source === "SIMPLES_EFFECTIVE");
    check("abrir de novo na mesma data → 409",
      (await call("POST", "/profiles", { regime: "SIMPLES_NACIONAL", valid_from: tIso })).status === 409);
    const { resolveRate } = require("../src/services/tax/TaxEngine");
    const rNew = await resolveRate({ query: guarded }, { date: tIso + "T15:00:00Z", revenueStream: "ADS" });
    check("o motor usa o perfil novo a partir da vigência (7,12% manual)", rNew.rate === 0.0712 && rNew.idTaxProfile === Number(op.body.profile.id_tax_profile), rNew);
    const rOld = await resolveRate({ query: guarded }, { date: today + "T15:00:00Z", revenueStream: "ADS" });
    check("hoje continua no perfil antigo", rOld.idTaxProfile === Number(before[0].id_tax_profile), rOld);

    // Rotas ───────────────────────────────────────────────────────────────
    const PaymentRouter = require("../src/services/payments/PaymentRouter");
    const cached = await PaymentRouter.routeFor("feed_bau"); // aquece o cache
    check("cache aquecido no trilho antigo", cached.rail === "legacy_mp_holdback");
    const fee = await call("PUT", "/routes/feed_bau", { platform_fee_percent: 5, platform_fee_fixed_cents: 50, min_amount_cents: 1000, max_amount_cents: 50000 });
    check("taxa, fixo, mínimo e máximo editados",
      fee.status === 200 && fee.body.route.platform_fee_percent === 5 && fee.body.route.platform_fee_fixed_cents === 50 &&
      fee.body.route.min_amount_cents === 1000 && fee.body.route.max_amount_cents === 50000 && fee.body.route.updated_by === adminId, fee.body);
    const noConf = await call("PUT", "/routes/feed_bau", { rail: "asaas_escrow" });
    check("trocar trilho sem confirmação → 409 com de/para",
      noConf.status === 409 && noConf.body.error === "rail_change_needs_confirmation" && noConf.body.from === "legacy_mp_holdback" && noConf.body.to === "asaas_escrow", noConf.body);
    const { rows: still } = await rawQuery("SELECT rail FROM tb_payment_route WHERE flow_type='feed_bau'");
    check("sem confirmação o trilho não mudou", still[0].rail === "legacy_mp_holdback");
    check("confirmação de outro fluxo não vale → 409",
      (await call("PUT", "/routes/feed_bau", { rail: "asaas_escrow", confirm_rail_change: "store_cart" })).status === 409);
    const conf = await call("PUT", "/routes/feed_bau", { rail: "asaas_escrow", confirm_rail_change: "feed_bau" });
    check("trilho trocado com confirmação", conf.status === 200 && conf.body.route.rail === "asaas_escrow" && conf.body.railChanged?.to === "asaas_escrow", conf.body);
    const after = await PaymentRouter.routeFor("feed_bau");
    check("cache do PaymentRouter invalidado (routeFor já vê o trilho novo)", after.rail === "asaas_escrow" && after.feePercent === 5, after);
    check("receita própria não sai do mp → 400",
      (await call("PUT", "/routes/polen_purchase", { rail: "asaas_escrow", confirm_rail_change: "polen_purchase" })).status === 400);
    check("máximo abaixo do mínimo → 400", (await call("PUT", "/routes/feed_bau", { max_amount_cents: 500 })).status === 400);
    check("taxa ≥ 100% → 400", (await call("PUT", "/routes/feed_bau", { platform_fee_percent: 100 })).status === 400);
    check("trilho inexistente → 400",
      (await call("PUT", "/routes/feed_bau", { rail: "pix_direto", confirm_rail_change: "feed_bau" })).status === 400);
    const unc = await call("PUT", "/routes/feed_bau", { max_amount_cents: null });
    check("máximo vazio = sem teto", unc.status === 200 && unc.body.route.max_amount_cents === null, unc.body);
    check("fluxo sem rota → 404", (await call("PUT", "/routes/nao_existe", { min_amount_cents: 1 })).status === 404);

    const { rows: audit } = await rawQuery(
      "SELECT count(*)::int n FROM tb_admin_audit_log WHERE entity='admin_http' AND entity_id LIKE '/admin/fiscal/%' AND actor_user_id = $1", [adminId]);
    check("alterações do admin entram na trilha de auditoria", audit[0].n > 0, audit[0].n);
  } catch (err) {
    fail++;
    console.error("  ERRO", err);
  } finally {
    if (server) server.close();
    await rawQuery("ROLLBACK").catch(() => {});
    pool.query = origQuery;
    pool.connect = origConnect;
    client.release();
    await pool.end().catch(() => {});
  }
  console.log(`\nfiscal-admin: ${pass} ok, ${fail} falha(s)`);
  process.exit(fail ? 1 : 0);
})();
