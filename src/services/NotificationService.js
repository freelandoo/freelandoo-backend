const pool = require("../databases");
const NotificationStorage = require("../storages/NotificationStorage");
const ExpiringStorage = require("../storages/ExpiringStorage");
const realtime = require("../realtime/socket");
const { getProcessRole, runsSite } = require("../utils/processRole");
const { createLogger, runWithLogs } = require("../utils/logger");

const log = createLogger("NotificationService");

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function mapRow(row) {
  if (!row) return null;
  return {
    id_notification: row.id_notification,
    type: row.type,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    id_recipient_profile: row.id_recipient_profile,
    read_at: row.read_at,
    created_at: row.created_at,
    payload: row.payload || {},
    actor: row.id_actor_user
      ? {
          id_user: row.id_actor_user,
          username: row.actor_username,
          id_profile: row.id_actor_profile,
          profile_display_name: row.actor_profile_display_name,
          profile_avatar_url: row.actor_profile_avatar_url,
        }
      : null,
  };
}

/**
 * Cria notificacao fire-and-forget. Erros sao logados e engolidos para nao
 * derrubar a transacao principal que causou a notificacao.
 */
async function safeNotify(data) {
  try {
    if (!data?.id_recipient_user) return null;
    if (
      data.id_actor_user &&
      String(data.id_actor_user) === String(data.id_recipient_user)
    ) {
      // não notifica o próprio ator
      return null;
    }
    const row = await NotificationStorage.insert(pool, data);
    if (row) {
      try {
        // S8 (servidores do jogo): num processo sem socket.io (papel `game`) o aviso vai
        // ao site pela ponte; com socket.io (site/all) entrega direto, como sempre.
        const emit = runsSite(getProcessRole())
          ? realtime.emitToUser
          : (u, ev, p) => require("../realtime/gameBridge").toSiteUser(u, ev, p);
        emit(data.id_recipient_user, "notification:new", {
          type: data.type,
          id_notification: row.id_notification,
        });
        emit(data.id_recipient_user, "nav-counts:changed", {
          reason: "notification_new",
        });
      } catch {
        /* realtime é best-effort */
      }
    }
    return row;
  } catch (err) {
    log.warn("notify.failed", { type: data?.type, error: err?.message });
    return null;
  }
}

class NotificationService {
  static async list(user, query = {}) {
    return runWithLogs(
      log,
      "list",
      () => ({ id_user: user?.id_user, cursor: query?.cursor }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const result = await NotificationStorage.listForUser(pool, {
          id_recipient_user: user.id_user,
          cursor: query?.cursor,
          limit: query?.limit,
        });
        const unread = await NotificationStorage.countUnread(
          pool,
          user.id_user
        );
        return {
          items: result.items.map(mapRow),
          next_cursor: result.next_cursor,
          has_more: result.has_more,
          unread_count: unread,
        };
      }
    );
  }

  static async unreadCount(user) {
    return runWithLogs(
      log,
      "unreadCount",
      () => ({ id_user: user?.id_user }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const unread = await NotificationStorage.countUnread(
          pool,
          user.id_user
        );
        return { unread_count: unread };
      }
    );
  }

  static async markAllRead(user) {
    return runWithLogs(
      log,
      "markAllRead",
      () => ({ id_user: user?.id_user }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const updated = await NotificationStorage.markAllRead(
          pool,
          user.id_user
        );
        return { updated };
      }
    );
  }

  /** Agendamentos ainda não vistos, para o modal "Novo agendamento". */
  static async pendingBookings(user) {
    if (!user?.id_user) return { error: "Usuário não autenticado" };
    const rows = await NotificationStorage.listUnreadBookings(pool, user.id_user);
    return { items: rows.map(mapRow) };
  }

