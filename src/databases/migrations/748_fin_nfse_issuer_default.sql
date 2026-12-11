-- 748 — Prestador padrão da NFS-e (Projeto B, B11).
--
-- O certificado A1 que chegou é da PJ CODEWORKS DESENVOLVIMENTO DE SOFTWARE LTDA (CNPJ 66.276.281/0001-18), a mesma
-- da conta-mãe do Asaas. Fica como prestador padrão SÓ onde ainda está vazio, e continua marcado como "falta o
-- contador" (needs_accountant) até confirmarem que é essa a empresa emissora. Município, inscrição municipal e
-- códigos de serviço seguem vazios. A chave `nfse_emissao_automatica` não é tocada (segue DESLIGADA).

INSERT INTO public.tb_fin_nfse_issuer (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

UPDATE public.tb_fin_nfse_issuer
   SET cnpj = '66276281000118', needs_accountant = true, updated_at = now()
 WHERE id = 1 AND cnpj IS NULL;

UPDATE public.tb_fin_nfse_issuer
   SET legal_name = 'PJ CODEWORKS DESENVOLVIMENTO DE SOFTWARE LTDA', updated_at = now()
 WHERE id = 1 AND legal_name IS NULL;
