// src/middlewares/splitOutUnavailable.js
//
// Separação de Política e Fitness (PF2): quando `SPLIT_OUT` tira um módulo do
// processo do site, as rotas dele deixam de existir aqui. Em vez de um 404
// silencioso (que parece "a página sumiu"), o site responde 503 explicando que
// o módulo roda em outro serviço. Com a URL do serviço configurada, o
// `splitOutProxy` (PF4) encaminha antes e este handler não é alcançado.

const MODULE_LABEL = Object.freeze({
  politica: "Brasil de Todos",
  fitness: "Fitness",
});

function splitOutUnavailable(mod) {
  const label = MODULE_LABEL[mod] || mod;
  return function splitOutUnavailableHandler(req, res) {
    res.set("Retry-After", "30");
    return res.status(503).json({
      error: "module_split_out",
      module: mod,
      message: `${label} roda em outro serviço e o encaminhamento ainda não está ligado. Tente de novo em instantes.`,
    });
  };
}

module.exports = { splitOutUnavailable };
