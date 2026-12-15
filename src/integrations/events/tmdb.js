// Adaptador TMDB (E10). A licença grátis do TMDB PROÍBE uso comercial sem
// contrato escrito: fica DESLIGADO até existir contrato (TMDB_COMMERCIAL_OK=true)
// E a chave (TMDB_API_KEY). Não há implementação de busca aqui de propósito —
// enquanto não houver contrato, nada do TMDB entra no catálogo.

async function pull() {
  if (process.env.TMDB_COMMERCIAL_OK !== "true") return { inactive: "TMDB sem contrato comercial (licença grátis proíbe uso comercial)" };
  if (!process.env.TMDB_API_KEY) return { inactive: "sem TMDB_API_KEY" };
  return { inactive: "TMDB: implementar a importação quando o contrato sair (ver docs/eventos/PLANO_EVENTOS.md)" };
}

module.exports = { pull };
