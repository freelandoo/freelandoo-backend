#!/usr/bin/env node
// scripts/asaas-sonda.js — Sonda A3 do trilho de custódia (S1, S2, S3, S5).
//
// Responde contra a API REAL as perguntas que a documentação do Asaas não deixa
// claras e que mudam o desenho (ver docs de pagamentos, §0.4):
//   S1 cobrança emitida pela CHAVE DA SUBCONTA + split para a plataforma funciona? quem paga a tarifa?
//   S2 qual o máximo de daysToExpire da Conta Escrow?
//   S3 estorno funciona com o valor ainda em garantia?
//   S5 GET /payments/{id}/escrow devolve id/status/expirationDate logo após o pagamento?
//
// Não sobe chave para lugar nenhum: tudo vem do AMBIENTE.
//   ASAAS_API_KEY, ASAAS_ENV          conta-mãe
//   SONDA_DADOS=<arquivo KEY=VALOR>   dados de quem vira a subconta de teste (com autorização dele)
//   SONDA_ESTADO=<arquivo .json>      onde guardar ids e a chave da subconta entre etapas (fica no cofre)
//
// Etapas (uma por chamada, nesta ordem):
//   conta      cria a subconta de teste e mostra o link de cadastro/KYC
//   escrow     tenta ligar a Conta Escrow com 30, 60, 8 dias (S2)
//   cobranca   cria Pix de R$5 pela subconta, split 10% para a plataforma; mostra o copia-e-cola (S1)
//   pago       depois do Pix pago: status, tarifa, split e garantia (S1, S5)
//   estorno    estorna com o valor em garantia (S3)
//   resumo     imprime o que foi medido
//
// ⚠️ Saída sem chave, sem CPF e sem e-mail: só ids, status e mensagens de erro do Asaas.

const fs = require("fs");

