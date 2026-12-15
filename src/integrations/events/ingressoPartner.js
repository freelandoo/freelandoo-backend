// Adaptador Ingresso.com (E10). Sem API pública: horários só por parceria
// comercial. NÃO raspar as páginas (viola os termos). Fica DESLIGADO até a
// parceria entregar um endpoint e credencial (INGRESSO_PARTNER_URL + _KEY).

async function pull() {
  if (!process.env.INGRESSO_PARTNER_URL || !process.env.INGRESSO_PARTNER_KEY) {
    return { inactive: "Ingresso.com só por parceria comercial (sem credencial)" };
  }
  return { inactive: "Ingresso.com: implementar conforme o contrato da parceria" };
}

module.exports = { pull };
