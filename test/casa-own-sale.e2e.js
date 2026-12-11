// test/casa-own-sale.e2e.js
//
// A14c — Conveniência da Casa Views é VENDA PRÓPRIA (mig 713), contra Postgres de verdade.
//   rota casa_participant_order = mp / GOODS_SALE (Anexo I, sem item LC 116); a venda paga entra no livro com base
//   100% (nada de terceiro), tarifa real e anexo I; não entra na fila de NFS-e (mercadoria = NF-e); reentrega não
//   duplica; estorno total vira REFUND; rota ajustada no painel não é pisada pela mig.
//
// ⚠️ SEM COMMIT: tudo numa transação que termina em ROLLBACK.
//   npm run test:casa-own-sale
require("dotenv").config();
const crypto = require("crypto");
const pool = require("../src/databases");
const H = require("./helpers/escrowHarness");

const { st, check } = H.makeChecker();
const one = H.one;

(async () => {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await H.applyMigrations(c, ["713_casa_views_own_sale.sql"]);
    H.nestPool(c);
    const Hook = require("../src/services/finance/OwnRevenueLedgerHook");

    console.log("\n[1] rota e categoria");
    const route = await one(c, "SELECT * FROM public.tb_payment_route WHERE flow_type = 'casa_participant_order'");
    check("rota no trilho mp", route.rail === "mp", route.rail);
    check("categoria GOODS_SALE", route.revenue_stream === "GOODS_SALE", route.revenue_stream);
    const stream = await one(c, "SELECT * FROM public.tb_tax_stream WHERE revenue_stream = 'GOODS_SALE'");
    check("GOODS_SALE: Anexo I, sem item LC 116, pede contador", stream.simples_anexo === "I" && stream.lc116_item === null && stream.needs_accountant === true, stream);

    console.log("\n[2] venda paga entra no livro com base 100%");
    const buyer = await H.makeUser(c, "casa_buyer", "Comprador Casa", H.randomCpf());
    const sid = `cs_casa_${crypto.randomUUID()}`;
    const session = {
      id: sid, amount_total: 3000, payment_intent: `pi_${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000),
      customer_details: { name: "Comprador Casa" },
      metadata: { type: "casa_participant_order", user_id: buyer, product_id: crypto.randomUUID(), participant_id: crypto.randomUUID() },
    };
    const feeLookup = async () => ({ fee_cents: 30 });
    await Hook.recordOwnRevenueSale(session, { client: c, feeLookup });
    const sale = await one(c, "SELECT * FROM public.tb_fin_ledger WHERE flow_type = 'casa_participant_order' AND source_id = $1 AND entry_kind = 'SALE'", [sid]);
    check("linha SALE gravada", !!sale);
    check("trilho mp, categoria GOODS_SALE", sale.rail === "mp" && sale.revenue_stream === "GOODS_SALE", sale && [sale.rail, sale.revenue_stream]);
    check("base 100% (R$ 30,00), nada de terceiro", Number(sale.platform_gross_revenue_cents) === 3000 && Number(sale.third_party_amount_cents || 0) === 0, sale);
    check("tarifa real gravada", Number(sale.gateway_fee_cents) === 30, sale.gateway_fee_cents);
    check("anexo I aplicado", sale.anexo_applied === "I", sale.anexo_applied);
    const q = await one(c, "SELECT count(*)::int AS n FROM public.tb_fin_nfse_queue WHERE id_ledger = $1", [sale.id_ledger]);
    check("fora da fila de NFS-e (mercadoria)", q.n === 0, q);

    console.log("\n[3] reentrega não duplica; estorno vira REFUND");
    await Hook.recordOwnRevenueSale(session, { client: c, feeLookup });
    const n = await one(c, "SELECT count(*)::int AS n FROM public.tb_fin_ledger WHERE flow_type = 'casa_participant_order' AND source_id = $1", [sid]);
    check("uma linha só", n.n === 1, n);
    await Hook.recordOwnRevenueRefund({ id: `ch_${sid}`, payment_intent: session.payment_intent, amount: 3000, amount_refunded: 3000, refunded: true, metadata: session.metadata }, { client: c });
    const ref = await one(c, "SELECT * FROM public.tb_fin_ledger WHERE flow_type = 'casa_participant_order' AND entry_kind = 'REFUND' AND reverses_id_ledger = $1", [sale.id_ledger]);
    check("REFUND do valor todo", !!ref && Number(ref.platform_gross_revenue_cents) === -3000, ref);

    console.log("\n[4] rota ajustada no painel não é pisada");
    await c.query("UPDATE public.tb_payment_route SET rail = 'legacy_mp_holdback', revenue_stream = 'DIGITAL_LICENSE' WHERE flow_type = 'casa_participant_order'");
    await H.applyMigrations(c, ["713_casa_views_own_sale.sql"]);
    const kept = await one(c, "SELECT rail, revenue_stream FROM public.tb_payment_route WHERE flow_type = 'casa_participant_order'");
    check("ajuste manual mantido", kept.revenue_stream === "DIGITAL_LICENSE", kept);
  } catch (e) {
    st.fail++;
    console.error("ERRO", e);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
    await pool.end().catch(() => {});
    console.log(`\n${st.pass} ok, ${st.fail} falha(s)`);
    process.exit(st.fail ? 1 : 0);
  }
})();
