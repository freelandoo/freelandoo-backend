// Registro dos fornecedores de eventos. Fornecedor novo = um arquivo com
// `pull(source, {from, to, helpers}) → {events, fetched, requests}` e uma
// linha aqui; o resto (gravação, dedupe, agenda, log) não muda.
//
// Fornecedor sem credencial NÃO entra aqui como "funcionando": ele devolve
// `{ inactive: "motivo" }` e a corrida é registrada como pulada.

const mapasCulturais = require("./mapasCulturais");
const wikidataMovies = require("./wikidataMovies");

const PROVIDERS = Object.freeze({
  mapas_culturais: mapasCulturais,
  // Devolve `{ kind: "movies", movies }` (fichas de filmes, não eventos). O
  // OpenStreetMap (cinemas) é sob demanda por cidade, fora do varredor.
  wikidata_movies: wikidataMovies,
});

function providerFor(name) {
  return PROVIDERS[name] || null;
}

module.exports = { PROVIDERS, providerFor };
