-- =============================================================================
-- Migration 476: MEU MUNDO — LOJA DE FRAGMENTOS do Laboratório de Criogenia
-- =============================================================================
-- Pedido do Alex (02/12/2026): a Dra. Nívea vende FRAGMENTOS DE CÁPSULA dos
-- personagens jogáveis (especiais e deuses), em Esmeralda, com teto de 10 por
-- personagem por dia (Brasília). Uma linha por compra:
--   • `key` = chave do pedido (clique duplo / reenvio não compra duas vezes);
--   • `day` = o dia de Brasília da compra (o teto soma `qty` do dia);
--   • `price` = Esmeralda paga no total (0 para admin).
-- O fragmento entra na mochila (tb_mm_gear + livro tb_mm_item_ledger) na mesma
-- transação. Regra: features/meu-mundo/characters/rules.ts FRAGMENT_SHOP (front)
-- → src/utils/meuMundoCharacters.js (gerado).
-- =============================================================================

CREATE TABLE IF NOT EXISTS tb_mm_fragment_buy (
  id_buy      BIGSERIAL PRIMARY KEY,
  id_user     UUID        NOT NULL REFERENCES tb_user(id_user) ON DELETE CASCADE,
  species     TEXT        NOT NULL,
  item_id     TEXT        NOT NULL,
  qty         INTEGER     NOT NULL CHECK (qty > 0),
  price       INTEGER     NOT NULL CHECK (price >= 0),
  day         DATE        NOT NULL,
  key         TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mm_fragment_buy_key ON tb_mm_fragment_buy (id_user, key);
CREATE INDEX IF NOT EXISTS ix_mm_fragment_buy_day ON tb_mm_fragment_buy (id_user, day, species);
