-- =============================================================================
-- Migration 787: BRASIL DE TODOS — a plataforma Política muda de nome
-- =============================================================================
-- Mesma linha singleton, mesmo slug e mesma modalidade interna ('politics'):
-- posts, anúncios, cidades e indicadores seguem onde estão. Só muda o que a
-- pessoa lê. O simulador saiu do produto: some a chave dele no painel.
-- ⚠️ O texto TEM QUE BATER com PLATFORM_SEED em PlatformStorage.js.
-- =============================================================================

UPDATE public.tb_profile
   SET display_name = 'Brasil de Todos',
       bio = 'Diferentes histórias. Um país em comum.'
 WHERE community_kind = 'politics'
   AND is_community = TRUE
   AND deleted_at IS NULL;

UPDATE public.tb_feature_flag
   SET label = 'Brasil de Todos (plataforma)',
       description = 'Comunidade nacional Brasil de Todos: feed, Minha Cidade, municípios e ranking de indicadores.'
 WHERE flag_key = 'politica';

DELETE FROM public.tb_feature_flag WHERE flag_key = 'politics_sim_3d';
