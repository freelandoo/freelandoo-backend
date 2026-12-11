-- 701 — Pagamentos, trilho de custódia (Projeto A, fatia A4, 10/12/2026): o CADASTRO da conta de recebimento.
--
--  • asaas_kyc: as quatro partes da análise do gateway (dados comerciais, conta bancária, documentos, geral), como
--    vieram da última consulta ou aviso. `asaas_status` continua sendo o resumo que o resto do backend lê
--    (APPROVED = pode receber).
--  • asaas_status_checked_at: quando a situação foi lida pela última vez (a tela consulta de novo se estiver velha).
--  • asaas_webhook_id: o aviso cadastrado NA SUBCONTA. Sem ele as cobranças dela são pagas e ninguém aqui fica
--    sabendo (o aviso da conta-mãe não recebe o que a subconta cobra). NULL = cadastrar de novo na próxima leitura.
--
-- Aditiva e idempotente.

ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS asaas_kyc JSONB NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS asaas_status_checked_at TIMESTAMPTZ NULL;
ALTER TABLE public.tb_seller_account ADD COLUMN IF NOT EXISTS asaas_webhook_id TEXT NULL;
