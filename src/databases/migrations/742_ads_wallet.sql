-- 742 — Anúncios com carteira em R$ (Projeto B, fatia B4; master D11)
--
-- O impulso de hoje (mig 461) cobra campanha a campanha no checkout e devolve o
-- que sobra como CRÉDITO (tb_ads_credit). Ele continua igual. Esta migration
-- acrescenta o segundo jeito de pagar anúncio:
--
--   tb_ads_wallet          saldo em R$ por usuário (nunca negativo)
--   tb_ads_wallet_tx       extrato (+/−) com dedupe por (kind, source_id)
--   tb_ads_wallet_topup    recarga por Pix (mín. R$10): a RECEITA é reconhecida
--                          aqui (livro SALE pelo gancho do confirmador, fluxo
--                          `ads_wallet_topup`)
--   tb_ads_wallet_refund   devolução do saldo não gasto (estorno parcial da
--                          recarga no gateway; livro ADS_REFUND, imposto negativo)
--   tb_ads_campaign        + funding ('checkout' = impulso antigo | 'wallet'),
--                          spent_cents, paused_at, paused_reason e o estado
--                          'draft'. Os estados ficam em minúsculas na mesma
--                          coluna do impulso (draft/active/paused/completed/
--                          canceled = DRAFT/ACTIVE/PAUSED/COMPLETED/CANCELED da
--                          master); a API da carteira devolve em maiúsculas.
--
-- Consumo: cada impressão de campanha `wallet` debita a carteira na hora, numa
-- transação com FOR UPDATE na campanha e na carteira; pausada não consome.
-- Idempotente.

CREATE TABLE IF NOT EXISTS public.tb_ads_wallet (
  id_user       UUID PRIMARY KEY REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  balance_cents BIGINT NOT NULL DEFAULT 0 CONSTRAINT chk_ads_wallet_balance CHECK (balance_cents >= 0),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.tb_ads_wallet_topup (
  id_topup            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_user             UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  amount_cents        BIGINT NOT NULL CONSTRAINT chk_ads_topup_amount CHECK (amount_cents >= 1000),
  status              TEXT NOT NULL DEFAULT 'PENDING'
                        CONSTRAINT chk_ads_topup_status CHECK (status IN ('PENDING','PAID','EXPIRED')),
  session_id          TEXT UNIQUE,          -- id da intenção (é o source_id da SALE no livro)
  provider_payment_id TEXT,                 -- payment do gateway (o estorno é sobre ele)
  refunded_cents      BIGINT NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at             TIMESTAMPTZ,
  CONSTRAINT chk_ads_topup_refunded CHECK (refunded_cents >= 0 AND refunded_cents <= amount_cents)
);
CREATE INDEX IF NOT EXISTS idx_ads_topup_user ON public.tb_ads_wallet_topup (id_user, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ads_topup_payment ON public.tb_ads_wallet_topup (provider_payment_id) WHERE provider_payment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.tb_ads_wallet_refund (
  id_refund    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  id_user      UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  id_topup     UUID NOT NULL REFERENCES public.tb_ads_wallet_topup(id_topup),
  amount_cents BIGINT NOT NULL CONSTRAINT chk_ads_refund_amount CHECK (amount_cents > 0),
  status       TEXT NOT NULL DEFAULT 'PENDING'
                 CONSTRAINT chk_ads_refund_status CHECK (status IN ('PENDING','DONE','FAILED')),
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_ads_refund_topup ON public.tb_ads_wallet_refund (id_topup) WHERE status = 'PENDING';

-- Extrato. amount_cents com sinal; balance_after = saldo logo depois.
--   TOPUP (+)  recarga paga              source_id = id_topup
--   SPEND (−)  consumo de campanha       source_id = <id_campaign>:<spent antes>
--   REFUND (−) devolução pedida          source_id = id_refund
--   REFUND_REVERT (+) devolução recusada source_id = id_refund
--   PROVIDER_REFUND (−) estorno feito fora daqui (painel do gateway) source_id = <id_topup>:<acumulado>
CREATE TABLE IF NOT EXISTS public.tb_ads_wallet_tx (
  id_tx         BIGSERIAL PRIMARY KEY,
  id_user       UUID NOT NULL REFERENCES public.tb_user(id_user) ON DELETE CASCADE,
  kind          TEXT NOT NULL CONSTRAINT chk_ads_wallet_tx_kind
                  CHECK (kind IN ('TOPUP','SPEND','REFUND','REFUND_REVERT','PROVIDER_REFUND')),
  amount_cents  BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  source_id     TEXT NOT NULL,
  id_campaign   UUID REFERENCES public.tb_ads_campaign(id_campaign) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_ads_wallet_tx_dedupe UNIQUE (kind, source_id),
  CONSTRAINT chk_ads_wallet_tx_sign CHECK (
    (kind IN ('TOPUP','REFUND_REVERT') AND amount_cents > 0) OR
    (kind IN ('SPEND','REFUND','PROVIDER_REFUND') AND amount_cents < 0))
);
CREATE INDEX IF NOT EXISTS idx_ads_wallet_tx_user ON public.tb_ads_wallet_tx (id_user, id_tx DESC);

-- Campanha: funding + gasto em R$ + estado DRAFT.
ALTER TABLE public.tb_ads_campaign ADD COLUMN IF NOT EXISTS funding TEXT NOT NULL DEFAULT 'checkout';
ALTER TABLE public.tb_ads_campaign ADD COLUMN IF NOT EXISTS spent_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.tb_ads_campaign ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_ads_campaign ADD COLUMN IF NOT EXISTS paused_reason TEXT NULL;
ALTER TABLE public.tb_ads_campaign DROP CONSTRAINT IF EXISTS tb_ads_campaign_funding_chk;
ALTER TABLE public.tb_ads_campaign ADD CONSTRAINT tb_ads_campaign_funding_chk CHECK (funding IN ('checkout', 'wallet'));
ALTER TABLE public.tb_ads_campaign DROP CONSTRAINT IF EXISTS tb_ads_campaign_spent_chk;
ALTER TABLE public.tb_ads_campaign ADD CONSTRAINT tb_ads_campaign_spent_chk CHECK (spent_cents >= 0 AND spent_cents <= budget_cents);
ALTER TABLE public.tb_ads_campaign DROP CONSTRAINT IF EXISTS tb_ads_campaign_status_chk;
ALTER TABLE public.tb_ads_campaign ADD CONSTRAINT tb_ads_campaign_status_chk
  CHECK (status IN ('draft', 'pending_payment', 'active', 'paused', 'completed', 'canceled', 'expired', 'refunded', 'rejected'));
CREATE INDEX IF NOT EXISTS idx_ads_campaign_wallet_owner ON public.tb_ads_campaign (id_user) WHERE funding = 'wallet';

-- Rota do fluxo novo: receita própria no MP, categoria ADS, mínimo R$10.
INSERT INTO public.tb_payment_route (flow_type, rail, revenue_stream, platform_fee_percent, min_amount_cents, max_amount_cents) VALUES
  ('ads_wallet_topup',        'mp', 'ADS',             0, 1000, 5000000)
ON CONFLICT (flow_type) DO NOTHING;
