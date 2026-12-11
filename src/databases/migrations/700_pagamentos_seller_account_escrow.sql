-- 700 — Pagamentos, trilho de custódia (Projeto A, fatia A1, 10/12/2026). Só tabelas; nada lê nem grava ainda.
--
--  • tb_seller_account: a CONTA DE RECEBIMENTO de quem vende (dinheiro de terceiro cai na subconta dele, nunca na
--    conta da empresa). Esta migration cria só a parte da subconta de custódia + o documento; as colunas da conta
--    conectada do outro trilho entram na faixa de migrations do Projeto B.
--    A chave da subconta fica SELADA (utils/secretBox, a mesma cifra dos outros segredos recuperáveis) em
--    asaas_api_key_enc; o valor aberto nunca vai a banco, log ou resposta de rota.
--  • tb_escrow_hold: uma linha por pagamento intermediado em garantia (8 dias). O estado da garantia do lado do
--    gateway é lido por consulta (getEscrow), não pelo aviso de split.
--
-- Sem FK para tb_user, de propósito (mesmo critério da 490): apagar uma conta não pode depender de mexer no
-- histórico de dinheiro de terceiros, e uma garantia em curso tem que sobreviver para ser liberada ou estornada.
-- Aditiva e idempotente.

CREATE TABLE IF NOT EXISTS public.tb_seller_account (
  id_user            UUID PRIMARY KEY,
  asaas_account_id   TEXT NULL,
  asaas_wallet_id    TEXT NULL,
  asaas_api_key_enc  TEXT NULL,
  asaas_status       TEXT NULL,
  escrow_enabled     BOOLEAN NOT NULL DEFAULT false,
  escrow_days_to_expire INTEGER NULL,
  doc_number         TEXT NOT NULL,
  doc_type           TEXT NOT NULL,
  birth_date         DATE NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_seller_account_asaas_status') THEN
    ALTER TABLE public.tb_seller_account ADD CONSTRAINT chk_seller_account_asaas_status
      CHECK (asaas_status IS NULL OR asaas_status IN ('PENDING','AWAITING_DOCS','APPROVED','REJECTED','BLOCKED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_seller_account_doc') THEN
    ALTER TABLE public.tb_seller_account ADD CONSTRAINT chk_seller_account_doc CHECK (
      (doc_type = 'CPF'  AND doc_number ~ '^[0-9]{11}$') OR
      (doc_type = 'CNPJ' AND doc_number ~ '^[0-9]{14}$')
    );
  END IF;
  -- A subconta, quando existe, existe inteira: id, carteira e chave nascem juntos na mesma resposta.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_seller_account_asaas_whole') THEN
    ALTER TABLE public.tb_seller_account ADD CONSTRAINT chk_seller_account_asaas_whole CHECK (
      (asaas_account_id IS NULL AND asaas_wallet_id IS NULL AND asaas_api_key_enc IS NULL)
      OR (asaas_account_id IS NOT NULL AND asaas_wallet_id IS NOT NULL AND asaas_api_key_enc IS NOT NULL)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_seller_account_escrow_days') THEN
    ALTER TABLE public.tb_seller_account ADD CONSTRAINT chk_seller_account_escrow_days
      CHECK (escrow_days_to_expire IS NULL OR escrow_days_to_expire BETWEEN 1 AND 365);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_seller_account_asaas_account
  ON public.tb_seller_account (asaas_account_id) WHERE asaas_account_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_seller_account_asaas_wallet
  ON public.tb_seller_account (asaas_wallet_id) WHERE asaas_wallet_id IS NOT NULL;
-- Um documento, uma conta de recebimento (antifraude: o mesmo CPF não abre duas subcontas por perfis diferentes).
CREATE UNIQUE INDEX IF NOT EXISTS ux_seller_account_doc
  ON public.tb_seller_account (doc_type, doc_number);

CREATE TABLE IF NOT EXISTS public.tb_escrow_hold (
  id_hold            BIGSERIAL PRIMARY KEY,
  flow_type          TEXT NOT NULL,
  source_id          TEXT NOT NULL,
  seller_user_id     UUID NOT NULL,
  buyer_user_id      UUID NOT NULL,
  asaas_payment_id   TEXT NOT NULL,
  asaas_escrow_id    TEXT NULL,
  amount_cents       BIGINT NOT NULL,
  platform_fee_cents BIGINT NOT NULL DEFAULT 0,
  release_at         TIMESTAMPTZ NOT NULL,
  status             TEXT NOT NULL DEFAULT 'HELD',
  dispute_opened_at  TIMESTAMPTZ NULL,
  dispute_reason     TEXT NULL,
  resolved_by        UUID NULL,
  resolved_at        TIMESTAMPTZ NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_escrow_hold_status') THEN
    ALTER TABLE public.tb_escrow_hold ADD CONSTRAINT chk_escrow_hold_status
      CHECK (status IN ('HELD','DISPUTED','RELEASED','REFUNDED'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_escrow_hold_amounts') THEN
    ALTER TABLE public.tb_escrow_hold ADD CONSTRAINT chk_escrow_hold_amounts
      CHECK (amount_cents > 0 AND platform_fee_cents >= 0 AND platform_fee_cents <= amount_cents);
  END IF;
  -- Contestação tem data e motivo; decisão tem quem e quando.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_escrow_hold_dispute') THEN
    ALTER TABLE public.tb_escrow_hold ADD CONSTRAINT chk_escrow_hold_dispute CHECK (
      (status <> 'DISPUTED' OR (dispute_opened_at IS NOT NULL AND dispute_reason IS NOT NULL))
      AND (status NOT IN ('RELEASED','REFUNDED') OR resolved_at IS NOT NULL)
    );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_escrow_hold_payment ON public.tb_escrow_hold (asaas_payment_id);
-- Um pedido, uma garantia (o webhook repetido não abre a segunda).
CREATE UNIQUE INDEX IF NOT EXISTS ux_escrow_hold_source ON public.tb_escrow_hold (flow_type, source_id);
CREATE INDEX IF NOT EXISTS ix_escrow_hold_due ON public.tb_escrow_hold (status, release_at);
CREATE INDEX IF NOT EXISTS ix_escrow_hold_seller ON public.tb_escrow_hold (seller_user_id, status);
CREATE INDEX IF NOT EXISTS ix_escrow_hold_buyer ON public.tb_escrow_hold (buyer_user_id, status);
