// Registro dos fornecedores de eventos. Fornecedor novo = um arquivo com
// `pull(source, {from, to, helpers}) → {events, fetched, requests}` e uma
// linha aqui; o resto (gravação, dedupe, agenda, log) não muda.
//
// Fornecedor sem credencial NÃO entra aqui como "funcionando": ele devolve
// `{ inactive: "motivo" }` e a corrida é registrada como pulada.

const mapasCulturais = require("./mapasCulturais");
const wikidataMovies = require("./wikidataMovies");
const ticketmaster = require("./ticketmaster");
const sympla = require("./sympla");
const tmdb = require("./tmdb");
const ingressoPartner = require("./ingressoPartner");

const PROVIDERS = Object.freeze({
  mapas_culturais: mapasCulturais,
  // Devolve `{ kind: "movies", movies }` (fichas de filmes, não eventos). O
  // OpenStreetMap (cinemas) é sob demanda por cidade, fora do varredor.
  wikidata_movies: wikidataMovies,
  // E10: desligados sem credencial (devolvem { inactive }).
  ticketmaster,
  sympla,
  tmdb,
  ingresso_partner: ingressoPartner,
});

function providerFor(name) {
  return PROVIDERS[name] || null;
}

module.exports = { PROVIDERS, providerFor };
