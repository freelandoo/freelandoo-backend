// src/integrations/payments/index.js
// O PaymentGateway: a porta única de cobrança da plataforma.
//
// ─── O QUE ESTE MÓDULO RESOLVE ──────────────────────────────────────────────
//
// Antes dele, ~20 pontos do backend chamavam o StripeService direto, cada um
// falando a língua do Stripe. Trocar de provedor exigiria mexer nos 20. Agora
// eles falam com o contrato, e QUEM é o provedor vira uma variável de ambiente.
//
// ─── A ORDEM DAS TRÊS ESCRITAS É O DESENHO ──────────────────────────────────
//
// 1. a intenção nasce no NOSSO banco       (antes de qualquer rede)
// 2. a cobrança é criada no gateway
// 3. a referência do gateway é carimbada na intenção
//
// Invertida, uma falha de rede no meio do passo 2 deixaria a cobrança de pé no
// gateway sem linha nenhuma aqui — e o webhook chegaria com uma referência que
// não existe no nosso banco: pagamento cobrado, sem dono e sem entrega.
//
// Nesta ordem o pior caso é o inverso e é inofensivo: uma intenção `created`
// que nunca virou cobrança, que aparece no radar de presas e some sozinha do
// caminho de quem paga.
//
// ─── ⚠️ QUEM COBRA HOJE: MERCADO PAGO. O ASAAS SAIU INTEIRO ─────────────────
//
// O Asaas foi construído inteiro (mig 236 + auditoria A1–A6) e NUNCA COBROU UM
// REAL: conferido em produção que `tb_payment_intent` está vazia — nenhuma
// cobrança passou por este gateway, em nenhum provedor. Foi esse fato que
// permitiu removê-lo de uma vez em vez de mantê-lo como saída do passado: não
// havia dinheiro dele para devolver. (Mesmo critério da mig 247 com a
// Evolution: não havia ninguém para deixar sem canal.)
//
// O motivo de ele sair é tarifa: R$1,99 FIXO por Pix é 66% de uma corrida de
// R$3 e 20% de uma função de R$9,90. Como praticamente nenhum ticket da
// Freelandoo passa de R$150, o ponto em que a tarifa fixa ganha da percentual
// (~R$201) nunca é alcançado.
//
// ─── ⚠️ E O STRIPE SAIU INTEIRO, PELO MESMO MOTIVO DO ASAAS ────────────────
//
// Decisão do Alex (2026-09-17): *"se for pagamento é MP"*. E o que tornou a
// remoção segura não foi a decisão, foi um FATO MEDIDO na conta Stripe de
// produção (`acct_1TZuuE452Tgx3qwD`, BR, livemode) antes de apagar qualquer
// linha: **ZERO cobranças e ZERO assinaturas, em toda a vida da conta**.
//
// Isso derrubou as duas únicas razões que sustentavam mantê-lo:
//
//   1. "arrancar fecha o caixa" — só valia enquanto o Mercado Pago não tinha
//      credencial. Ele tem, e cobra em produção desde 2026-09-17.
//   2. "existem 5 assinaturas de perfil vivas no Stripe" — ERA FALSO. A conta
//      nunca teve uma assinatura sequer. Aquelas 5 são linhas do NOSSO banco,
//      que nunca corresponderam a uma assinatura viva do lado do Stripe.
//
// ⚠️ SE UM DIA APARECER COBRANÇA ANTIGA DE STRIPE, ELA NÃO TEM COMO SER
// ESTORNADA POR AQUI. É o preço aceito, e ele é zero porque não existe nenhuma.
// O CHECK do banco continua aceitando 'stripe' e 'asaas' como valores
// HISTÓRICOS (mig 250) — a constraint descreve o que a coluna pode ter contido
// ao longo da vida do banco; o registry descreve quem opera hoje.
//
// ⚠️ O QUE TEM NOME DE STRIPE E **NÃO** É STRIPE — não apagar por causa do
// nome: `StripeWebhookService` é o CONFIRMADOR dos 20 fluxos (o Mercado Pago
// chama ele para entregar tudo) e `StripeWebhookEventStorage` é a dedupe
// at-least-once do webhook. As rotas `/stripe/*` são produto (ativar perfil,
// minhas assinaturas, cancelar, reembolsar). Os três são NOME LEGADO, mesma
// disciplina de `tb_machine`, `tb_story` e `evolution_instance`.