  static async markOneRead(user, params) {
    return runWithLogs(
      log,
      "markOneRead",
      () => ({ id_user: user?.id_user, id_notification: params?.id_notification }),
      async () => {
        if (!user?.id_user) return { error: "Usuário não autenticado" };
        const id_notification = params?.id_notification;
        if (!id_notification || !UUID_RE.test(id_notification)) {
          return { error: "id_notification inválido" };
        }
        const updated = await NotificationStorage.markOneRead(pool, {
          id_notification,
          id_recipient_user: user.id_user,
        });
        if (!updated) return { error: "Notificação não encontrada" };
        return { notification: mapRow(updated) };
      }
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Helpers chamados por outros services (fire-and-forget).
  // ──────────────────────────────────────────────────────────────────────────

  static async notifyFollow({
    actor_user_id,
    actor_profile_id,
    target_profile_id,
  }) {
    if (!target_profile_id) return null;
    const recipient = await NotificationStorage.resolveProfileOwnerUserId(
      pool,
      target_profile_id
    );
    if (!recipient) return null;
    return safeNotify({
      id_recipient_user: recipient,
      id_recipient_profile: target_profile_id,
      type: "follow_received",
      id_actor_user: actor_user_id,
      id_actor_profile: actor_profile_id,
      entity_type: "profile",
      entity_id: target_profile_id,
      payload: {},
    });
  }

  static async notifyLike({
    actor_user_id,
    id_portfolio_item,
    id_profile,
  }) {
    if (!id_profile || !id_portfolio_item) return null;
    const recipient = await NotificationStorage.resolveProfileOwnerUserId(
      pool,
      id_profile
    );
    if (!recipient) return null;
    return safeNotify({
      id_recipient_user: recipient,
      id_recipient_profile: id_profile,
      type: "like_received",
      id_actor_user: actor_user_id,
      entity_type: "portfolio_item",
      entity_id: id_portfolio_item,
      payload: {},
    });
  }

  static async notifyComment({
    actor_user_id,
    id_portfolio_item,
    id_profile,
    content_preview,
  }) {
    if (!id_profile || !id_portfolio_item) return null;
    const recipient = await NotificationStorage.resolveProfileOwnerUserId(
      pool,
      id_profile
    );
    if (!recipient) return null;
    return safeNotify({
      id_recipient_user: recipient,
      id_recipient_profile: id_profile,
      type: "comment_received",
      id_actor_user: actor_user_id,
      entity_type: "portfolio_item",
      entity_id: id_portfolio_item,
      payload: {
        preview: typeof content_preview === "string"
          ? content_preview.slice(0, 140)
          : null,
      },
    });
  }

  static async notifyMessage({
    actor_user_id,
    actor_profile_id,
    recipient_profile_id,
    id_conversation,
    content_preview,
  }) {
    if (!recipient_profile_id || !id_conversation) return null;
    const recipient = await NotificationStorage.resolveProfileOwnerUserId(
      pool,
      recipient_profile_id
    );
    if (!recipient) return null;
    return safeNotify({
      id_recipient_user: recipient,
      id_recipient_profile: recipient_profile_id,
      type: "message_received",
      id_actor_user: actor_user_id,
      id_actor_profile: actor_profile_id,
      entity_type: "conversation",
      entity_id: id_conversation,
      payload: {
        preview: typeof content_preview === "string"
          ? content_preview.slice(0, 140)
          : null,
      },
    });
  }

  /**
   * Notificação de espelho para o responsável quando um menor recebe mensagem.
   * Idempotência: NÃO usa dedupe (cada mensagem vira 1 evento) — o stream para
   * o responsável reflete o tráfego real do menor.
   */
  static async notifySupervisedMessage({
    minor_user_id,
    minor_profile_id,
    responsible_user_id,
    actor_user_id,
    actor_profile_id,
    id_conversation,
    content_preview,
  }) {
    if (!responsible_user_id || !id_conversation) return null;
    return safeNotify({
      id_recipient_user: responsible_user_id,
      id_recipient_profile: null,
      type: "supervised_message_received",
      id_actor_user: actor_user_id,
      id_actor_profile: actor_profile_id,
      entity_type: "conversation",
      entity_id: id_conversation,
      payload: {
        preview: typeof content_preview === "string"
          ? content_preview.slice(0, 140)
          : null,
        minor_user_id,
        minor_profile_id,
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Comercial (Slice C): venda de produto, agendamento recebido, venda de curso.
  // Recipient é sempre o VENDEDOR/profissional (user). Idempotência fica a cargo
  // de quem chama (todos os 3 hooks só disparam na transição real do pagamento).
  // ──────────────────────────────────────────────────────────────────────────

  static async notifyProductSale({
    seller_user_id,
    seller_profile_id,
    buyer_user_id,
    id_order,
    amount_cents,
    product_title,
  }) {
    if (!seller_user_id || !id_order) return null;
    // ⚠️ `entity_id` é UUID e o pedido da Loja é BIGSERIAL: mandar o número
    // ali estourava "invalid input syntax for type uuid", o `safeNotify`
    // engolia o erro e a vendedora NUNCA recebia o aviso de venda — sem erro
    // nenhum aparecer (achado pela suíte do carrinho, mig 271). O número vai no
    // payload; o campo de entidade só recebe o que é UUID de verdade (o id do
    // carrinho). O sino leva a `/pagamentos` de qualquer forma.
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id_order));
    return safeNotify({
      id_recipient_user: seller_user_id,
      id_recipient_profile: seller_profile_id || null,
      type: "product_sale",
      id_actor_user: buyer_user_id || null,
      entity_type: isUuid ? "store_cart" : "product_order",
      entity_id: isUuid ? id_order : null,
      payload: {
        id_order: String(id_order),
        amount_cents: Number.isFinite(amount_cents) ? amount_cents : null,
        preview: typeof product_title === "string" ? product_title.slice(0, 140) : null,
      },
    });
  }

  static async notifyBookingReceived({
    owner_user_id,
    id_profile,
    id_booking,
    client_user_id,
    amount_cents,
    preview,
    booking,
  }) {
    if (!id_booking) return null;
    const recipient =
      owner_user_id ||
      (id_profile
        ? await NotificationStorage.resolveProfileOwnerUserId(pool, id_profile)
        : null);
    if (!recipient) return null;
    // O RESUMO DA RESERVA vai no payload (2026-10-31): é o que o modal "Novo
    // agendamento" mostra sem uma segunda requisição. Sem e-mail do cliente —
    // o modal não precisa dele.
    let summary = {};
    if (booking) {
      const date = booking.booking_date instanceof Date
        ? booking.booking_date.toISOString().slice(0, 10)
        : String(booking.booking_date || "").slice(0, 10);
      let agenda_href = id_profile ? `/account/profile/${id_profile}/agenda` : "/account";
      try {
        const biz = await NotificationStorage.findLedBusinessCommunity(
          pool, recipient, booking.id_origin_community
        );
        if (biz) agenda_href = `/comunidades/${biz}?aba=agenda`;
      } catch { /* sem negócio: fica a agenda do perfil */ }
      summary = {
        client_name: booking.client_name || null,
        service_name: booking.service_name_snapshot || null,
        booking_date: date || null,
        start_time: String(booking.start_time || "").slice(0, 5) || null,
        payment_status: booking.payment_status || null,
        agenda_href,
      };
    }
    return safeNotify({
      id_recipient_user: recipient,
      id_recipient_profile: id_profile,
      type: "booking_received",
      id_actor_user: client_user_id || null,
      entity_type: "booking",
      entity_id: id_booking,
      payload: {
        amount_cents: Number.isFinite(amount_cents) ? amount_cents : null,
        preview: typeof preview === "string" ? preview.slice(0, 140) : null,
        ...summary,
      },
    });
  }

  static async notifyCourseSale({
    owner_user_id,
    owner_profile_id,
    buyer_user_id,
    id_course,
    amount_cents,
    course_title,
  }) {
    if (!owner_user_id || !id_course) return null;
    return safeNotify({
      id_recipient_user: owner_user_id,
      id_recipient_profile: owner_profile_id || null,
      type: "course_sale",
      id_actor_user: buyer_user_id || null,
      entity_type: "course",
      entity_id: id_course,
      payload: {
        amount_cents: Number.isFinite(amount_cents) ? amount_cents : null,
        preview: typeof course_title === "string" ? course_title.slice(0, 140) : null,
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Chamados / O.S. (Slice D): um profissional respondeu ao seu chamado.
  // Recipient = quem abriu o chamado (requester). Chamado só na 1ª resposta
  // daquele perfil (quem chama checa que não havia resposta antes).
  // ──────────────────────────────────────────────────────────────────────────
  static async notifyServiceResponse({
    requester_user_id,
    responder_user_id,
    responder_profile_id,
    id_request,
    kind, // 'service' | 'course'
  }) {
    if (!requester_user_id || !id_request) return null;
    return safeNotify({
      id_recipient_user: requester_user_id,
      id_recipient_profile: null,
      type: "service_response_received",
      id_actor_user: responder_user_id || null,
      id_actor_profile: responder_profile_id || null,
      entity_type: "service_request",
      entity_id: id_request,
      payload: { kind: kind === "course" ? "course" : "service" },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Financeiro (Slice E): comissão de afiliado confirmada + avisos de expiração.
  // ──────────────────────────────────────────────────────────────────────────
  static async notifyAffiliateCommission({
    affiliate_user_id,
    id_conversion,
    amount_cents,
  }) {
    if (!affiliate_user_id || !id_conversion) return null;
    return safeNotify({
      id_recipient_user: affiliate_user_id,
      id_recipient_profile: null,
      type: "affiliate_commission_released",
      id_actor_user: null,
      entity_type: "affiliate_conversion",
      entity_id: id_conversion,
      payload: { amount_cents: Number.isFinite(amount_cents) ? amount_cents : null },
    });
  }

  /**
   * Aviso de expiração próxima (assinatura/premium/manifestação). Dedupe por
   * índice parcial (mig 152): no máximo 1 não-lido por (user, type, entity_id).
   * `expiringType` ∈ subscription_expiring | premium_expiring | manifestation_expiring.
   */
  static async notifyExpiring({
    recipient_user_id,
    expiringType,
    entity_id,
    days_left,
    label,
  }) {
    if (!recipient_user_id || !entity_id) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: null,
      type: expiringType,
      id_actor_user: null,
      entity_type: "expiration",
      entity_id,
      payload: {
        days_left: Number.isFinite(days_left) ? days_left : null,
        preview: typeof label === "string" ? label.slice(0, 140) : null,
      },
    });
  }

  /**
   * Varre assinatura/premium/manifestação que expiram em até `days` dias e
   * notifica os donos. Chamado por job agendado (Railway, não polling no front).
   * Dedupe via índice parcial (mig 152): re-rodar não cria duplicata não-lida.
   */
  static async sweepExpiring(days = 3) {
    return runWithLogs(
      log,
      "sweepExpiring",
      () => ({ days }),
      async () => {
        const daysLeft = (d) =>
          Math.max(1, Math.ceil((new Date(d).getTime() - Date.now()) / 86400000));
        let sent = 0;
        const groups = [
          ["subscription_expiring", await ExpiringStorage.subscriptionsExpiringSoon(days)],
          ["premium_expiring", await ExpiringStorage.premiumExpiringSoon(days)],
          ["manifestation_expiring", await ExpiringStorage.manifestationsExpiringSoon(days)],
        ];
        for (const [type, rows] of groups) {
          for (const row of rows) {
            const r = await NotificationService.notifyExpiring({
              recipient_user_id: row.id_user,
              expiringType: type,
              entity_id: row.entity_id,
              days_left: daysLeft(row.expires_at),
            });
            if (r) sent += 1;
          }
        }
        return { sent };
      }
    );
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Social extra (Slice F): clan e presente em live. Todos 1:1, fire-and-forget.
  // ──────────────────────────────────────────────────────────────────────────
  static async notifyClanInvite({
    invited_user_id,
    actor_user_id,
    id_clan_profile,
    clan_name,
  }) {
    if (!invited_user_id || !id_clan_profile) return null;
    return safeNotify({
      id_recipient_user: invited_user_id,
      id_recipient_profile: null,
      type: "clan_invite",
      id_actor_user: actor_user_id || null,
      entity_type: "clan",
      entity_id: id_clan_profile,
      payload: { preview: typeof clan_name === "string" ? clan_name.slice(0, 140) : null },
    });
  }

  /**
   * S8 (servidores do jogo): convite de um amigo para o servidor do jogo dele. O payload
   * leva o token (só o convidado o recebe) e o texto em i18n (`key` + `text` pt + `vars`).
   */
  static async notifyMmServerInvite({ invited_user_id, actor_user_id, payload }) {
    if (!invited_user_id || !payload) return null;
    return safeNotify({
      id_recipient_user: invited_user_id,
      id_recipient_profile: null,
      type: "mm_server_invite",
      id_actor_user: actor_user_id || null,
      entity_type: "mm_server",
      entity_id: null,
      payload,
    });
  }

  /**
   * Servidores do jogo S11: o vigia avisa TODOS os admins (`tb_user.is_admin`) no sino
   * (teto de servidores atingido, servidor que não ligou/desligou, falha na API).
   * `payload` = { key, text, vars, motivo, … }. Devolve quantos foram avisados.
   */
  static async notifyMmVigiaAlert({ payload }) {
    if (!payload) return 0;
    const { rows } = await pool.query("SELECT id_user FROM public.tb_user WHERE is_admin = true LIMIT 50");
    let n = 0;
    for (const r of rows) {
      const row = await safeNotify({
        id_recipient_user: r.id_user,
        id_recipient_profile: null,
        type: "mm_vigia_alert",
        id_actor_user: null,
        entity_type: "mm_server",
        entity_id: null,
        payload,
      });
      if (row) n++;
    }
    return n;
  }

  static async notifyClanMemberJoined({
    owner_user_id,
    id_clan_profile,
    member_user_id,
    member_profile_id,
  }) {
    if (!id_clan_profile) return null;
    const recipient =
      owner_user_id ||
      (await NotificationStorage.resolveProfileOwnerUserId(pool, id_clan_profile));
    if (!recipient) return null;
    return safeNotify({
      id_recipient_user: recipient,
      id_recipient_profile: id_clan_profile,
      type: "clan_member_joined",
      id_actor_user: member_user_id || null,
      id_actor_profile: member_profile_id || null,
      entity_type: "clan",
      entity_id: id_clan_profile,
      payload: {},
    });
  }

  static async notifyLiveGift({
    host_user_id,
    sender_user_id,
    id_live,
    gift_name,
    polens,
  }) {
    if (!host_user_id || !id_live) return null;
    return safeNotify({
      id_recipient_user: host_user_id,
      id_recipient_profile: null,
      type: "live_gift_received",
      id_actor_user: sender_user_id || null,
      entity_type: "live",
      entity_id: id_live,
      payload: {
        preview: typeof gift_name === "string" ? gift_name.slice(0, 60) : null,
        polens: Number.isFinite(polens) ? polens : null,
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Condomínio (migs 196/197). entity_id é UUID na tabela, então o alvo aqui é
  // sempre o id do condomínio; o id numérico (aviso, reivindicação, enquete)
  // viaja no payload para o deep-link.
  // ──────────────────────────────────────────────────────────────────────────

  // Reivindicação de unidade/vaga já ocupada → administradores decidem.
  static async notifyCondoClaimPending({
    admin_user_id,
    claimant_user_id,
    id_condo,
    id_claim,
    target_label,
    condo_name,
  }) {
    if (!admin_user_id || !id_condo) return null;
    return safeNotify({
      id_recipient_user: admin_user_id,
      id_recipient_profile: id_condo,
      type: "condo_claim_pending",
      id_actor_user: claimant_user_id || null,
      entity_type: "condo",
      entity_id: id_condo,
      payload: {
        id_claim: id_claim ?? null,
        target_label: typeof target_label === "string" ? target_label.slice(0, 60) : null,
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 120) : null,
      },
    });
  }

  // Decisão do administrador chega para quem reivindicou.
  static async notifyCondoClaimResolved({
    claimant_user_id,
    admin_user_id,
    id_condo,
    id_claim,
    status,
    target_label,
    condo_name,
  }) {
    if (!claimant_user_id || !id_condo) return null;
    return safeNotify({
      id_recipient_user: claimant_user_id,
      id_recipient_profile: id_condo,
      type: "condo_claim_resolved",
      id_actor_user: admin_user_id || null,
      entity_type: "condo",
      entity_id: id_condo,
      payload: {
        id_claim: id_claim ?? null,
        status: status || null,
        target_label: typeof target_label === "string" ? target_label.slice(0, 60) : null,
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 120) : null,
      },
    });
  }

  // Aviso direcionado a uma unidade/vaga: só o responsável recebe.
  static async notifyCondoNotice({
    recipient_user_id,
    author_user_id,
    id_condo,
    id_notice,
    target_label,
    preview,
    condo_name,
  }) {
    if (!recipient_user_id || !id_condo) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_condo,
      type: "condo_notice_received",
      id_actor_user: author_user_id || null,
      entity_type: "condo",
      entity_id: id_condo,
      payload: {
        id_notice: id_notice ?? null,
        target_label: typeof target_label === "string" ? target_label.slice(0, 60) : null,
        preview: typeof preview === "string" ? preview.slice(0, 140) : null,
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 120) : null,
      },
    });
  }

  // Enquete aberta: o modal já aparece no acesso, a notificação é o rastro.
  static async notifyCondoPollOpened({
    recipient_user_id,
    author_user_id,
    id_condo,
    id_poll,
    question,
    condo_name,
  }) {
    if (!recipient_user_id || !id_condo) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_condo,
      type: "condo_poll_opened",
      id_actor_user: author_user_id || null,
      entity_type: "condo",
      entity_id: id_condo,
      payload: {
        id_poll: id_poll ?? null,
        preview: typeof question === "string" ? question.slice(0, 140) : null,
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 120) : null,
      },
    });
  }

  /**
   * Notificação de pedido de permissão: menor pede ao responsável para
   * liberar um toggle (ex.: can_sell_courses).
   * Dedupe parcial em índice (vide mig 062) evita spam.
   */
  static async notifyPermissionRequest({
    minor_user_id,
    responsible_user_id,
    permission_key,
    note,
  }) {
    if (!responsible_user_id || !permission_key) return null;
    return safeNotify({
      id_recipient_user: responsible_user_id,
      id_recipient_profile: null,
      type: "parental_permission_request",
      id_actor_user: minor_user_id,
      id_actor_profile: null,
      entity_type: "minor",
      entity_id: null,
      payload: {
        permission_key,
        note: typeof note === "string" ? note.slice(0, 280) : null,
      },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Residência (mig 203). REGRA DE PRIVACIDADE (§11 do desenho territorial):
  // o corpo NUNCA cita endereço, unidade ou complemento. Quem recebe já sabe
  // onde mora; e uma notificação é justamente o lugar de onde o dado escapa
  // para push, e-mail e tela de bloqueio. Só viaja o id do vínculo, que a tela
  // resolve com a permissão de quem está olhando.
  // ──────────────────────────────────────────────────────────────────────────

  // Alguém diz morar na sua unidade → os co-moradores decidem.
  static async notifyResidenceClaimPending({
    recipient_user_id,
    actor_user_id,
    id_residence,
  }) {
    if (!recipient_user_id || !id_residence) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: null,
      type: "residence_claim_pending",
      id_actor_user: actor_user_id || null,
      entity_type: "residence",
      entity_id: null,
      payload: { id_residence: Number(id_residence) },
    });
  }

  static async notifyResidenceRecognized({
    recipient_user_id,
    actor_user_id,
    id_residence,
  }) {
    if (!recipient_user_id || !id_residence) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: null,
      type: "residence_recognized",
      id_actor_user: actor_user_id || null,
      entity_type: "residence",
      entity_id: null,
      payload: { id_residence: Number(id_residence) },
    });
  }

  // Contestação NÃO remove ninguém (§7.3) — por isso a notificação avisa que
  // há divergência, e não que a pessoa foi recusada.
  /**
   * Garantia de 8 dias (trilho de custódia): contestação aberta (→ vendedor), respondida (→ comprador),
   * decidida (→ os dois). O payload leva só o id da garantia e o necessário para a frase.
   */
  static async notifyEscrowDispute({ recipient_user_id, actor_user_id, type, id_hold, payload }) {
    const TYPES = ["escrow_dispute_opened", "escrow_dispute_answered", "escrow_dispute_decided"];
    if (!recipient_user_id || !id_hold || !TYPES.includes(type)) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: null,
      type,
      id_actor_user: actor_user_id || null,
      entity_type: "escrow_hold",
      entity_id: null,
      payload: { id_hold: Number(id_hold), ...(payload || {}) },
    });
  }

  static async notifyResidenceContested({
    recipient_user_id,
    actor_user_id,
    id_residence,
  }) {
    if (!recipient_user_id || !id_residence) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: null,
      type: "residence_contested",
      id_actor_user: actor_user_id || null,
      entity_type: "residence",
      entity_id: null,
      payload: { id_residence: Number(id_residence) },
    });
  }

  static async notifyResidenceProofDecided({
    recipient_user_id,
    actor_user_id,
    id_residence,
    approved,
  }) {
    if (!recipient_user_id || !id_residence) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: null,
      type: approved ? "residence_recognized" : "residence_ended",
      id_actor_user: actor_user_id || null,
      entity_type: "residence",
      entity_id: null,
      payload: { id_residence: Number(id_residence), by_proof: true },
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Condomínio no núcleo territorial (mig 206). MESMA regra de privacidade da
  // seção acima, e ela aperta mais aqui: no condomínio o vizinho conhece o
  // prédio, então citar "apto 302" na notificação diria a quem espia a tela de
  // bloqueio exatamente onde a disputa está acontecendo. Viajam só os ids.
  // ──────────────────────────────────────────────────────────────────────────

  // Alguém diz morar no SEU apartamento: você aceita como família ou contesta.
  static async notifyCondoFamilyRequest({
    recipient_user_id,
    actor_user_id,
    id_residence,
    id_condo,
    condo_name,
  }) {
    if (!recipient_user_id || !id_residence) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_condo || null,
      type: "condo_family_request",
      id_actor_user: actor_user_id || null,
      entity_type: "condo",
      entity_id: id_condo || null,
      payload: {
        id_residence: Number(id_residence),
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 80) : null,
      },
    });
  }

  // Contestação virou disputa: o síndico precisa saber, e os dois lados também.
  static async notifyCondoDisputeOpened({
    recipient_user_id,
    actor_user_id,
    id_condo,
    id_dispute,
    condo_name,
  }) {
    if (!recipient_user_id || !id_dispute) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_condo || null,
      type: "condo_dispute_opened",
      id_actor_user: actor_user_id || null,
      entity_type: "condo",
      entity_id: id_condo || null,
      payload: {
        id_dispute: Number(id_dispute),
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 80) : null,
      },
    });
  }

  // O comprovante chegou. Vai para o síndico — o arquivo NÃO viaja aqui, só o
  // aviso de que existe algo a assistir no painel.
  static async notifyCondoProofSubmitted({
    recipient_user_id,
    actor_user_id,
    id_condo,
    id_dispute,
    condo_name,
  }) {
    if (!recipient_user_id || !id_dispute) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_condo || null,
      type: "condo_proof_submitted",
      id_actor_user: actor_user_id || null,
      entity_type: "condo",
      entity_id: id_condo || null,
      payload: {
        id_dispute: Number(id_dispute),
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 80) : null,
      },
    });
  }

  /**
   * Eventos (E8, mig 769). O id do evento é BIGINT e `entity_id` é UUID: vai
   * no payload (`id_event`) e o front abre `/eventos/<id>`. Quem decide se a
   * pessoa quer o aviso (preferência + teto diário) é EventsNotifyService.
   */
  static async notifyEvent({ recipient_user_id, actor_user_id, type, id_event, payload }) {
    const TYPES = ["event_changed", "event_reminder", "event_friends_going", "event_recommended", "event_moderated"];
    if (!recipient_user_id || !id_event || !TYPES.includes(type)) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      type,
      id_actor_user: actor_user_id || null,
      entity_type: "event",
      entity_id: null,
      payload: { ...(payload || {}), id_event: Number(id_event) },
    });
  }

  static async notifyCondoDisputeDecided({
    recipient_user_id,
    actor_user_id,
    id_condo,
    id_dispute,
    approved,
    condo_name,
  }) {
    if (!recipient_user_id || !id_dispute) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_condo || null,
      type: "condo_dispute_decided",
      id_actor_user: actor_user_id || null,
      entity_type: "condo",
      entity_id: id_condo || null,
      payload: {
        id_dispute: Number(id_dispute),
        approved: !!approved,
        condo_name: typeof condo_name === "string" ? condo_name.slice(0, 80) : null,
      },
    });
  }
  /**
   * W6 — o número do WhatsApp dele está em apuros.
   *
   * ⚠️ QUEM PODE CORRIGIR É O DONO, e é por isso que este aviso existe. Na
   * fase 1 o número mora no WABA da Freelandoo: a punição direta (restrição,
   * ban) é dele, mas é a qualidade AGREGADA do portfólio que destrava o teto de
   * números para todo mundo. Guardar isto só num painel de admin faria a única
   * pessoa capaz de mudar o comportamento ser a última a saber.
   *
   * ⚠️ SEM ATOR, e não por esquecimento: quem "fez" isto é a Meta, não um
   * usuário — e `safeNotify` DESCARTA a notificação quando ator e destinatário
   * são a mesma pessoa. Carimbar o próprio dono como ator faria o aviso sumir
   * em silêncio, que é o modo de falhar mais caro possível para um alerta.
   *
   * O texto NÃO é montado aqui: o payload leva o EVENTO cru da Meta
   * (`FLAGGED`, `ACCOUNT_RESTRICTION`) e quem escreve a frase é a tela, que
   * fala os três idiomas. Frase gravada no banco nasce em português para
   * sempre.
   */
  static async notifyWhatsappQuality({
    recipient_user_id,
    id_instance,
    event,
    rating,
    status,
  }) {
    if (!recipient_user_id || !event) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      type: "whatsapp_quality_alert",
      entity_type: "whatsapp_instance",
      entity_id: id_instance || null,
      payload: {
        event: String(event).slice(0, 40),
        rating: rating ? String(rating).slice(0, 16) : null,
        status: status ? String(status).slice(0, 24) : null,
      },
    });
  }

  /**
   * ATENDENTE DE IA — a cota acabou (mig 263). Vai para o DONO, e o texto é
   * montado na tela a partir de `tier`/`limit` (a plataforma fala 3 idiomas).
   * Quem limita a um aviso por dia é o worker (`aiQuota.alreadyWarnedToday`).
   */
  static async notifyAiQuota({ recipient_user_id, tier, limit }) {
    if (!recipient_user_id) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      type: "ai_quota_reached",
      entity_type: "atendimento_ai",
      entity_id: null,
      payload: {
        tier: tier === "paid" ? "paid" : "free",
        limit: Number(limit) || 0,
      },
    });
  }

  /**
   * DELIVERY ENTRE VIZINHOS (mig 248) — os cinco momentos da corrida.
   *
   * ⚠️ UM MÉTODO PARA OS CINCO TIPOS, e não cinco métodos: o que muda entre
   * "abriram um chamado" e "confirmaram sua entrega" é o `type` e quem recebe;
   * o resto do payload é idêntico. Cinco cópias divergiriam no primeiro campo
   * novo, e a que ficasse para trás mandaria uma notificação sem o valor.
   *
   * ⚠️ O TEXTO É MONTADO NA TELA, e o payload leva só os DADOS (tipo da
   * corrida, valor, nome da comunidade). Frase gravada no banco nasce em
   * português para sempre, e a plataforma fala três idiomas — a mesma decisão
   * do aviso de qualidade do WhatsApp logo acima.
   */
  static async notifyDelivery({
    recipient_user_id,
    actor_user_id,
    type,
    id_community,
    id_delivery,
    kind,
    price_cents,
    community_name,
  }) {
    if (!recipient_user_id || !id_community || !type) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_community,
      type,
      id_actor_user: actor_user_id || null,
      entity_type: "community_delivery",
      entity_id: id_community,
      payload: {
        id_delivery: id_delivery ?? null,
        kind: kind ? String(kind).slice(0, 24) : null,
        price_cents: Number.isFinite(Number(price_cents)) ? Number(price_cents) : null,
        community_name:
          typeof community_name === "string" ? community_name.slice(0, 120) : null,
      },
    });
  }

  /**
   * VENDA NA VITRINE DO VIZINHO (mig 249) — os cinco momentos do pedido.
   *
   * Mesma decisão do delivery acima: UM método para os cinco tipos, e o TEXTO
   * é montado na TELA — o payload leva só os dados (título, valor). Frase
   * gravada no banco nasce em português para sempre, e a plataforma fala três
   * idiomas.
   */
  /**
   * Feed de boletos (mig 338). SEM ator, de propósito: o feed é anônimo para
   * proteger quem pediu ajuda (LGPD), e o aviso não pode revelar quem é quem.
   */
  static async notifyDebt({ recipient_user_id, type, id_bill, amount_cents }) {
    if (!recipient_user_id || !type) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      type,
      entity_type: "debt_bill",
      payload: {
        id_bill: id_bill ?? null,
        amount_cents: Number.isFinite(Number(amount_cents)) ? Number(amount_cents) : null,
      },
    });
  }

  static async notifyListingOrder({
    recipient_user_id,
    actor_user_id,
    type,
    id_community,
    id_order,
    title,
    amount_cents,
  }) {
    if (!recipient_user_id || !id_community || !type) return null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      id_recipient_profile: id_community,
      type,
      id_actor_user: actor_user_id || null,
      entity_type: "community_listing_order",
      entity_id: id_community,
      payload: {
        id_order: id_order ?? null,
        title: typeof title === "string" ? title.slice(0, 120) : null,
        amount_cents: Number.isFinite(Number(amount_cents)) ? Number(amount_cents) : null,
      },
    });
  }

  /**
   * Mensalidade da academia paga pela Freelandoo (mig 310): o dono fica
   * sabendo quem pagou, quanto entra e quando o repasse fica disponível.
   */
  // Comunidade paga no trilho de custódia (A13): o Pix do mês não debita sozinho — avisa quem tem de pagar.
  static async notifyCommunityMembershipDue({ recipient_user_id, id_community, due_date, amount_cents }) {
    if (!recipient_user_id || !id_community) return null;
    const due = due_date instanceof Date ? due_date.toISOString().slice(0, 10) : due_date ? String(due_date).slice(0, 10) : null;
    return safeNotify({
      id_recipient_user: recipient_user_id,
      type: "community_membership_due",
      entity_type: "community",
      entity_id: id_community,
      payload: {
        id_community,
        due_date: due,
        amount_cents: Number.isFinite(Number(amount_cents)) ? Number(amount_cents) : null,
      },
    });
  }

  static async notifyAcademyFee({
    recipient_user_id,
    actor_user_id,
    id_academy,
    academy_slug,
    id_order,
    member_name,
    amount_cents,
    net_cents,
    available_at,
  }) {
    if (!recipient_user_id || !id_academy) return null;
    const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : null);
    return safeNotify({
      id_recipient_user: recipient_user_id,
      type: "academy_fee_paid",
      id_actor_user: actor_user_id || null,
      entity_type: "academy",
      entity_id: id_academy,
      payload: {
        id_order: id_order ?? null,
        slug: academy_slug || null,
        member_name: typeof member_name === "string" ? member_name.slice(0, 120) : null,
        amount_cents: num(amount_cents),
        net_cents: num(net_cents),
        available_at: available_at || null,
      },
    });
  }
}

