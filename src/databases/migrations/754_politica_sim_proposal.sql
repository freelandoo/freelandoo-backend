-- =============================================================================
-- Migration 754: POLÍTICA — Simulador, Legislativo (fatia A4)
-- =============================================================================
-- Proposta do prefeito virtual: projeto de lei (pl), alteração orçamentária
-- (orcamento) ou ato administrativo de rotina (ato). Documento fictício gerado
-- pelo servidor por template; cada revisão (a emenda é a 2ª) fica em
-- `revisions` com o seu hash e nunca muda. A Câmara simulada vota na primeira
-- meia-noite de São Paulo depois do protocolo (`submitted_at`).
-- Máquina de estados: draft → generated → submitted → frozen → validating →
-- approved | rejected | amended → accepted → (nova votação) → executing →
-- completed | cancelled.
-- Número único por sessão × tipo (a sessão já é por temporada). `client_key`
-- = idempotência do POST (repetir a chamada devolve a mesma proposta).
-- Aditiva: rollback = DROP TABLE public.tb_pol_sim_proposal.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.tb_pol_sim_proposal (
  id               BIGSERIAL PRIMARY KEY,
  session_id       BIGINT NOT NULL REFERENCES public.tb_pol_sim_session(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL CHECK (kind IN ('pl', 'orcamento', 'ato')),
  sector           TEXT NOT NULL,
  number           INTEGER NOT NULL,
  code             TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('draft', 'generated', 'submitted', 'frozen', 'validating', 'approved',
                     'rejected', 'amended', 'accepted', 'executing', 'completed', 'cancelled')),
  changes          JSONB NOT NULL,
  revisions        JSONB NOT NULL DEFAULT '[]'::jsonb,
  amendment        JSONB NULL,
  opinion          JSONB NULL,
  trail            JSONB NOT NULL DEFAULT '[]'::jsonb,
  cost_initial_cents BIGINT NOT NULL DEFAULT 0,
  cost_monthly_cents BIGINT NOT NULL DEFAULT 0,
  magnitude        NUMERIC NOT NULL DEFAULT 0,
  duration_months  INTEGER NOT NULL DEFAULT 1,
  client_key       TEXT NULL,
  created_month    INTEGER NOT NULL DEFAULT 0,
  executed_month   INTEGER NULL,
  submitted_at     TIMESTAMPTZ NULL,
  voted_at         TIMESTAMPTZ NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_pol_sim_proposal_number
  ON public.tb_pol_sim_proposal (session_id, kind, number);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pol_sim_proposal_client_key
  ON public.tb_pol_sim_proposal (session_id, client_key) WHERE client_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_pol_sim_proposal_session_status
  ON public.tb_pol_sim_proposal (session_id, status);
