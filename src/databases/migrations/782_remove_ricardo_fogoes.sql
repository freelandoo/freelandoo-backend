-- =============================================================================
-- Migration 782: remove o site do cliente Ricardo Fogões (pedido do Alex, 16/12)
-- =============================================================================
-- O cliente encerrou a relação: o tema autoral `ricardo-fogoes` saiu do código
-- (back e front) e o domínio saiu da hospedagem. Aqui sai o que ficou no banco:
-- domínios, site, oferta/pedido de site gerenciado e a própria comunidade
-- (c479a9d7-…), que leva o resto por CASCADE.
--
-- ⚠️ Cada passo num bloco próprio que só AVISA se falhar: isto roda no boot do
-- Railway, e uma FK RESTRICT inesperada na comunidade (venda, repasse) não pode
-- derrubar o servidor. Se a comunidade não sair, o site e os domínios já saíram
-- e o aviso fica no log do deploy.
-- Idempotente: rodar de novo não encontra nada e não faz nada.

DO $$
DECLARE
  rf CONSTANT uuid := 'c479a9d7-ae12-48c4-8fd1-5908de453221';
BEGIN
  BEGIN
    DELETE FROM public.tb_community_domain WHERE id_profile = rf;
    DELETE FROM public.tb_managed_site_offer WHERE id_profile = rf;
    DELETE FROM public.tb_managed_site_request WHERE id_profile = rf;
    DELETE FROM public.tb_community_site WHERE id_profile = rf;
  EXCEPTION WHEN others THEN
    RAISE NOTICE '782: site/dominios nao sairam: %', SQLERRM;
  END;

  -- Qualquer site que ainda aponte para o tema removido volta ao construtor
  -- (template NULL) em vez de pedir ao front um tema que ele não tem mais.
  BEGIN
    UPDATE public.tb_community_site SET template = NULL, template_data = '{}'::jsonb
     WHERE template = 'ricardo-fogoes';
  EXCEPTION WHEN others THEN
    RAISE NOTICE '782: tema orfao nao zerado: %', SQLERRM;
  END;

  BEGIN
    DELETE FROM public.tb_profile WHERE id_profile = rf;
  EXCEPTION WHEN others THEN
    RAISE NOTICE '782: comunidade nao saiu: %', SQLERRM;
  END;
END $$;
