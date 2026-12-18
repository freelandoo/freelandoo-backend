// src/utils/paymentFlows.js
// A lista FECHADA dos fluxos de pagamento da plataforma — a fonte única do que
// hoje viaja como `metadata.type` na sessão do Stripe.
//
// ─── POR QUE UMA LISTA, E POR QUE AQUI ──────────────────────────────────────
//
// O `metadata.type` nunca teve validação: era uma string que o service escrevia
// e o webhook lia. Funcionou porque os dois lados moram no mesmo repositório —
// mas um erro de digitação no service produzia um pagamento COBRADO que nenhum
// confirmador reconhecia, e o dinheiro ficava parado sem erro nenhum aparecer.
//
// Fora do Stripe isso deixa de ser tolerável: no Mercado Pago o identificador
// viaja como `external_reference` (uma string só, sem mapa de metadata) e é o
// ÚNICO fio entre a cobrança e o que ela significa. Fio torto = entrega
// perdida.
//
// Mora em utils, e não numa CHECK do banco, porque fluxo novo entra JUNTO do
// código que sabe confirmá-lo. Uma CHECK obrigaria uma migration para cada
// produto novo da loja, e a migration não sabe confirmar nada.
//
// ─── `recurring` NÃO É ENFEITE ──────────────────────────────────────────────
//
// É o que decide a chamada no gateway: no Mercado Pago, fluxo avulso vira
// `POST /checkout/preferences` (a página de pagamento) e recorrente vira
// `POST /preapproval` (a assinatura). São objetos diferentes, com webhooks
// diferentes (tópicos diferentes!) e cancelamento diferente. Sem esta marca,
// quem escrevesse o adapter teria que adivinhar pelo nome do fluxo.
//
// ⚠️ E carrega um aviso de produto: o `preapproval` do Mercado Pago cobra por
// CARTÃO. Pix recorrente clássico não existe — o Pix Automático é outro produto
// e precisa estar habilitado na conta. Os quatro fluxos marcados aqui mudam de
// MEIO DE PAGAMENTO quando saem do Stripe, e isso é decisão de negócio, não
// detalhe de implementação.
//
// ⚠️ Os quatro também carregam a dívida do "vale até o fim do ciclo": nem o
// Mercado Pago nem o Asaas têm `cancel_at_period_end`, então a data é agendada
// em `tb_subscription_end` (mig 251) e o cancelamento só sai quando ela vence.

