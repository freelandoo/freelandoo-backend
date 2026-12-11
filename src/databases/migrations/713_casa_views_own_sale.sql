-- 713 — Conveniência da Casa Views é VENDA PRÓPRIA da plataforma (Projeto A, fatia A14c).
--
-- Decisão do dono (11/12): o participante não recebe nada da venda — ele fica com o PRODUTO. A casa (a plataforma)
-- fica com 100% do valor, menos a tarifa do gateway e a comissão do afiliado (que é despesa nossa, paga à parte).
-- Pela regra de roteamento (dinheiro nosso → Mercado Pago; dinheiro de terceiro → custódia), este fluxo NÃO vai para
-- o trilho de custódia: não há subconta de participante, split nem garantia.
--
--  • Categoria de receita NOVA `GOODS_SALE` (venda de mercadoria): o produto é físico (lanche, item da loja da casa).
--    Mercadoria é ICMS / Simples Anexo I e a nota é NF-e, não NFS-e — sem item da LC 116 e sem código de serviço.
--    needs_accountant = true: o contador confirma o enquadramento.
--  • Rota `casa_participant_order`: de `legacy_mp_holdback` / INTERMEDIATION para `mp` / GOODS_SALE. Só troca se a
--    linha ainda estiver como a mig 740 semeou (não pisa em ajuste feito no painel).
--
-- O livro grava a venda pelo gancho central de receita própria (base 100%); a fila de NFS-e não recebe GOODS_SALE.
-- Idempotente.

INSERT INTO public.tb_tax_stream (revenue_stream, label, lc116_item, simples_anexo, needs_accountant, note) VALUES
  ('GOODS_SALE', 'Venda de mercadoria (Conveniência da Casa Views)', NULL, 'I', true,
   'Mercadoria: ICMS, Simples Anexo I. Nota = NF-e (não NFS-e). Confirmar com o contador.')
ON CONFLICT (revenue_stream) DO NOTHING;

INSERT INTO public.tb_payment_route (flow_type, rail, revenue_stream, platform_fee_percent, min_amount_cents, max_amount_cents) VALUES
  ('casa_participant_order', 'mp', 'GOODS_SALE', 0, 0, NULL)
ON CONFLICT (flow_type) DO UPDATE
   SET rail = EXCLUDED.rail, revenue_stream = EXCLUDED.revenue_stream, updated_at = now()
 WHERE public.tb_payment_route.rail = 'legacy_mp_holdback'
   AND public.tb_payment_route.revenue_stream = 'INTERMEDIATION';
