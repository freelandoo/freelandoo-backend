// src/utils/politicsTopics.js
// Os TEMAS de discussão da plataforma Política (mig 474). FONTE ÚNICA: o front
// recebe a lista pronta do GET /politics/topics. Mesma forma de utils/sports.js
// (chave estável ASCII; o rótulo pode mudar). Sem partido, sem corrente: os
// temas são assuntos, nunca lados.

const TOPICS = Object.freeze([
  { key: "municipal", label: "Política municipal" },
  { key: "estadual", label: "Política estadual" },
  { key: "nacional", label: "Política nacional" },
  { key: "economia", label: "Economia" },
  { key: "educacao", label: "Educação" },
  { key: "saude", label: "Saúde" },
  { key: "seguranca", label: "Segurança" },
  { key: "transparencia", label: "Transparência pública" },
  { key: "politicas_publicas", label: "Políticas públicas" },
  { key: "simulador", label: "Simulador" },
]);

const KEYS = new Set(TOPICS.map((t) => t.key));

/** Chave válida ou null — nunca lança (post sem tema continua publicando). */
function parseTopic(raw) {
  const k = String(raw || "").trim().toLowerCase();
  return KEYS.has(k) ? k : null;
}

module.exports = { TOPICS, parseTopic };