/** @type {Record<string, { recurring: boolean, label: string }>} */
const PAYMENT_FLOWS = {
  // ── Avulsos ───────────────────────────────────────────────────────────────
  profile_activation:     { recurring: false, label: "Ativação de perfil" },
  polen_purchase:         { recurring: false, label: "Loja de Poléns" },
  xp_boost:               { recurring: false, label: "Booster de XP" },
  premium:                { recurring: false, label: "Perfil premium" },
  manifestation:          { recurring: false, label: "Manifestação" },
  function_purchase:      { recurring: false, label: "Loja de Funções" },
  // Pet/carro adicional (mig 264): R$9,99 vitalício, e o pagamento já cria o espaço.
  space_slot:             { recurring: false, label: "Pet/carro adicional" },
  course_purchase:        { recurring: false, label: "Compra de curso" },
  profile_product_order:  { recurring: false, label: "Loja de produtos" },
  casa_participant_order: { recurring: false, label: "Casa Views — conveniência" },
  // Holograma colecionável da aba RA (mig 274): R$1,99, entra na vitrine.
  casa_hologram:          { recurring: false, label: "Casa Views — holograma" },
  booking_deposit:        { recurring: false, label: "Sinal de agendamento" },
  clan_slot:              { recurring: false, label: "Vaga de clan" },
  community_slot:         { recurring: false, label: "Vaga de comunidade" },
  condo_listing_slot:     { recurring: false, label: "Vaga de anúncio de condomínio" },
  // Delivery entre vizinhos (mig 248). AVULSO: cada corrida é uma cobrança
  // própria, criada no ACEITE — não existe assinatura nem carteira pré-paga
  // aqui (o Alex recusou as duas).
  community_delivery:     { recurring: false, label: "Delivery entre vizinhos" },
  // Venda dentro da vitrine (mig 249). Uma cobrança só carrega o PRODUTO e o
  // add-on de entrega ("+R$3") — por isso a tarifa do gateway é rateada entre
  // os dois em `utils/listingOrder.js`.
  community_listing_order: { recurring: false, label: "Venda na vitrine do vizinho" },
  // Carrinho da Loja (mig 271): N produtos do mesmo vendedor, um pagamento,
  // comprador sem conta. Nasceu no site da Pinkoracats.
  store_cart:             { recurring: false, label: "Loja — carrinho" },
  donation:               { recurring: false, label: "Vaquinha — doação" },
  // Site autoral (mig 263): os R$299 de criação, cobrados no PEDIDO. A
  // manutenção mensal é o `plan_subscription` do plano `site-freelandoo`.
  managed_site_setup:     { recurring: false, label: "Site autoral — criação" },
  // Mensalidade da academia paga pela Freelandoo (mig 310): a Freelandoo fica
  // com a tarifa real + R$ 2,50 e repassa o resto à academia (PIX manual).
  academy_fee:            { recurring: false, label: "Mensalidade de academia" },

  // ── Recorrentes ───────────────────────────────────────────────────────────
  plan_subscription:      { recurring: true,  label: "Plano mensal" },
  community_membership:   { recurring: true,  label: "Mensalidade de comunidade" },
  vaquinha_sponsorship:   { recurring: true,  label: "Bolsa patrocínio" },
  atendimento_ia:         { recurring: true,  label: "Atendimento IA" },
  // ⚠️ Estes três já mandavam `metadata.type` e NÃO estavam na lista: o
  // `assertPaymentFlow` recusava o checkout no clique (selo, Ads e Baú).
  // Selo e bancos passam `recurring` explícito (cartão = assinatura, Pix = 1 mês).
  verified_badge:         { recurring: false, label: "Selo verificado" },
  ads_impulso:            { recurring: false, label: "Ads — impulsionar post" },
  feed_bau:               { recurring: false, label: "Feed Interativo — baú de doação" },
  // Bancos conectados na Carteira (mig 462): R$ 20/mês, mecânica do selo.
  bank_access:            { recurring: false, label: "Bancos conectados" },
  // Carteira de anúncios em R$ (mig 742): recarga por Pix, mín. R$ 10.
  ads_wallet_topup:       { recurring: false, label: "Ads — recarga da carteira" },
  // Venda de personagens do Meu Mundo por R$ (Projeto A, A6): Pix na subconta do vendedor, em garantia.
  mm_char_sale:           { recurring: false, label: "Falling Tails — compra de personagem" },
};

const FLOW_KEYS = Object.freeze(Object.keys(PAYMENT_FLOWS));

function isPaymentFlow(flow) {
  return typeof flow === "string" && Object.hasOwn(PAYMENT_FLOWS, flow);
}

function isRecurringFlow(flow) {
  return isPaymentFlow(flow) && PAYMENT_FLOWS[flow].recurring === true;
}

/**
 * Recusa fluxo desconhecido ANTES de qualquer ida ao gateway.
 *
 * ⚠️ A recusa é aqui e não no webhook de propósito: falhar na criação devolve
 * um erro para quem clicou, com o dinheiro ainda no bolso dele. Falhar no
 * webhook seria descobrir o problema com a cobrança já paga.
 */
function assertPaymentFlow(flow) {
  if (!isPaymentFlow(flow)) {
    throw new Error(`Fluxo de pagamento desconhecido: ${String(flow)}`);
  }
  return flow;
}

module.exports = {
  PAYMENT_FLOWS,
  FLOW_KEYS,
  isPaymentFlow,
  isRecurringFlow,
  assertPaymentFlow,
};
