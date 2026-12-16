-- =============================================================================
-- Migration 781: MEU MUNDO — liga a tela de servidores (S14b)
-- =============================================================================
-- Liga a flag `mm_server_select` (criada DESLIGADA na 779). Hoje o jogo só abre
-- para Administrator (GET /meu-mundo/admin/neighborhood e as rotas do jogo exigem
-- o papel no servidor) e a flag só é lida dentro do jogo (lista de servidores e
-- "ir até o amigo" no chat). Ligada, portanto, só quem é admin vê a tela.
-- ATENÇÃO: antes de abrir o jogo ao público, decidir se a tela segue ligada.
-- Idempotente (só liga; não mexe em nada se a flag já estiver ligada).
-- =============================================================================

UPDATE public.tb_feature_flag
   SET is_enabled = TRUE
 WHERE flag_key = 'mm_server_select'
   AND is_enabled = FALSE;
