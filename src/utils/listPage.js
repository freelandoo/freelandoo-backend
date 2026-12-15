// Paginação compatível das listas que crescem com o uso (G-17).
//
// Contrato:
// - Sem `limit` nem `cursor`: devolve como antes, mas no máximo LIST_SAFETY_CAP itens
//   (teto de segurança: um perfil com 2 mil posts não devolve tudo de uma vez).
// - `limit` (1..LIST_MAX_LIMIT; acima disso é cortado, lixo vira o teto) e `cursor`
//   (o `next_cursor` da página anterior = id do último item entregue) pedem a próxima página.
// - A resposta ganha `next_cursor` (null quando acabou) e `has_more`; os campos antigos não mudam.

const LIST_SAFETY_CAP = 200;
const LIST_MAX_LIMIT = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseListPage(query = {}) {
  const rawLimit = query?.limit;
  let limit = LIST_SAFETY_CAP;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== "") {
    const n = Number.parseInt(String(rawLimit), 10);
    if (Number.isFinite(n) && n >= 1) limit = Math.min(n, LIST_MAX_LIMIT);
  }

  const rawCursor = query?.cursor;
  if (rawCursor === undefined || rawCursor === null || rawCursor === "") {
    return { limit, cursor: null };
  }
  const cursor = String(rawCursor).trim();
  if (!UUID_RE.test(cursor)) return { error: "cursor inválido" };
  return { limit, cursor };
}

// Página a partir de `limit + 1` linhas já na ordem de entrega: a linha a mais só diz
// que há continuação. `fromEnd` = a linha a mais está no começo (listas cronológicas
// paginadas para trás, como mensagens: a página são as mais recentes, em ordem crescente).
function finishListPage(rows, limit, idKey, { fromEnd = false } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const has_more = list.length > limit;
  let items = list;
  if (has_more) items = fromEnd ? list.slice(list.length - limit) : list.slice(0, limit);
  const edge = fromEnd ? items[0] : items[items.length - 1];
  const next_cursor = has_more && edge ? String(edge[idKey]) : null;
  return { items, next_cursor, has_more };
}

module.exports = { LIST_SAFETY_CAP, LIST_MAX_LIMIT, parseListPage, finishListPage };