// Opcional: ASAAS_ENV_FILE=<arquivo KEY=VALOR> carrega a chave sem passar pelo shell
// (a chave do Asaas começa com "$", que o shell expandiria como variável).
if (process.env.ASAAS_ENV_FILE) {
  for (const line of fs.readFileSync(process.env.ASAAS_ENV_FILE, "utf8").split(String.fromCharCode(10))) {
    const m = line.match(/^(ASAAS_[A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

const ENV = String(process.env.ASAAS_ENV || "").toLowerCase() === "production" ? "production" : "sandbox";
const BASE = ENV === "production" ? "https://api.asaas.com/v3" : "https://api-sandbox.asaas.com/v3";
const MASTER = String(process.env.ASAAS_API_KEY || "").trim();
const DADOS = process.env.SONDA_DADOS;
const ESTADO = process.env.SONDA_ESTADO;

if (!MASTER || !ESTADO) {
  console.error("faltam ASAAS_API_KEY e/ou SONDA_ESTADO no ambiente");
  process.exit(2);
}

function readKv(file) {
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}
function loadState() {
  return fs.existsSync(ESTADO) ? JSON.parse(fs.readFileSync(ESTADO, "utf8")) : { env: ENV, medidas: {} };
}
function saveState(s) {
  fs.writeFileSync(ESTADO, JSON.stringify(s, null, 2));
}

async function api(method, path, body, key = MASTER) {
  const r = await fetch(BASE + path, {
    method,
    headers: { access_token: key, "Content-Type": "application/json", "User-Agent": "freelandoo-sonda" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try {
    data = await r.json();
  } catch {}
  return { status: r.status, data };
}
const errs = (d) => (Array.isArray(d && d.errors) ? d.errors.map((e) => `${e.code}: ${e.description}`) : []);
const brl = (cents) => Number((cents / 100).toFixed(2));
const today = (plusDays = 0) => new Date(Date.now() + plusDays * 864e5).toISOString().slice(0, 10);

const etapas = {
  async conta(s) {
    if (s.subconta) return console.log("subconta já existe:", s.subconta.id);
    const d = readKv(DADOS);
    const body = {
      name: d.NOME,
      email: d.EMAIL,
      cpfCnpj: d.CPF.replace(/\D/g, ""),
      birthDate: d.NASCIMENTO,
      mobilePhone: d.CELULAR.replace(/\D/g, ""),
      postalCode: d.CEP.replace(/\D/g, ""),
      address: d.ENDERECO,
      addressNumber: d.NUMERO,
      province: d.BAIRRO,
      incomeValue: Number(d.RENDA_MENSAL_REAIS),
    };
    const r = await api("POST", "/accounts", body);
    if (r.status >= 400) return console.log("criar subconta FALHOU", r.status, errs(r.data));
    s.subconta = { id: r.data.id, walletId: r.data.walletId, apiKey: r.data.apiKey };
    saveState(s);
    console.log("subconta criada:", r.data.id, "| wallet:", r.data.walletId, "| apiKey veio:", !!r.data.apiKey);
    const docs = await api("GET", "/myAccount/documents", undefined, s.subconta.apiKey);
    const links = (docs.data.data || []).map((x) => ({ tipo: x.type, status: x.status, link: x.onboardingUrl || null }));
    console.log("documentos/KYC:", docs.status, JSON.stringify(links, null, 1));
    const st = await api("GET", "/myAccount/status", undefined, s.subconta.apiKey);
    console.log("status da subconta:", st.status, JSON.stringify(st.data));
  },

  async escrow(s) {
    const tentativas = [];
    for (const days of [30, 60, 8]) {
      const r = await api("POST", `/accounts/${s.subconta.id}/escrow`, { enabled: true, daysToExpire: days });
      tentativas.push({ days, http: r.status, resp: r.status < 400 ? r.data : errs(r.data) });
      console.log(`escrow daysToExpire=${days}:`, r.status, JSON.stringify(r.status < 400 ? r.data : errs(r.data)));
      if (r.status < 400 && days !== 8) s.medidas.escrowDias = days;
    }
    // Deixa ligado com o MAIOR que passou (ou 8), para a cobrança da sonda.
    const ok = tentativas.filter((t) => t.http < 400).map((t) => t.days);
    const final = ok.length ? Math.max(...ok) : null;
    if (final && final !== 8) await api("POST", `/accounts/${s.subconta.id}/escrow`, { enabled: true, daysToExpire: final });
    const g = await api("GET", `/accounts/${s.subconta.id}/escrow`);
    console.log("config lida de volta:", g.status, JSON.stringify(g.status < 400 ? g.data : errs(g.data)));
    s.medidas.S2 = { tentativas, final, lida: g.status < 400 ? g.data : errs(g.data) };
    saveState(s);
  },

  async cobranca(s) {
    const sk = s.subconta.apiKey;
    const w = await api("GET", "/wallets");
    const platformWallet = w.data && w.data.data && w.data.data[0] && w.data.data[0].id;
    const d = readKv(DADOS);
    // ⚠️ Quem paga NUNCA é o titular da subconta (nem familiar ou sócio dele):
    // pagar a própria cobrança é autofinanciamento. O comprador vem de outro
    // arquivo (SONDA_COMPRADOR, KEY=VALOR com NOME e CPF) e é recusado se o CPF
    // for o mesmo do titular.
    if (!process.env.SONDA_COMPRADOR) return console.log("falta SONDA_COMPRADOR (dados de uma TERCEIRA pessoa que paga)");
    const c = readKv(process.env.SONDA_COMPRADOR);
    const cpfComprador = String(c.CPF || "").replace(/\D/g, "");
    if (!cpfComprador || cpfComprador === d.CPF.replace(/\D/g, "")) return console.log("comprador inválido: precisa ser outra pessoa");
    const cust = await api("POST", "/customers", { name: c.NOME, cpfCnpj: cpfComprador, notificationDisabled: true }, sk);
    if (cust.status >= 400) return console.log("cliente FALHOU", cust.status, errs(cust.data));
    const p = await api(
      "POST",
      "/payments",
      {
        customer: cust.data.id,
        billingType: "PIX",
        value: brl(500),
        dueDate: today(1),
        description: "Teste interno Freelandoo (sera estornado)",
        externalReference: "sonda-a3",
        split: [{ walletId: platformWallet, percentualValue: 10 }],
      },
      sk
    );
    console.log("cobrança pela SUBCONTA com split:", p.status, p.status < 400 ? p.data.id : JSON.stringify(errs(p.data)));
    s.medidas.S1_criacao = { http: p.status, erros: p.status < 400 ? [] : errs(p.data), split: p.data.split || null };
    if (p.status >= 400) return saveState(s);
    s.cobranca = { id: p.data.id, platformWallet };
    saveState(s);
    const q = await api("GET", `/payments/${p.data.id}/pixQrCode`, undefined, sk);
    console.log("\nPIX COPIA-E-COLA (R$ 5,00):\n" + (q.data.payload || JSON.stringify(errs(q.data))));
    console.log("\nlink da fatura:", p.data.invoiceUrl);
  },

  async pago(s) {
    const sk = s.subconta.apiKey;
    const id = s.cobranca.id;
    const p = await api("GET", `/payments/${id}`, undefined, sk);
    const pay = p.data;
    console.log("cobrança:", pay.status, "| value", pay.value, "| netValue", pay.netValue, "| split", JSON.stringify(pay.split || null));
    const e = await api("GET", `/payments/${id}/escrow`, undefined, sk);
    console.log("garantia (chave da subconta):", e.status, JSON.stringify(e.status < 400 ? e.data : errs(e.data)));
    const em = await api("GET", `/payments/${id}/escrow`);
    console.log("garantia (chave da mãe):", em.status, JSON.stringify(em.status < 400 ? em.data : errs(em.data)));
    const bal = await api("GET", "/finance/balance", undefined, sk);
    console.log("saldo da subconta:", bal.status, JSON.stringify(bal.data));
    s.medidas.S1_pago = { status: pay.status, value: pay.value, netValue: pay.netValue, split: pay.split || null };
    s.medidas.S5 = { subconta: { http: e.status, data: e.status < 400 ? e.data : errs(e.data) }, mae: { http: em.status, data: em.status < 400 ? em.data : errs(em.data) } };
    if (e.status < 400 && e.data && e.data.id) s.cobranca.escrowId = e.data.id;
    saveState(s);
  },

  async estorno(s) {
    const sk = s.subconta.apiKey;
    const id = s.cobranca.id;
    const r = await api("POST", `/payments/${id}/refund`, { description: "Estorno do teste interno" }, sk);
    console.log("estorno com valor em garantia:", r.status, JSON.stringify(r.status < 400 ? { status: r.data.status } : errs(r.data)));
    const p = await api("GET", `/payments/${id}`, undefined, sk);
    console.log("depois:", p.data.status, "| refunds", JSON.stringify(p.data.refunds || null));
    s.medidas.S3 = { http: r.status, erros: r.status < 400 ? [] : errs(r.data), statusDepois: p.data.status };
    saveState(s);
  },

  async resumo(s) {
    const { subconta, ...rest } = s;
    console.log(JSON.stringify({ ...rest, subconta: subconta ? { id: subconta.id, walletId: subconta.walletId } : null }, null, 2));
  },
};

(async () => {
  const etapa = process.argv[2];
  if (!etapas[etapa]) {
    console.error("etapa: " + Object.keys(etapas).join(" | "));
    process.exit(2);
  }
  const s = loadState();
  if (etapa !== "conta" && etapa !== "resumo" && !s.subconta) return console.error("rode 'conta' antes");
  console.log(`[sonda ${ENV}] ${etapa}`);
  await etapas[etapa](s);
})().catch((e) => {
  console.error("falhou:", e && e.message);
  process.exit(1);
});
