// src/politics/simulator/rules.js
// REGISTRO das versões do modelo (rulesVersion) — cada temporada congela a sua.
//
// A temporada grava `model_version` quando nasce; toda sessão dela joga até o
// fim com essa versão, mesmo que o código já traga uma mais nova. Um modelo
// novo entra só na temporada seguinte (dia 1). Por isso uma versão publicada
// NUNCA sai daqui nem muda de número: aposentar = deixar de ser a CURRENT.
// Mudança de comportamento do motor também precisa vir atrás de um campo do
// modelo, senão a versão antiga deixa de ser reproduzível.

const M2027_1 = require("./model");
const M2027_2 = require("./model-2027-2");

const MODELS = Object.freeze({
  [M2027_1.VERSION]: M2027_1,
  [M2027_2.VERSION]: M2027_2,
});

/** Versão que nasce nas temporadas NOVAS. */
const CURRENT = M2027_2.VERSION;

/** O modelo de uma versão congelada. Versão desconhecida = erro (nunca cair na atual em silêncio). */
function modelFor(version) {
  const m = MODELS[version];
  if (!m) throw new Error(`simulador: modelo desconhecido "${version}"`);
  return m;
}

module.exports = { CURRENT, modelFor, versions: () => Object.keys(MODELS) };
