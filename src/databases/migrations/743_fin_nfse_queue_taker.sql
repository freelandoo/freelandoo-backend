-- 743 — Fila de NFS-e (Projeto B, fatia B6): tomador gravado na fila.
--
-- A fila nasceu vazia na 740. A partir daqui o LedgerService põe nela, NA MESMA
-- transação, toda venda (SALE) com base de imposto acima de zero — comissão 0%
-- (personagens do Meu Mundo) tem base zero e fica de fora.
--
-- Tomador (D17), guardado como retrato na hora da venda:
--   'payment' — CPF/CNPJ que o pagador informou no Mercado Pago (já vem no livro);
--   'profile' — sem ele, o CPF do cadastro do comprador (tb_user.cpf);
--   'seller'  — intermediação: a nota da comissão sai contra o vendedor/prestador.
-- Sem documento nenhum, a linha fica PENDING com error = 'missing_taker_doc'.

ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS taker_doc        TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS taker_name       TEXT;
ALTER TABLE public.tb_fin_nfse_queue ADD COLUMN IF NOT EXISTS taker_doc_source TEXT;

ALTER TABLE public.tb_fin_nfse_queue DROP CONSTRAINT IF EXISTS tb_fin_nfse_queue_taker_source_chk;
ALTER TABLE public.tb_fin_nfse_queue ADD CONSTRAINT tb_fin_nfse_queue_taker_source_chk
  CHECK (taker_doc_source IS NULL OR taker_doc_source IN ('payment','profile','seller'));

-- Export por mês olha a data da venda (no livro); este índice serve o filtro por status.
CREATE INDEX IF NOT EXISTS ix_fin_nfse_queue_status_only ON public.tb_fin_nfse_queue (status);

-- Backfill: vendas tributáveis que já estão no livro e ainda não têm linha na fila.
-- Estornadas por inteiro entram já CANCELED.
INSERT INTO public.tb_fin_nfse_queue (id_ledger, status, taker_doc, taker_name, taker_doc_source, error)
SELECT l.id_ledger,
       CASE WHEN COALESCE(r.refunded, 0) >= l.gross_amount_cents THEN 'CANCELED' ELSE 'PENDING' END,
       t.doc, t.name, t.src,
       CASE WHEN t.doc IS NULL THEN 'missing_taker_doc' END
  FROM public.tb_fin_ledger l
  LEFT JOIN public.tb_user u ON u.id_user = l.buyer_user_id
  LEFT JOIN LATERAL (
    SELECT -SUM(x.gross_amount_cents) AS refunded
      FROM public.tb_fin_ledger x
     WHERE x.reverses_id_ledger = l.id_ledger
  ) r ON true
  CROSS JOIN LATERAL (
    SELECT CASE
             WHEN l.revenue_stream IN ('INTERMEDIATION','DELIVERY_FEE','CHARACTER_MARKETPLACE_FEE')
               THEN NULLIF(regexp_replace(COALESCE(l.seller_doc, ''), '\D', '', 'g'), '')
             ELSE COALESCE(NULLIF(regexp_replace(COALESCE(l.taker_doc, ''), '\D', '', 'g'), ''), u.cpf)
           END AS doc,
           CASE
             WHEN l.revenue_stream IN ('INTERMEDIATION','DELIVERY_FEE','CHARACTER_MARKETPLACE_FEE') THEN NULL
             ELSE COALESCE(l.taker_name, u.nome)
           END AS name,
           CASE
             WHEN l.revenue_stream IN ('INTERMEDIATION','DELIVERY_FEE','CHARACTER_MARKETPLACE_FEE')
               THEN CASE WHEN NULLIF(l.seller_doc, '') IS NOT NULL THEN 'seller' END
             WHEN NULLIF(regexp_replace(COALESCE(l.taker_doc, ''), '\D', '', 'g'), '') IS NOT NULL THEN 'payment'
             WHEN u.cpf IS NOT NULL THEN 'profile'
           END AS src
  ) t
 WHERE l.entry_kind = 'SALE'
   AND l.platform_gross_revenue_cents > 0
ON CONFLICT (id_ledger) DO NOTHING;