const pool = require("../../databases");
const PaymentIntentStorage = require("../../storages/PaymentIntentStorage");
const { assertPaymentFlow, isRecurringFlow } = require("../../utils/paymentFlows");
const { assertNoUnsupportedFields } = require("./contract");
const mercadoPagoProvider = require("./providers/mercadopago");
const mp = require("./mercadoPagoClient");
const { createLogger } = require("../../utils/logger");

const log = createLogger("PaymentGateway");

/**
 * Todos os provedores que a plataforma sabe OPERAR — cobrar, estornar,
 * cancelar, apurar taxa.
 *
 * ⚠️ `asaas` não está aqui e o valor CONTINUA aceito nos CHECKs do banco (mig
 * 250), como `evolution` continua no CHECK do WhatsApp. Um provedor removido do
 * registry com o valor vivo na constraint é o desenho certo: a constraint
 * descreve o que a coluna pode conter ao longo da vida do banco, o registry
 * descreve quem opera hoje.
 */
const PROVIDERS = Object.freeze({
  mercadopago: mercadoPagoProvider,
});

/**
 * Quem cobra: o Mercado Pago. Não existe mais escolha.
 *
 * ⚠️ O FALLBACK SUMIU PORQUE NÃO HÁ PARA ONDE CAIR — e isso MUDA O MODO DE
 * FALHAR, de propósito. Antes, credencial ausente caía no Stripe com um WARN:
 * a plataforma seguia cobrando e a migração podia ficar pela metade por semanas
 * sem ninguém notar. Agora, sem `MERCADOPAGO_ACCESS_TOKEN`, quem estoura é o
 * próprio cliente (`MercadoPagoError`, 503, "não configurado") no primeiro
 * clique de compra — alto, imediato e com o dinheiro ainda no bolso de quem ia
 * pagar. Preferir o erro barulhento ao silêncio é a regra aqui: o caso que o
 * fallback protegia (ficar sem caixa) não existe mais, porque o Stripe não tem
 * como cobrar nada — ele não está no registry.
 *
 * ⚠️ `PAYMENT_PROVIDER` deixou de ser lida. Deixá-la valendo permitiria
 * `PAYMENT_PROVIDER=stripe` apontar para um provedor que não existe mais no
 * registry, e `activeProvider()` devolveria `undefined` — o erro apareceria
 * como "cannot read property createCheckout of undefined" no meio de uma
 * compra, que é a pior tradução possível de "provedor desligado".
 */
function providerName() {
  return "mercadopago";
}

function activeProvider() {
  return PROVIDERS[providerName()];
}

/** Em qual ambiente o provedor ativo está. Só para diagnóstico de boot. */
function activeEnvironment() {
  return mp.environment();
}

/**
 * O `flow` vem de `metadata.type`, que os 20 chamadores já mandavam.
 *
 * ⚠️ Derivar em vez de exigir um campo novo é o que permite migrar os fluxos
 * sem reescrever cada um deles — e `assertPaymentFlow` transforma o que era uma
 * string livre e sem validação numa lista fechada. Um erro de digitação que
 * antes produzia uma cobrança PAGA que nenhum confirmador reconhecia agora
 * falha no clique, com o dinheiro ainda no bolso de quem ia pagar.
 */
function resolveFlow(req) {
  return req.flow || req.payload?.type || req.metadata?.type;
}

/**
 * O CPF/CNPJ de quem paga, para ir NA PREFERÊNCIA (B6 — tomador da NFS-e).
 *
 * Só para receita própria (OWN_REVENUE_TYPES) e fora de assinatura: é nessas
 * vendas que a plataforma emite nota, e o `payer.identification` que o MP
 * devolve no pagamento vira o tomador na fila. Mandar o documento já cadastrado
 * pré-preenche o checkout e diminui as notas sem documento.
 *
 * ⚠️ NUNCA BLOQUEIA A COMPRA: sem CPF, CPF malformado ou qualquer erro na
 * consulta devolve null e a cobrança segue como antes — o MP pede o documento
 * no próprio checkout, e a fila ainda cai no `tb_user.cpf` depois.
 */
