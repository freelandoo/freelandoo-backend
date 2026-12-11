// src/services/payments/PaymentRouter.js
//
// Por qual trilho passa o dinheiro de cada fluxo (metadata.type), e com qual
// comissão, mínimo, máximo e prazo de custódia. Fonte: tb_payment_route (mig 740).
//
// Contrato (o Projeto A usa exatamente esta forma; mudar = avisar no Progresso):
//   routeFor(flowType) → { rail, revenueStream, feePercent, feeFixedCents,
//                          minCents, maxCents, releaseDays, pricingMode }
//
// feePercent em pontos percentuais (3 = 3%). Nos trilhos `mp` e
// `legacy_mp_holdback` a taxa é referência (o fluxo legado lê a própria
// settings); em `asaas_escrow` e `mp_split` ela manda.
//
// Fluxo sem rota = erro (UNKNOWN_FLOW), nunca um trilho adivinhado.

const pool = require("../../databases");

const CACHE_MS = 30 * 1000;
let cache = null; // { at, map }

function rowToRoute(r) {
  return {
    rail: r.rail,
    revenueStream: r.revenue_stream,
    feePercent: Number(r.platform_fee_percent),
    feeFixedCents: Number(r.platform_fee_fixed_cents),
    minCents: Number(r.min_amount_cents),
    maxCents: r.max_amount_cents == null ? null : Number(r.max_amount_cents),
    releaseDays: Number(r.escrow_release_days),
    pricingMode: r.tax_pricing_mode,
  };
}

async function loadAll(client = pool) {
  const { rows } = await client.query(
    `SELECT flow_type, rail, revenue_stream, platform_fee_percent, platform_fee_fixed_cents,
            min_amount_cents, max_amount_cents, escrow_release_days, tax_pricing_mode
       FROM public.tb_payment_route`
  );
  const map = new Map();
  for (const r of rows) map.set(r.flow_type, rowToRoute(r));
  return map;
}

/**
 * @param {string} flowType
 * @param {{ client?: import('pg').PoolClient, fresh?: boolean }} [opts]
 *   client: lê dentro de uma transação (sem cache); fresh: ignora o cache.
 */
async function routeFor(flowType, opts = {}) {
  let map;
  if (opts.client) {
    map = await loadAll(opts.client);
  } else {
    if (!cache || opts.fresh || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), map: await loadAll() };
    map = cache.map;
  }
  const route = map.get(flowType);
  if (!route) {
    const err = new Error(`unknown_payment_route:${flowType}`);
    err.code = "UNKNOWN_FLOW";
    throw err;
  }
  return { ...route };
}

/** Lista todas as rotas (painel admin). */
async function listRoutes(client = pool) {
  const map = await loadAll(client);
  return [...map.entries()].map(([flowType, r]) => ({ flowType, ...r }));
}

/** O painel admin chama depois de editar uma rota. */
function invalidateCache() {
  cache = null;
}

module.exports = { routeFor, listRoutes, invalidateCache };
