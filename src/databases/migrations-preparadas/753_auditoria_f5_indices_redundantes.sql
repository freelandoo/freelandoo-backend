-- 753_auditoria_f5_indices_redundantes.sql — PREPARADA, NÃO APLICADA (auditoria global F5, 2026-12-15)
--
-- Remove índices cujas colunas são PREFIXO de outro índice btree da mesma
-- tabela com o MESMO predicado (o maior atende tudo que o menor atendia).
-- Nenhum é único/PK nem é citado pelo código. Ganho: escrita mais barata em
-- cada INSERT/UPDATE e menos disco/cache. Achados no banco local, que está
-- atrasado em relação à produção (migrations 474+ não aplicadas ali).
--
-- ANTES de aplicar: rodar em produção (só leitura) a consulta de
-- docs/auditoria-global/f5-banco.md § "Índices redundantes" e só manter aqui
-- as linhas que aparecerem lá também (o índice "maior" precisa existir em
-- produção). Rodar À MÃO, fora de transação (psql autocommit); o runner NÃO
-- aplica este arquivo (fica fora de src/databases/migrations/).
--
-- ROLLBACK: cada DROP tem, logo acima, o CREATE original (rodar com
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS).

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_avail_rules_profile ON public.tb_profile_availability_rules USING btree (id_profile);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_avail_rules_profile;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_avail_overrides_profile_date ON public.tb_profile_availability_overrides USING btree (id_profile, override_date);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_avail_overrides_profile_date;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_profile_service_profile ON public.tb_profile_service USING btree (id_profile) WHERE (deleted_at IS NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_profile_service_profile;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_clan_member_clan ON public.tb_clan_member USING btree (id_clan_profile);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_clan_member_clan;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_tb_service_request_response_profile ON public.tb_service_request_response USING btree (id_profile, status);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_tb_service_request_response_profile;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_tb_service_request_response_request ON public.tb_service_request_response USING btree (id_request);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_tb_service_request_response_request;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_entity_follows_status_lookup ON public.entity_follows USING btree (follower_type, follower_id, target_type, target_id) WHERE (deleted_at IS NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_entity_follows_status_lookup;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_xp_events_profile ON public.subprofile_xp_events USING btree (id_profile, created_at DESC);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_xp_events_profile;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_lessons_module ON public.course_lessons USING btree (module_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_lessons_module;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_lesson_materials_lesson ON public.course_lesson_materials USING btree (lesson_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_lesson_materials_lesson;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_lesson_questions_lesson ON public.course_lesson_questions USING btree (lesson_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_lesson_questions_lesson;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_lesson_question_options_question ON public.course_lesson_question_options USING btree (question_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_lesson_question_options_question;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_feed_publications_course ON public.course_feed_publications USING btree (course_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_feed_publications_course;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_feed_publications_portfolio_item ON public.course_feed_publications USING btree (portfolio_item_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_feed_publications_portfolio_item;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_minor_machine_access_user ON public.minor_machine_access USING btree (minor_user_id);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_minor_machine_access_user;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_profile_product_profile ON public.tb_profile_product USING btree (id_profile) WHERE (deleted_at IS NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_profile_product_profile;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_course_request_response_request ON public.tb_course_request_response USING btree (id_course_request);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_course_request_response_request;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_chat_read_user ON public.tb_chat_read USING btree (id_user);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_chat_read_user;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_api_connection_user_active ON public.tb_api_connection USING btree (id_user) WHERE ((status)::text = 'active'::text);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_api_connection_user_active;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_profile_bookings_profile_date ON public.tb_profile_bookings USING btree (id_profile, booking_date) WHERE ((status)::text <> ALL ((ARRAY['canceled'::character varying, 'expired'::character varying])::text[]));
DROP INDEX CONCURRENTLY IF EXISTS public.idx_profile_bookings_profile_date;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_content_referral_token ON public.tb_content_referral USING btree (visitor_token) WHERE (id_user_visitor IS NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_content_referral_token;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_residence_unit_block ON public.tb_residence_unit USING btree (id_block) WHERE (id_block IS NOT NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_residence_unit_block;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_residence_member_unit_live ON public.tb_residence_member USING btree (id_unit) WHERE (ended_at IS NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_residence_member_unit_live;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_residence_review_residence ON public.tb_residence_review USING btree (id_residence);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_residence_review_residence;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_bookings_origin_community ON public.tb_profile_bookings USING btree (id_origin_community) WHERE (id_origin_community IS NOT NULL);
DROP INDEX CONCURRENTLY IF EXISTS public.idx_bookings_origin_community;

-- rollback: CREATE INDEX CONCURRENTLY IF NOT EXISTS ix_company_source_company ON public.tb_company_source USING btree (id_company);
DROP INDEX CONCURRENTLY IF EXISTS public.ix_company_source_company;

