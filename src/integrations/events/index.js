// Registro dos fornecedores de eventos. Fornecedor novo = um arquivo com
// `pull(source, {from, to, helpers}) → {events, fetched, requests}` e uma
// linha aqui; o resto (gravação, dedupe, agenda, log) não muda.
//
// Fornecedor sem credencial NÃO entra aqui como "funcionando": ele devolve
// `{ inactive: "motivo" }` e a corrida é registrada como pulada.

const mapasCulturais = require("./mapasCulturais");

const PROVIDERS = Object.freeze({
  mapas_culturais: mapasCulturais,
});

function providerFor(name) {
  return PROVIDERS[name] || null;
}

module.exports = { PROVIDERS, providerFor };
