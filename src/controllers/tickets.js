/**
 * Ticket Controllers — HTTP Layer
 *
 * Responsible ONLY for HTTP concerns: authentication, body parsing,
 * validation, admin authorization, Telegram notifications, and response building.
 *
 * Database operations are fully delegated to the repository.
 *
 * Dependencies are injected via the factory function to avoid circular imports.
 */
export function createTicketHandlers(deps) {
  async function _sha256Hex12(text) {
    const data = new TextEncoder().encode(String(text || ''));
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
  }

  const {
    jsonResponse,
    authenticateTelegramRequest,
    requireAdmin,
    readJsonBody,
    safeDbErrorResponse,
    safeError,
    buildBodyFieldValidationError,
    isDatabaseConfigured,
    getAdminIds,
    sendTelegramMessage,
    normalizeOptionalString,
    ticketRepo,
    notificationPlatformRepo,
    notificationService,
  } = deps;

  /**
   * POST /api/tickets — Create a new support ticket.
   * Notifies all admins and the ticket owner via Telegram.
   */
  async function handleCreate(request, env) {
    const authState = await authenticateTelegramRequest(request, env);
    if (authState.error) {
      return authState.error;
    }

    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    payload.user_id = String(authState.user.id);
    try {
      const ticket = await ticketRepo.create(env, authState.user, payload);

      // Phase 2: Notify all admins via NotificationService (single entry point)
      // All Telegram delivery goes through the queue — no direct sendTelegramMessage.
      try {
        for (const adminId of getAdminIds(env)) {
          if (notificationService) {
            await notificationService.create(env, {
              userId: String(adminId),
              category: 'tickets',
              priority: 'high',
              channel: 'telegram',
              forceChannel: true, // admin notifications always delivered
              title: `🎫 تیکت جدید`,
              message: `از: ${ticket.user_name || ''} (${ticket.user_id})\nعنوان: ${ticket.title}\n\n${ticket.body}`,
              metadata: { ticket_id: String(ticket.id), title: ticket.title, kind: 'admin_new_ticket' },
              dedupKey: `ticket_admin_${ticket.id}_${adminId}`,
            }).catch(() => {});
          }
        }
      } catch (notifyErr) {
        console.warn(safeError('create-ticket-admin-notify', notifyErr));
      }
      try {
        // Notify user via NotificationService (single entry point)
        if (notificationService) {
          await notificationService.create(env, {
            userId: authState.user.id,
            // FIX: was 'system' — but the UI toggle is ch_tickets.
            // Now matches the settings page so users can opt out.
            category: 'tickets',
            priority: 'low',
            channel: 'mini_app',
            title: `✅ تیکت شما ثبت شد`,
            message: `عنوان: ${ticket.title}\nبه زودی پاسخ داده می‌شود.`,
            metadata: { ticket_id: String(ticket.id), title: ticket.title },
            dedupKey: `ticket_user_created_${ticket.id}`,
          }).catch(() => {});
        }
      } catch (notifyErr) {
        console.warn(safeError('create-ticket-user-notify', notifyErr));
      }

      return jsonResponse({ status: 'success', ticket }, {}, env);
    } catch (error) {
      console.warn(safeError('create-ticket', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  /**
   * GET /api/tickets — List tickets for the authenticated user.
   */
  async function handleList(request, env) {
    const authState = await authenticateTelegramRequest(request, env);
    if (authState.error) {
      return authState.error;
    }
    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }
    const userId = String(authState.user.id);
    try {
      const tickets = await ticketRepo.list(env, userId);
      return jsonResponse({ status: 'success', tickets }, {}, env);
    } catch (error) {
      console.warn(safeError('list-tickets', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  /**
   * GET /api/tickets/all — List all tickets (admin only).
   */
  async function handleListAll(request, env) {
    if (typeof requireAdmin !== 'function') {
      return jsonResponse({ detail: 'Admin access required' }, { status: 403 }, env);
    }
    const { error: authErr } = await requireAdmin(request, env, 'tickets.view');
    if (authErr) {
      return authErr;
    }
    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }
    try {
      const tickets = await ticketRepo.list(env);
      return jsonResponse({ status: 'success', tickets }, {}, env);
    } catch (error) {
      console.warn(safeError('list-all-tickets', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  /**
   * POST /api/tickets/:id/reply — Admin replies to a ticket.
   * Notifies the ticket owner via Telegram.
   */
  async function handleReply(request, env, ticketId) {
    if (typeof requireAdmin !== 'function') {
      return jsonResponse({ detail: 'Admin access required' }, { status: 403 }, env);
    }
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'tickets.reply');
    if (authErr) {
      return authErr;
    }
    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }
    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    const message = normalizeOptionalString(payload.message) || '';
    if (!message) {
      return jsonResponse(
        buildBodyFieldValidationError('message', 'string_too_short', 'String should have at least 1 character', message, { min_length: 1 }),
        { status: 422 }, env);
    }
    try {
      const ticket = await ticketRepo.reply(env, ticketId, authedAdmin.telegram_id, message);
      if (!ticket) {
        return jsonResponse({ status: 'error', message: 'ticket not found' }, { status: 404 }, env);
      }

      // Notify ticket owner via NotificationService (single entry point)
      try {
        if (notificationService) {
          // PHASE 3 FIX: Use deterministic dedupKey based on ticketId + message hash
          // instead of Date.now(). This prevents duplicate notifications on retry:
          // if the request is retried (network timeout), the same dedupKey is generated
          // → same notificationId → ON CONFLICT DO NOTHING prevents duplicate.
          // The hash also prevents duplicates if the user sends the exact same message twice.
          const _msgHash = await _sha256Hex12(message);
          await notificationService.create(env, {
            userId: String(ticket.user_id),
            // FIX: was 'system' → now 'tickets' to match UI toggle ch_tickets
            category: 'tickets',
            priority: 'medium',
            channel: 'both',
            title: `💬 پاسخ تیکت: ${ticket.title}`,
            message,
            metadata: { ticket_id: String(ticketId), title: ticket.title },
            dedupKey: `ticket_reply_${ticketId}_${_msgHash}`,
          }).catch(() => {});
        }
      } catch (notifyErr) {
        console.warn(safeError('ticket-reply-user-notify', notifyErr));
      }

      return jsonResponse({ status: 'success', ticket }, {}, env);
    } catch (error) {
      console.warn(safeError('reply-ticket', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  /**
   * DELETE /api/tickets/:id — Delete a ticket (owner or admin).
   */
  async function handleDelete(request, env, ticketId) {
    const authState = await authenticateTelegramRequest(request, env);
    if (authState.error) {
      return authState.error;
    }
    const userId = String(authState.user.id);
    if (!isDatabaseConfigured(env)) {
      return jsonResponse(
        {
          status: 'error',
          message: 'Database not configured',
        },
        { status: 503 }, env);
    }
    try {
      const ticket = await ticketRepo.findById(env, ticketId);
      if (!ticket) {
        return jsonResponse({ status: 'error', message: 'ticket not found' }, { status: 404 }, env);
      }
      if (String(ticket.user_id) !== userId) {
        const adminCheck = (typeof requireAdmin === 'function')
          ? await requireAdmin(request, env, 'tickets.close')
          : { error: jsonResponse({ detail: 'Forbidden' }, { status: 403 }, env) };
        if (adminCheck.error) {
          return jsonResponse({ detail: 'Forbidden' }, { status: 403 }, env);
        }
      }
      await ticketRepo.remove(env, ticketId);
      return jsonResponse({ status: 'success' }, {}, env);
    } catch (error) {
      console.warn(safeError('delete-ticket', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  return Object.freeze({ handleCreate, handleList, handleListAll, handleReply, handleDelete });
}