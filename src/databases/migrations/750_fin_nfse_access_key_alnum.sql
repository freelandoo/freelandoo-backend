-- Projeto B (B11): a chave de acesso da NFS-e no leiaute 1.02 pode ter letra (a 1ª nota da produção restrita, em
-- 11/12/2026, saiu com "...0036Y81"). A 747 aceitava só 50 dígitos: a nota emitida não conseguiria ser gravada.
ALTER TABLE public.tb_fin_nfse_queue DROP CONSTRAINT IF EXISTS tb_fin_nfse_queue_access_key_chk;
ALTER TABLE public.tb_fin_nfse_queue ADD CONSTRAINT tb_fin_nfse_queue_access_key_chk
  CHECK (access_key IS NULL OR access_key ~ '^[0-9A-Za-z]{50}$');