async function resolvePayerDoc(flow, id_user, recurring) {
  if (recurring || !id_user) return null;
  try {
    // require tardio: o gancho do livro puxa o LedgerService, que não precisa
    // carregar junto com a porta de cobrança.
    const { OWN_REVENUE_TYPES } = require("../../services/finance/OwnRevenueLedgerHook");
    if (!OWN_REVENUE_TYPES.includes(flow)) return null;
    const { rows } = await pool.query(
      "SELECT cpf FROM public.tb_user WHERE id_user = $1",
      [id_user]
    );
    const digits = String(rows[0]?.cpf || "").replace(/\D/g, "");
    if (digits.length === 11) return { type: "CPF", number: digits };
    if (digits.length === 14) return { type: "CNPJ", number: digits };
    return null;
  } catch (err) {
    log.warn("checkout.payer_doc_lookup_failed", { flow, error: err.message });
    return null;
  }
}

/**
 * CPF OBRIGATÓRIO ANTES DE PAGAR (Projeto B, B12).
 *
 * Toda venda de receita própria (OWN_REVENUE_TYPES) gera NFS-e, e nota sem documento do tomador fica parada na
 * fila. Por isso a cobrança é RECUSADA, antes de criar a intenção e antes da rede, quando quem paga não tem CPF
 * válido no cadastro (vale também para quem tinha a dispensa da mig 326 e para contas antigas). O erro tem código
 * estável e status próprio (428): o front reconhece, abre a janela de CPF que já existe e repete a chamada.
 *
 * Só para receita própria e com usuário conhecido; venda intermediada (vendedor terceiro) segue como era.
 */
class PayerDocRequiredError extends Error {
  constructor() {
    super("Para pagar, cadastre seu CPF. Ele vai na nota fiscal da compra.");
    this.name = "PayerDocRequiredError";
    this.statusCode = 428;
    this.publicCode = "CPF_REQUIRED";
  }
}

async function assertPayerDoc(flow, id_user, payerDoc) {
  if (!id_user) return;
  const { OWN_REVENUE_TYPES } = require("../../services/finance/OwnRevenueLedgerHook");
  if (!OWN_REVENUE_TYPES.includes(flow)) return;
  const { isValidCPF, isValidCNPJ } = require("../../utils/documents");
  const given = String(payerDoc?.number || "").replace(/\D/g, "");
  if ((given.length === 11 && isValidCPF(given)) || (given.length === 14 && isValidCNPJ(given))) return;
  const { rows } = await pool.query("SELECT cpf FROM public.tb_user WHERE id_user = $1", [id_user]);
  const digits = String(rows[0]?.cpf || "").replace(/\D/g, "");
  if (digits.length === 11 && isValidCPF(digits)) return;
  log.info("checkout.cpf_required", { flow });
  throw new PayerDocRequiredError();
}

/**
 * Cria a cobrança e devolve um objeto com a forma de uma Checkout Session:
 * `{ id, url, ... }`. É essa forma que os chamadores já gravam como
 * `stripe_session_id` e que o webhook usa para achar o pedido de volta.
 */
async function createCheckout(req = {}) {
  const flow = resolveFlow(req);
  assertPaymentFlow(flow);

  const provider = activeProvider();
  assertNoUnsupportedFields(req, provider.UNSUPPORTED_FIELDS, provider.PROVIDER);

  const payload = req.payload || req.metadata || {};
  const recurring = req.recurring ?? isRecurringFlow(flow);
  const id_user = req.id_user || payload.user_id || req.clientReferenceId || null;
  const amount_cents = Math.round(Number(req.amount_cents) || 0);

  // (0) CPF de quem paga, na receita própria (B12): sem ele, nada é criado.
  await assertPayerDoc(flow, id_user, req.payerDoc);

  // (1) a intenção, antes da rede.
  const intent = await PaymentIntentStorage.create(pool, {
    provider: provider.PROVIDER,
    flow,
    id_user,
    payload,
    amount_cents,
    currency: req.currency || "BRL",
  });
  const intentId = intent.id_payment_intent;

  // ⚠️ NENHUM CLIENTE PRÉ-CADASTRADO, e é um ganho do Mercado Pago sobre o
  // Asaas: lá era obrigatório criar um `customer` com nome e CPF antes de
  // cobrar (é a razão da mig 236 e da coluna `asaas_customer_id`). Aqui o
  // pagador vai inline na preferência, então o fluxo perdeu uma ida à rede, uma
  // tabela de espelho e a dependência do CPF estar preenchido.
  const customerId = req.customerId || null;

  // (2) a cobrança no gateway.
  const payerDoc = req.payerDoc || (await resolvePayerDoc(flow, id_user, recurring));
  const session = await provider.createCheckout(
    { ...req, flow, recurring, payload, amount_cents, payerDoc },
    { intentId, customerId }
  );

  // (3) o carimbo da referência.
  const providerRef = session.provider_ref || session.id;
  await PaymentIntentStorage.attachProviderRef(pool, intentId, {
    provider_ref: providerRef,
    provider_customer_id:
      customerId ||
      (typeof session.customer === "string" ? session.customer : session.customer?.id) ||
      null,
  });

  log.info("checkout.created", {
    provider: provider.PROVIDER,
    flow,
    intent_id: intentId,
    amount_cents,
  });

  // `intent_id` viaja junto para quem quiser auditar, sem atrapalhar quem só lê
  // `.id` e `.url` — que é o que os 20 chamadores fazem hoje.
  return { ...session, intent_id: intentId, provider: provider.PROVIDER };
}

