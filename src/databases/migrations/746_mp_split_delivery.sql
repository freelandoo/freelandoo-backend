-- 746 — Delivery no Split 1:1 (Projeto B, fatia B10, 11/12/2026).
--
--  • tb_seller_account ganha a CONTA CONECTADA do entregador no trilho mp_split (OAuth). Os dois tokens ficam
--    SELADOS (utils/secretBox, a mesma cifra da chave da subconta); o valor aberto nunca vai a banco, log ou resposta.
--    mp_status: CONNECTED = pode receber; REAUTH = a renovação falhou e a pessoa precisa conectar de novo
--    (nunca cobrar com o token da plataforma no lugar).
--  • tb_mp_oauth_state: o `state` de uso único do OAuth (10 min), preso a quem pediu, com o code_verifier do PKCE
--    selado. Tabela e não memória: o callback pode cair noutra instância.
--  • tb_mp_split_charge: uma linha por cobrança criada no nome do entregador. O aviso do gateway acha a corrida por
--    aqui, mesmo depois de o chamado ter sido solto (o chamado zera os campos de pagamento ao voltar para a fila).
--  • tb_community_delivery_request.charge_rail: 'mp_split' marca a corrida cobrada no nome de quem entrega.
--
-- A rota `community_delivery` continua em legacy_mp_holdback: quem liga o trilho novo é o painel fiscal
-- (PUT /admin/fiscal/routes/community_delivery {rail:'mp_split'}), depois da prova real com dinheiro.
-- Aditiva e idempotente.

ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_user_id TEXT NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_access_token_enc TEXT NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_refresh_token_enc TEXT NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_token_expires_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_scope TEXT NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_live_mode BOOLEAN NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_status TEXT NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_connected_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS mp_refreshed_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_seller_account_mp_status') THEN
    ALTER TABLE public.tb_seller_account ADD CONSTRAINT chk_seller_account_mp_status
      CHECK (mp_status IS NULL OR mp_status IN ('CONNECTED','REAUTH'));
  END IF;
  -- Conectada existe inteira: id da conta e token de acesso nascem juntos.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_seller_account_mp_whole') THEN
    ALTER TABLE public.tb_seller_account ADD CONSTRAINT chk_seller_account_mp_whole CHECK (
      (mp_user_id IS NULL AND mp_access_token_enc IS NULL AND mp_status IS NULL)
      OR (mp_user_id IS NOT NULL AND mp_access_token_enc IS NOT NULL AND mp_status IS NOT NULL)
    );
  END IF;
END $$;

-- Uma conta do gateway, um usuário daqui (a mesma conta não recebe por dois perfis).
CREATE UNIQUE INDEX IF NOT EXISTS ux_seller_account_mp_user
  ON public.tb_seller_account (mp_user_id) WHERE mp_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.tb_mp_oauth_state (
  state              TEXT PRIMARY KEY,
  id_user            UUID NOT NULL,
  code_verifier_enc  TEXT NOT NULL,
  return_to          TEXT NULL,
  expires_at         TIMESTAMPTZ NOT NULL,
  used_at            TIMESTAMPTZ NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_mp_oauth_state_user ON public.tb_mp_oauth_state (id_user, created_at DESC);

CREATE TABLE IF NOT EXISTS public.tb_mp_split_charge (
  payment_id         TEXT PRIMARY KEY,
  flow_type          TEXT NOT NULL,
  source_id          TEXT NOT NULL,
  id_seller          UUID NOT NULL,
  mp_user_id         TEXT NOT NULL,
  payer_user_id      UUID NULL,
  amount_cents       INTEGER NOT NULL CHECK (amount_cents > 0),
  application_fee_cents INTEGER NOT NULL CHECK (application_fee_cents >= 0),
  status             TEXT NOT NULL DEFAULT 'pending',
  live_mode          BOOLEAN NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_mp_split_charge_fee CHECK (application_fee_cents < amount_cents)
);
CREATE INDEX IF NOT EXISTS ix_mp_split_charge_source ON public.tb_mp_split_charge (flow_type, source_id);

ALTER TABLE public.tb_community_delivery_request ADD COLUMN IF NOT EXISTS charge_rail TEXT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_delivery_charge_rail') THEN
    ALTER TABLE public.tb_community_delivery_request ADD CONSTRAINT chk_delivery_charge_rail
      CHECK (charge_rail IS NULL OR charge_rail IN ('mp_split'));
  END IF;
END $$;