/**
 * Alerta de habitualidade (Projeto B, B9 — master §11): o vendedor pessoa física passou do
 * limite de vendas ou de valor no mês e pode precisar formalizar (MEI). Uma vez por mês
 * (HabitualityService grava notified_at antes de chamar).
 */
NotificationService.notifyFiscalHabituality = async function notifyFiscalHabituality({ recipient_user_id, id_alert, month }) {
  if (!recipient_user_id || !id_alert) return null;
  return safeNotify({
    id_recipient_user: recipient_user_id,
    id_recipient_profile: null,
    type: "fiscal_habituality_alert",
    id_actor_user: null,
    entity_type: "fiscal_habituality",
    entity_id: null,
    payload: { id_alert: Number(id_alert), month: typeof month === "string" ? month.slice(0, 7) : null },
  });
};

/**
 * NFS-e emitida ou cancelada (Projeto B, B12). Canal "chat" da entrega quando não há conta oficial
 * configurada (NFSE_OFFICIAL_USER_ID). Devolve a linha criada, ou null — o NfseDeliveryService trata null
 * como falha e tenta de novo.
 */
NotificationService.notifyNfse = async function notifyNfse({ recipient_user_id, event, id_nfse, number, value_cents, access_key }) {
  if (!recipient_user_id || !id_nfse) return null;
  return safeNotify({
    id_recipient_user: recipient_user_id,
    id_recipient_profile: null,
    type: event === "CANCELED" ? "nfse_canceled" : "nfse_issued",
    id_actor_user: null,
    entity_type: "nfse",
    entity_id: null,
    payload: {
      id_nfse: Number(id_nfse),
      number: number ? String(number).slice(0, 30) : null,
      value_cents: Number(value_cents) || 0,
      access_key: access_key ? String(access_key).slice(0, 50) : null,
    },
  });
};

module.exports = NotificationService;
