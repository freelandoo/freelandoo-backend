-- 740 — Pagamentos em dois trilhos, base do Projeto B (fatia B1).
--
-- Seis tabelas que respondem, venda a venda: por qual trilho o dinheiro passa,
-- quanto é receita NOSSA (base do imposto), quanto é de terceiro, quanto é
-- tarifa e quanto de imposto reservar.
--
--   tb_payment_route   rota por fluxo (metadata.type) — a única chave de liga/desliga do trilho
--   tb_tax_stream      categoria de receita → item LC 116 / CNAE / anexo do Simples
--   tb_tax_profile     regime com vigência (nunca editar linha antiga: fechar e abrir outra)
--   tb_tax_month       folha e receita declarada por mês (Fator R e RBT12; o admin digita)
--   tb_fin_ledger      livro transação a transação, IMUTÁVEL (correção = linha de estorno)
--   tb_fin_nfse_queue  fila de NFS-e (status muda; a linha do livro não)
--
-- Nada aqui muda o comportamento de cobrança de hoje: as rotas nascem no trilho
-- atual de cada fluxo (`mp` ou `legacy_mp_holdback`). A única rota nova é a venda
-- de personagens do Meu Mundo (`mm_char_sale`, Asaas com custódia, 0%).

-- ─── Categorias de receita ──────────────────────────────────────────────────
-- Item LC 116, CNAE e anexo são PROVISÓRIOS: `needs_accountant = true` até o
-- contador confirmar pelo painel fiscal (B3). Receitas de anexos diferentes são
-- segregadas no PGDAS-D — é para isso que o livro guarda a categoria.
CREATE TABLE IF NOT EXISTS public.tb_tax_stream (
  revenue_stream    TEXT PRIMARY KEY,
  label             TEXT NOT NULL,
  lc116_item        TEXT,
  cnae              TEXT,
  simples_anexo     TEXT CHECK (simples_anexo IN ('I','II','III','IV','V','III_V')),
  nfse_service_code TEXT,
  needs_accountant  BOOLEAN NOT NULL DEFAULT true,
  note              TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.tb_tax_stream (revenue_stream, label, lc116_item, simples_anexo, note) VALUES
  ('DIGITAL_LICENSE',           'Cessão de uso de item digital (Gold, XP, manifestação, holograma)', '1.05',  'III_V', 'STF ADIs 1.945/5.659: ISS, nunca ICMS. Anexo III ou V pelo Fator R.'),
  ('SUBSCRIPTION',              'Assinatura e funções (premium, funções, selo)',                     '1.05',  'III_V', 'Provisório: 1.05 ou 1.09.'),
  ('DIGITAL_SERVICE',           'Serviço digital (atendimento por IA, acesso a bancos)',             '1.03',  'III_V', 'Provisório: 1.03 ou 1.05.'),
  ('ADS',                       'Veiculação de publicidade na internet (anúncios)',                  '17.25', 'III',   'Receita reconhecida na recarga (D11).'),
  ('SPACE_RENTAL',              'Aluguel de espaço/vaga (slots de espaço, clã, comunidade, condomínio)', '17.25', 'III', 'Provisório: 17.25 ou 1.03.'),
  ('INTERMEDIATION',            'Intermediação (comissão sobre venda de terceiro)',                  '10.05', 'III',   'Tomador da nossa nota = vendedor/prestador, não o comprador.'),
  ('DELIVERY_FEE',              'Intermediação de entrega (taxa do delivery)',                       '10.05', 'III',   'Tomador = entregador.'),
  ('CHARACTER_MARKETPLACE_FEE', 'Intermediação da venda de personagens do Meu Mundo',                '10.05', 'III',   'Comissão 0% hoje: base zero, sem nota.')
ON CONFLICT (revenue_stream) DO NOTHING;

-- ─── Rota por fluxo ─────────────────────────────────────────────────────────
-- platform_fee_percent em PONTOS PERCENTUAIS (3 = 3%), como as settings atuais.
-- Nos trilhos `mp` e `legacy_mp_holdback` a taxa daqui é REFERÊNCIA: cada fluxo
-- legado continua lendo a própria settings até ser migrado; quando o trilho vira
-- `asaas_escrow`, a taxa daqui passa a mandar (o Projeto A copia o valor na migração).
CREATE TABLE IF NOT EXISTS public.tb_payment_route (
  flow_type                TEXT PRIMARY KEY,
  rail                     TEXT NOT NULL CHECK (rail IN ('mp','mp_split','asaas_escrow','legacy_mp_holdback')),
  revenue_stream           TEXT NOT NULL REFERENCES public.tb_tax_stream(revenue_stream),
  platform_fee_percent     NUMERIC(6,4) NOT NULL DEFAULT 0 CHECK (platform_fee_percent >= 0 AND platform_fee_percent < 100),
  platform_fee_fixed_cents INT NOT NULL DEFAULT 0 CHECK (platform_fee_fixed_cents >= 0),
  min_amount_cents         INT NOT NULL DEFAULT 1000 CHECK (min_amount_cents >= 0),
  max_amount_cents         INT CHECK (max_amount_cents IS NULL OR max_amount_cents > 0),
  escrow_release_days      INT NOT NULL DEFAULT 8 CHECK (escrow_release_days BETWEEN 0 AND 60),
  tax_pricing_mode         TEXT NOT NULL DEFAULT 'INCLUSIVE' CHECK (tax_pricing_mode IN ('INCLUSIVE','GROSS_UP')),
  updated_by               BIGINT,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (max_amount_cents IS NULL OR max_amount_cents >= min_amount_cents)
);

-- Os 25 fluxos do confirmador no trilho de hoje + a venda de personagens.
-- Receita própria (100% nossa) no MP: o mínimo do Asaas não se aplica (0).
INSERT INTO public.tb_payment_route (flow_type, rail, revenue_stream, platform_fee_percent, min_amount_cents, max_amount_cents) VALUES
  ('polen_purchase',          'mp', 'DIGITAL_LICENSE', 0, 0, NULL),
  ('xp_boost',                'mp', 'DIGITAL_LICENSE', 0, 0, NULL),
  ('manifestation',           'mp', 'DIGITAL_LICENSE', 0, 0, NULL),
  ('casa_hologram',           'mp', 'DIGITAL_LICENSE', 0, 0, NULL),
  ('function_purchase',       'mp', 'SUBSCRIPTION',    0, 0, NULL),
  ('premium',                 'mp', 'SUBSCRIPTION',    0, 0, NULL),
  ('verified_badge',          'mp', 'SUBSCRIPTION',    0, 0, NULL),
  ('atendimento_ia',          'mp', 'DIGITAL_SERVICE', 0, 0, NULL),
  ('bank_access',             'mp', 'DIGITAL_SERVICE', 0, 0, NULL),
  ('ads_impulso',             'mp', 'ADS',             0, 0, NULL),
  ('space_slot',              'mp', 'SPACE_RENTAL',    0, 0, NULL),
  ('clan_slot',               'mp', 'SPACE_RENTAL',    0, 0, NULL),
  ('community_slot',          'mp', 'SPACE_RENTAL',    0, 0, NULL),
  ('condo_listing_slot',      'mp', 'SPACE_RENTAL',    0, 0, NULL),
  -- Intermediados: ainda no holdback antigo (D2: cada um migra quando o Projeto A virar a rota).
  ('profile_product_order',   'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('store_cart',              'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('booking_deposit',         'legacy_mp_holdback', 'INTERMEDIATION', 3, 0, NULL),
  ('community_listing_order', 'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('course_purchase',         'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('community_membership',    'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('feed_bau',                'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('vaquinha_sponsorship',    'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('academy_fee',             'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('casa_participant_order',  'legacy_mp_holdback', 'INTERMEDIATION', 0, 0, NULL),
  ('community_delivery',      'legacy_mp_holdback', 'DELIVERY_FEE',   3, 0, NULL),
  -- Venda de personagens em R$ (D13): Asaas com custódia, comissão 0%, R$10–R$2.000.
  ('mm_char_sale',            'asaas_escrow',       'CHARACTER_MARKETPLACE_FEE', 0, 1000, 200000)
ON CONFLICT (flow_type) DO NOTHING;

-- ─── Perfil tributário com vigência ─────────────────────────────────────────
-- valid_to é o ÚLTIMO dia de vigência (inclusive). Duas vigências nunca se
-- sobrepõem (EXCLUDE). Trocar de regime = fechar a linha atual e abrir outra.
CREATE TABLE IF NOT EXISTS public.tb_tax_profile (
  id_tax_profile BIGSERIAL PRIMARY KEY,
  regime         TEXT NOT NULL CHECK (regime IN ('SIMPLES_NACIONAL','LUCRO_PRESUMIDO','LUCRO_REAL')),
  valid_from     DATE NOT NULL,
  valid_to       DATE,
  rate_source    TEXT NOT NULL DEFAULT 'SIMPLES_EFFECTIVE' CHECK (rate_source IN ('SIMPLES_EFFECTIVE','MANUAL')),
  rate_override  NUMERIC(7,5) CHECK (rate_override IS NULL OR (rate_override >= 0 AND rate_override < 1)),
  iss_rate NUMERIC(7,5), pis_rate NUMERIC(7,5), cofins_rate NUMERIC(7,5),
  irpj_rate NUMERIC(7,5), csll_rate NUMERIC(7,5), cbs_rate NUMERIC(7,5), ibs_rate NUMERIC(7,5),
  note           TEXT,
  created_by     BIGINT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (rate_source <> 'MANUAL' OR rate_override IS NOT NULL),
  CONSTRAINT ex_tax_profile_no_overlap EXCLUDE USING gist
    (daterange(valid_from, COALESCE(valid_to, 'infinity'::date), '[]') WITH &&)
);

INSERT INTO public.tb_tax_profile (regime, valid_from, rate_source, note)
SELECT 'SIMPLES_NACIONAL', DATE '2026-01-01', 'SIMPLES_EFFECTIVE', 'Perfil inicial (mig 740). Alíquota efetiva do Simples pelo RBT12.'
WHERE NOT EXISTS (SELECT 1 FROM public.tb_tax_profile);

-- ─── Folha e receita declarada por mês ──────────────────────────────────────
-- ym = 'AAAAMM'. Receita declarada NULL = o motor usa a soma do livro naquele mês.
CREATE TABLE IF NOT EXISTS public.tb_tax_month (
  ym                     CHAR(6) PRIMARY KEY CHECK (ym ~ '^[0-9]{4}(0[1-9]|1[0-2])$'),
  payroll_cents          BIGINT NOT NULL DEFAULT 0 CHECK (payroll_cents >= 0),
  revenue_cents_declared BIGINT CHECK (revenue_cents_declared IS NULL OR revenue_cents_declared >= 0),
  updated_by             BIGINT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── Livro financeiro (imutável) ────────────────────────────────────────────
-- Sinal: SALE / ADS_SPEND / ESCROW_RELEASE com valores ≥ 0; REFUND / CHARGEBACK /
-- ADS_REFUND com valores ≤ 0 (imposto negativo = devolução deduzida no mês).
-- gateway_fee_cents NULL = tarifa ainda não apurada (≠ zero!); aí o líquido também é NULL.
-- A alíquota aplicada fica gravada: mês fechado nunca muda quando a tabela muda.
CREATE TABLE IF NOT EXISTS public.tb_fin_ledger (
  id_ledger                    BIGSERIAL PRIMARY KEY,
  entry_kind                   TEXT NOT NULL CHECK (entry_kind IN ('SALE','REFUND','CHARGEBACK','ADS_SPEND','ADS_REFUND','ESCROW_RELEASE')),
  flow_type                    TEXT NOT NULL,
  source_id                    TEXT NOT NULL,
  rail                         TEXT NOT NULL CHECK (rail IN ('mp','mp_split','asaas_escrow','legacy_mp_holdback')),
  provider_payment_id          TEXT,
  revenue_stream               TEXT NOT NULL REFERENCES public.tb_tax_stream(revenue_stream),
  occurred_at                  TIMESTAMPTZ NOT NULL,
  gross_amount_cents           BIGINT NOT NULL,
  third_party_amount_cents     BIGINT NOT NULL DEFAULT 0,
  gateway_fee_cents            BIGINT,
  gateway_fee_payer            TEXT CHECK (gateway_fee_payer IN ('platform','seller')),
  platform_gross_revenue_cents BIGINT NOT NULL,
  tax_rate_applied             NUMERIC(7,5) NOT NULL CHECK (tax_rate_applied >= 0 AND tax_rate_applied < 1),
  tax_provision_cents          BIGINT NOT NULL,
  anexo_applied                TEXT,
  cbs_rate                     NUMERIC(7,5) NOT NULL DEFAULT 0,
  ibs_rate                     NUMERIC(7,5) NOT NULL DEFAULT 0,
  cbs_amount_cents             BIGINT NOT NULL DEFAULT 0,
  ibs_amount_cents             BIGINT NOT NULL DEFAULT 0,
  platform_net_revenue_cents   BIGINT,
  id_tax_profile               BIGINT REFERENCES public.tb_tax_profile(id_tax_profile),
  taker_doc                    TEXT,
  taker_name                   TEXT,
  seller_doc                   TEXT,
  buyer_user_id                BIGINT,
  item_ref                     TEXT,
  reverses_id_ledger           BIGINT REFERENCES public.tb_fin_ledger(id_ledger),
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_fin_ledger_idem UNIQUE (entry_kind, flow_type, source_id),
  CONSTRAINT chk_fin_ledger_sign CHECK (
    (entry_kind IN ('SALE','ADS_SPEND','ESCROW_RELEASE')
       AND gross_amount_cents >= 0 AND third_party_amount_cents >= 0 AND platform_gross_revenue_cents >= 0)
    OR
    (entry_kind IN ('REFUND','CHARGEBACK','ADS_REFUND')
       AND gross_amount_cents <= 0 AND third_party_amount_cents <= 0 AND platform_gross_revenue_cents <= 0)
  ),
  CONSTRAINT chk_fin_ledger_split CHECK (platform_gross_revenue_cents = gross_amount_cents - third_party_amount_cents
                                         OR entry_kind IN ('ADS_SPEND','ESCROW_RELEASE'))
);

CREATE INDEX IF NOT EXISTS ix_fin_ledger_occurred ON public.tb_fin_ledger (occurred_at);
CREATE INDEX IF NOT EXISTS ix_fin_ledger_stream_occurred ON public.tb_fin_ledger (revenue_stream, occurred_at);
CREATE INDEX IF NOT EXISTS ix_fin_ledger_reverses ON public.tb_fin_ledger (reverses_id_ledger) WHERE reverses_id_ledger IS NOT NULL;

CREATE OR REPLACE FUNCTION public.fn_fin_ledger_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'tb_fin_ledger é imutável (% recusado): corrija com uma linha de estorno', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_fin_ledger_immutable ON public.tb_fin_ledger;
CREATE TRIGGER trg_fin_ledger_immutable
  BEFORE UPDATE OR DELETE ON public.tb_fin_ledger
  FOR EACH ROW EXECUTE FUNCTION public.fn_fin_ledger_immutable();

DROP TRIGGER IF EXISTS trg_fin_ledger_no_truncate ON public.tb_fin_ledger;
CREATE TRIGGER trg_fin_ledger_no_truncate
  BEFORE TRUNCATE ON public.tb_fin_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION public.fn_fin_ledger_immutable();

-- ─── Fila de NFS-e ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_fin_nfse_queue (
  id_nfse     BIGSERIAL PRIMARY KEY,
  id_ledger   BIGINT NOT NULL UNIQUE REFERENCES public.tb_fin_ledger(id_ledger),
  status      TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','EXPORTED','ISSUED','CANCELED','ERROR')),
  nfse_number TEXT,
  issued_at   TIMESTAMPTZ,
  exported_at TIMESTAMPTZ,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_fin_nfse_queue_status ON public.tb_fin_nfse_queue (status, created_at);