/**
 * De quem é esta referência?
 *
 * ⚠️ NÃO DÁ PARA DECIDIR PELO PREFIXO, e esse é o detalhe que estraga a
 * tentativa óbvia: ids de assinatura de provedores diferentes colidem de forma
 * silenciosa (a do Asaas e a do Stripe começavam AMBAS com `sub_`). Rotear por
 * prefixo mandaria o cancelamento de uma assinatura para o gateway errado, que
 * responderia "não encontrado" — e o assinante seguiria sendo cobrado todo mês
 * depois de ter cancelado.
 *
 * Quem sabe é a intenção (mig 231), que guarda o par (provider, provider_ref).
 *
 * ⚠️ Não achar significa STRIPE, não "desconhecido": toda cobrança anterior a
 * esta migração foi feita lá e não tem intenção nenhuma. É também o caso do
 * `pi_...` do Stripe, que nunca é gravado como `provider_ref` (lá a referência
 * é a session, `cs_...`).
 */
async function resolveProviderByRef(ref) {
  if (!ref) return "mercadopago";
  for (const name of Object.keys(PROVIDERS)) {
    const intent = await PaymentIntentStorage.getByProviderRef(pool, name, ref);
    if (intent) return intent.provider;
  }
  // ⚠️ A REGRA DA AUSÊNCIA MUDOU DE DONO: era "não achou = Stripe", porque toda
  // cobrança anterior ao gateway tinha sido feita lá. Conferido em produção que
  // NENHUMA foi: a conta Stripe nunca cobrou. Devolver "stripe" aqui mandaria o
  // pedido para um provedor que não está mais no registry — e o `PROVIDERS[x]`
  // viria `undefined`.
  return "mercadopago";
}

/**
 * Estorno TOTAL, no provedor que cobrou.
 *
 * ⚠️ O provedor sai da INTENÇÃO, nunca do ambiente. Uma cobrança feita no
 * Stripe precisa ser estornada no Stripe mesmo depois de a plataforma inteira
 * migrar para o Mercado Pago — ler `providerName()` aqui mandaria o pedido de
 * estorno para o gateway errado, que responderia "não encontrado", e o dinheiro
 * ficaria com a gente.
 */
async function refund({ intent_id, provider_ref, payment_intent_id, provider, amount_cents, idempotency_key }) {
  let resolvedProvider = provider;
  let ref = provider_ref;

  if (intent_id) {
    const intent = await PaymentIntentStorage.getById(pool, intent_id);
    if (intent) {
      resolvedProvider = intent.provider;
      ref = ref || intent.provider_ref;
    }
  }

  if (!resolvedProvider) {
    resolvedProvider = await resolveProviderByRef(payment_intent_id || ref);
  }

  const impl = PROVIDERS[resolvedProvider] || PROVIDERS.mercadopago;
  // No Mercado Pago, como era no Asaas, a cobrança É a referência: não existe o
  // par charge/payment_intent do Stripe, então o estorno recebe o mesmo id nos
  // dois campos.
  return impl.refund({
    provider_ref: ref || payment_intent_id,
    payment_intent_id,
    // Opcionais: estorno parcial (carteira de anúncios). Ausentes = total.
    ...(amount_cents != null ? { amount_cents, idempotency_key } : {}),
  });
}

