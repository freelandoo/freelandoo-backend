-- 747 — Emissão automática de NFS-e pelo Emissor Nacional (Projeto B, fatia B11).
--
-- A fila (tb_fin_nfse_queue, migs 740/743) ganha o rastro da emissão: id da DPS (série + número, fixos depois de
-- reservados, para a retentativa nunca gerar nota em dobro), chave de acesso de 50 dígitos, ambiente, tentativas e o
-- pedido de cancelamento quando a venda é estornada por inteiro depois da nota emitida.
--
-- tb_fin_nfse_issuer: dados do prestador (Freelandoo) que o leiaute pede e o painel de contabilidade não tem
-- (inscrição municipal, município IBGE, regime do Simples na DPS). Linha única, nasce VAZIA: o contador preenche.
-- tb_tax_stream ganha o código de tributação municipal (cTribMun, 3 dígitos) e o NBS (cNBS, 9 dígitos);
-- o código nacional (cTribNac, 6 dígitos) continua em nfse_service_code.
--
-- Chave `nfse_emissao_automatica` no Painel de Controle, nasce DESLIGADA e é lida fail-closed.

ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS dps_id             TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS dps_serie          TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS dps_number         BIGINT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS emission_env       TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS emission_state     TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS emission_attempts  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS last_attempt_at    TIMESTAMPTZ;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS next_attempt_at    TIMESTAMPTZ;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS access_key         TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS processed_at       TIMESTAMPTZ;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS nfse_xml           TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS cancel_status      TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS cancel_requested_at TIMESTAMPTZ;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS canceled_at        TIMESTAMPTZ;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS cancel_error       TEXT;

ALTER TABLE public.tb_fin_nfse_queue DROP CONSTRAINT IF EXISTS tb_fin_nfse_queue_emission_env_chk;
ALTER TABLE public.tb_fin_nfse_queue ADD CONSTRAINT tb_fin_nfse_queue_emission_env_chk
  CHECK (emission_env IS NULL OR emission_env IN ('homologacao','producao'));
ALTER TABLE public.tb_fin_nfse_queue DROP CONSTRAINT IF EXISTS tb_fin_nfse_queue_emission_state_chk;
ALTER TABLE public.tb_fin_nfse_queue ADD CONSTRAINT tb_fin_nfse_queue_emission_state_chk
  CHECK (emission_state IS NULL OR emission_state IN ('SENDING','RETRY','DONE','REJECTED'));
ALTER TABLE public.tb_fin_nfse_queue DROP CONSTRAINT IF EXISTS tb_fin_nfse_queue_cancel_status_chk;
ALTER TABLE public.tb_fin_nfse_queue ADD CONSTRAINT tb_fin_nfse_queue_cancel_status_chk
  CHECK (cancel_status IS NULL OR cancel_status IN ('PENDING','DONE','ERROR'));
-- Nota emitida pela API sempre tem chave de 50 dígitos.
ALTER TABLE public.tb_fin_nfse_queue DROP CONSTRAINT IF EXISTS tb_fin_nfse_queue_access_key_chk;
ALTER TABLE public.tb_fin_nfse_queue ADD CONSTRAINT tb_fin_nfse_queue_access_key_chk
  CHECK (access_key IS NULL OR access_key ~ '^[0-9]{50}$');

CREATE UNIQUE INDEX IF NOT EXISTS ux_fin_nfse_queue_dps_id ON public.tb_fin_nfse_queue (dps_id) WHERE dps_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_fin_nfse_queue_access_key ON public.tb_fin_nfse_queue (access_key) WHERE access_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_fin_nfse_queue_cancel ON public.tb_fin_nfse_queue (cancel_status) WHERE cancel_status = 'PENDING';

-- Número da DPS: sequência única (lacunas são aceitas pelo leiaute; repetir não é).
CREATE SEQUENCE IF NOT EXISTS public.seq_fin_nfse_dps_number START 1;

-- ─── Prestador ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tb_fin_nfse_issuer (
  id               SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  cnpj             TEXT CHECK (cnpj IS NULL OR cnpj ~ '^[0-9]{14}$'),
  im               TEXT CHECK (im IS NULL OR length(im) BETWEEN 1 AND 15),
  legal_name       TEXT,
  municipio_ibge   TEXT CHECK (municipio_ibge IS NULL OR municipio_ibge ~ '^[0-9]{7}$'),
  op_simp_nac      TEXT NOT NULL DEFAULT '3' CHECK (op_simp_nac IN ('1','2','3')),
  reg_ap_trib_sn   TEXT DEFAULT '1' CHECK (reg_ap_trib_sn IS NULL OR reg_ap_trib_sn IN ('1','2','3')),
  reg_esp_trib     TEXT NOT NULL DEFAULT '0' CHECK (reg_esp_trib IN ('0','1','2','3','4','5','6','9')),
  -- pAliq (alíquota do ISS na DPS): obrigatória ou proibida conforme o convênio do município. Vazio = não informa.
  iss_aliquota_pct NUMERIC(5,2) CHECK (iss_aliquota_pct IS NULL OR (iss_aliquota_pct >= 0 AND iss_aliquota_pct < 100)),
  -- pTotTribSN (alíquota do Simples na nota). Vazio = indTotTrib 0 (não informar, Decreto 8.264/2014).
  tot_trib_sn_pct  NUMERIC(5,2) CHECK (tot_trib_sn_pct IS NULL OR (tot_trib_sn_pct >= 0 AND tot_trib_sn_pct < 100)),
  serie_homologacao TEXT NOT NULL DEFAULT '900' CHECK (serie_homologacao ~ '^[0-9]{1,5}$'),
  serie_producao    TEXT NOT NULL DEFAULT '1'   CHECK (serie_producao ~ '^[0-9]{1,5}$'),
  needs_accountant BOOLEAN NOT NULL DEFAULT true,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO public.tb_fin_nfse_issuer (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.tb_tax_stream ADD COLUMN IF NOT EXISTS nfse_municipal_code TEXT;
ALTER TABLE public.tb_tax_stream ADD COLUMN IF NOT EXISTS nfse_nbs_code       TEXT;

-- ─── Chave — nasce DESLIGADA ────────────────────────────────────────────────
INSERT INTO public.tb_feature_flag (flag_key, is_enabled, label, description)
VALUES (
  'nfse_emissao_automatica', FALSE, 'NFS-e: emissão automática (Emissor Nacional)',
  'Ligada: a varredura emite pela API do Emissor Nacional as notas PENDENTES com documento do tomador e cancela as emitidas cuja venda foi estornada por inteiro. Desligada: só a exportação manual para o contador (B6). Ligar só com certificado A1, município e códigos de serviço confirmados pelo contador.'
)
ON CONFLICT (flag_key) DO NOTHING;