/**
 * Cancela a assinatura NO PROVEDOR QUE A CRIOU.
 *
 * ⚠️ `immediate` só significa alguma coisa no Stripe. No Mercado Pago o
 * cancelamento é sempre imediato (PUT status=cancelled) — não existe
 * `cancel_at_period_end`. Quem depende de "vale até o fim do ciclo" agenda a
 * data em `tb_subscription_end` (mig 251) e só chega aqui quando ela vence.
 */
async function cancelSubscription(subscriptionId, { provider, immediate = false } = {}) {
  const resolved = provider || (await resolveProviderByRef(subscriptionId));
  const impl = PROVIDERS[resolved] || PROVIDERS.mercadopago;
  return impl.cancelSubscription(subscriptionId, { immediate });
}

/**
 * A janela do ciclo vigente de uma assinatura, NO PROVEDOR QUE A CRIOU.
 *
 * ⚠️ Como o estorno, o provedor sai da INTENÇÃO e nunca do ambiente: uma
 * assinatura criada no Stripe continua tendo o ciclo lido lá depois da
 * plataforma inteira migrar.
 *
 * Existe porque os provedores respondem isto de formas incompatíveis — o Stripe
 * entrega `current_period_start/end` prontos, o Mercado Pago só tem
 * `next_payment_date` + `auto_recurring` e a janela precisa ser derivada. Quem
 * consome (hoje o Atendimento IA, para zerar a cota de tokens do bot a cada
 * renovação) não pode ter que saber dessa diferença: perguntar
 * `current_period_start` ao Mercado Pago devolve `undefined` e a cota nunca
 * zera, sem erro nenhum.
 */
async function getSubscriptionPeriod(subscriptionId, { provider } = {}) {
  if (!subscriptionId) return { period_start: null, period_end: null };
  const resolved = provider || (await resolveProviderByRef(subscriptionId));
  const impl = PROVIDERS[resolved] || PROVIDERS.mercadopago;
  if (typeof impl.getSubscriptionPeriod !== "function") {
    return { period_start: null, period_end: null };
  }
  return impl.getSubscriptionPeriod(subscriptionId);
}

/**
 * A taxa REAL cobrada pelo provedor, e o id da cobrança.
 *
 * ⚠️ O provedor sai da INTENÇÃO, como no estorno: uma venda antiga feita no
 * Stripe continua tendo a taxa apurada lá. Ler `providerName()` aqui
 * perguntaria ao gateway errado e a venda ficaria para sempre na taxa estimada.
 *
 * Devolve `{ fee_cents: null }` quando não dá para apurar — e quem chama tem
 * que MANTER a estimativa nesse caso, nunca assumir zero.
 */
async function getChargeFee(provider_ref, { provider } = {}) {
  if (!provider_ref) return { fee_cents: null, charge_id: null, source: null };
  const resolved = provider || (await resolveProviderByRef(provider_ref));
  const impl = PROVIDERS[resolved] || PROVIDERS.mercadopago;
  if (typeof impl.getChargeFee !== "function") {
    return { fee_cents: null, charge_id: null, source: null };
  }
  return impl.getChargeFee(provider_ref);
}

/**
 * O trilho de CUSTÓDIA (dinheiro de terceiro: subconta do vendedor + split +
 * garantia). Fica FORA de `PROVIDERS` de propósito — lá é quem cobra receita
 * da plataforma; aqui quem emite é a subconta do vendedor. Quem escolhe o
 * trilho de um fluxo é `tb_payment_route`, nunca o ambiente.
 *
 * Lazy para o boot não carregar o módulo de quem não usa; a checagem de
 * capacidades roda uma vez e estoura alto se faltar alguma.
 */
let escrowRailCache = null;
function escrowRail() {
  if (!escrowRailCache) {
    const { assertCapabilities, SELLER_ESCROW_CAPABILITIES } = require("./contract");
    escrowRailCache = assertCapabilities(require("./providers/asaas"), SELLER_ESCROW_CAPABILITIES);
  }
  return escrowRailCache;
}

module.exports = {
  escrowRail,
  PROVIDERS,
  providerName,
  resolveProviderByRef,
  activeProvider,
  activeEnvironment,
  resolveFlow,
  createCheckout,
  refund,
  cancelSubscription,
  getSubscriptionPeriod,
  getChargeFee,
  PayerDocRequiredError,
  assertPayerDoc,
};
