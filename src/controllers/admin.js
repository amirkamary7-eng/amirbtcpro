/**
 * Admin Controllers — HTTP Layer
 *
 * Responsible ONLY for HTTP concerns: authentication, body parsing,
 * validation, admin authorization, Telegram notifications, and response building.
 *
 * Database operations are fully delegated to the repository.
 *
 * Dependencies are injected via the factory function to avoid circular imports.
 */
export function createAdminHandlers(deps) {
  const {
    jsonResponse,
    authenticateTelegramRequest,
    optionalTelegramAuth,
    readJsonBody,
    safeDbErrorResponse,
    safeError,
    buildBodyFieldValidationError,
    isDatabaseConfigured,
    isAdminTelegramId,
    getAdminIds,
    sendTelegramMessage,
    normalizeOptionalString,
    adminRepo,
    notificationRepo,
    notificationPlatformRepo,
    notificationService,
    // A-3 FIX: Rate limiting for admin mutations
    isUserRateLimited,
  } = deps;

  async function _sha256Hex12(text) {
    const data = new TextEncoder().encode(String(text || ''));
    const digest = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
  }

  // A-3 FIX: Check admin rate limit. Returns 429 Response if throttled, null if OK.
  // Limits: 20 mutations per 60 seconds per admin (generous for legitimate workflows
  // but prevents brute-force/abuse). Only applied to mutation endpoints (POST/PUT/DELETE).
  async function checkAdminRateLimit(request, env, adminId) {
    if (!isUserRateLimited || !env.RATE_LIMITS) return null;
    if (await isUserRateLimited(env, String(adminId), 'admin-mutation', 20, 60)) {
      return jsonResponse({ status: 'error', message: 'Too many admin actions. Please wait.', code: 'RATE_LIMITED' }, { status: 429 }, env);
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Shared admin auth middleware
  // ---------------------------------------------------------------------------

  async function requireAdmin(request, env, requiredPermission = null) {
    // 1. Authenticate via Telegram
    const authState = await authenticateTelegramRequest(request, env);
    if (authState.error) return { error: authState.error, admin: null };

    // 2. Check if user is env-configured super admin (FAST PATH — no DB query needed)
    // This is the most common case and should be checked FIRST to avoid DB overhead.
    const isEnvSuperAdmin = adminRepo.isSuperAdmin(env, String(authState.user.id));
    if (isEnvSuperAdmin) {
      return { error: null, admin: { telegram_id: String(authState.user.id), role: 'super_admin', permissions: ['*'], active: true, is_super: true } };
    }

    // 3. Not env super admin — check DB admins table
    // Only do ensureSchema + DB lookup for non-env admins (rare path)
    if (isDatabaseConfigured(env)) {
      await adminRepo.ensureSchema(env).catch(() => {});
      const admin = await adminRepo.getAdminByTelegramId(env, String(authState.user.id));
      if (!admin || !admin.active) {
        return { error: jsonResponse({ detail: 'Admin access required' }, { status: 403 }, env), admin: null };
      }
      // Permission check — supports BOTH the new granular permission keys
      // (e.g. 'admins.add', 'tickets.reply') AND legacy shorthand keys
      // (e.g. 'manage_admins', 'view_users') via LEGACY_PERM_MAP.
      if (requiredPermission && admin.permissions && !admin.permissions.includes('*')) {
        const expanded = _expandPermission(requiredPermission, admin.permissions);
        if (!expanded) {
          return { error: jsonResponse({ detail: 'Insufficient permissions' }, { status: 403 }, env), admin: null };
        }
      }
      return { error: null, admin };
    }

    return { error: jsonResponse({ detail: 'Admin access required' }, { status: 403 }, env), admin: null };
  }

  // Map legacy shorthand permission keys → new granular keys.
  // If requireAdmin is called with a legacy key, the admin passes if they have
  // ANY of the mapped new keys. This allows gradual migration without breaking
  // existing endpoint calls.
  const LEGACY_PERM_MAP = {
    'manage_admins':   ['admins.view','admins.add','admins.edit','admins.delete'],
    'manage_tickets':  ['tickets.view','tickets.reply','tickets.close'],
    'manage_rewards':  ['wallet.reward','referral.reward'],
    'view_users':      ['users.view'],  // P2 FIX: Removed orphan 'users.manage' and 'users.block' (no implementation)
    'view_tickets':    ['tickets.view'],
    'view_transactions':['wallet.view','wallet.manage'],
    'view_referrals':  ['referral.manage','referral.reward'],
    'broadcast':       ['notifications.send','notifications.manage'],
  };

  // Check if the admin has the required permission (or any of its legacy equivalents).
  function _expandPermission(required, adminPerms) {
    if (!required) return true;
    if (adminPerms.includes('*')) return true;
    if (adminPerms.includes(required)) return true;
    // Legacy mapping: if the required key is a legacy shorthand, accept any
    // of its mapped new keys.
    const mapped = LEGACY_PERM_MAP[required];
    if (mapped) {
      return mapped.some(p => adminPerms.includes(p));
    }
    // Reverse: if the required key is a new granular key, also accept legacy
    // shorthands that map to it (so admins created before the migration still work).
    for (const [legacyKey, newKeys] of Object.entries(LEGACY_PERM_MAP)) {
      if (newKeys.includes(required) && adminPerms.includes(legacyKey)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Helper: auto-create the env-configured super admin row if the admins table is empty.
   * This allows first-time setup without manual SQL.
   */
  async function ensureSuperAdminExists(env) {
    try {
      const envAdminId = normalizeOptionalString(env.ADMIN_TELEGRAM_ID);
      if (!envAdminId) return;
      const existing = await adminRepo.getAdminByTelegramId(env, envAdminId);
      if (!existing) {
        await adminRepo.addAdmin(env, {
          telegram_id: envAdminId,
          role: 'super_admin',
          permissions: ['*'],
          created_by: envAdminId,
        });
      }
    } catch (err) {
      console.warn(safeError('ensure-super-admin', err));
    }
  }

  /**
   * Helper: parse pagination from URL search params.
   */
  function getPagination(url, defaultLimit = 20) {
    return {
      page: url.searchParams.get('page') || '1',
      limit: url.searchParams.get('limit') || String(defaultLimit),
    };
  }

  /**
   * Helper: get client IP from request.
   */
  function getClientIp(request) {
    return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
  }

  // ---------------------------------------------------------------------------
  // 1. handleIsAdmin — GET /api/admin/is-admin
  // ---------------------------------------------------------------------------

  async function handleIsAdmin(request, env) {
    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ is_admin: false, reason: 'no_database', role: null, permissions: [], is_super: false }, {}, env);
    }

    const auth = await optionalTelegramAuth(request, env);
    if (!auth.user) {
      const diag = {
        is_admin: false,
        reason: auth.authMethod === null ? 'no_init_data' : 'auth_failed',
        auth_method: auth.authMethod,
        role: null,
        permissions: [],
        is_super: false,
      };
      return jsonResponse(diag, {}, env);
    }

    try {
      // Ensure super admin row exists for first-time setup
      await ensureSuperAdminExists(env);

      const admin = await adminRepo.getAdminByTelegramId(env, String(auth.user.id));

      const isSuperEnv = adminRepo.isSuperAdmin(env, String(auth.user.id));
      const isActiveAdmin = Boolean(admin && admin.active);

      // Super admin: env super admin OR active DB super_admin (never an inactive DB row)
      const isSuper = isSuperEnv || (isActiveAdmin && admin.role === 'super_admin');

      // If user is env super admin and either not in DB yet or DB row is inactive, env authority prevails
      if (isSuperEnv && (!admin || !admin.active)) {
        return jsonResponse({
          is_admin: true,
          reason: 'env_super_admin',
          role: 'super_admin',
          permissions: ['*'],
          is_super: true,
        }, {}, env);
      }

      const finalResult = {
        is_admin: isActiveAdmin,
        reason: admin ? (admin.active ? 'db_admin' : 'admin_inactive') : 'not_in_admins_table',
        role: isActiveAdmin ? admin.role : null,
        permissions: isActiveAdmin ? admin.permissions : [],
        is_super: Boolean(isSuper),
      };
      return jsonResponse(finalResult, {}, env);
    } catch (error) {
      console.warn(safeError('is-admin-check', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 2. handleDashboard — GET /api/admin/dashboard
  // ---------------------------------------------------------------------------

  async function handleDashboard(request, env) {
    const { error: authErr } = await requireAdmin(request, env);
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    // BUG FIX: Use Promise.allSettled — if stats fail, still return activity (and vice versa).
    // Previously Promise.all caused the ENTIRE dashboard to fail if either query failed.
    const [statsResult, activityResult] = await Promise.allSettled([
      adminRepo.getDashboardStats(env),
      adminRepo.getRecentActivity(env, 10),
    ]);

    const stats = statsResult.status === 'fulfilled' ? statsResult.value : null;
    const recent_activity = activityResult.status === 'fulfilled' ? activityResult.value : null;

    if (!stats && !recent_activity) {
      return jsonResponse({ status: 'error', message: 'Database query failed' }, { status: 503 }, env);
    }

    return jsonResponse({ status: 'success', stats, recent_activity }, {}, env);
  }

  // ---------------------------------------------------------------------------
  // 3. handleListAdmins — GET /api/admin/admins
  // ---------------------------------------------------------------------------

  async function handleListAdmins(request, env) {
    // A-6 FIX: Require admins.view permission (was no permission check)
    const { error: authErr } = await requireAdmin(request, env, 'admins.view');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    try {
      await adminRepo.ensureSchema(env);
      const admins = await adminRepo.listAdmins(env);
      return jsonResponse({ status: 'success', admins }, {}, env);
    } catch (error) {
      console.warn(safeError('list-admins', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. handleAddAdmin — POST /api/admin/admins
  // ---------------------------------------------------------------------------

  async function handleAddAdmin(request, env) {
    // P0 FIX: Use granular permission 'admins.add' instead of legacy 'manage_admins'
    // (which allowed admins.view to pass via OR mapping → privilege escalation)
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'admins.add');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    const telegram_id = normalizeOptionalString(payload.telegram_id);
    if (!telegram_id) {
      return jsonResponse(
        buildBodyFieldValidationError('telegram_id', 'string_too_short', 'telegram_id is required', telegram_id, { min_length: 1 }),
        { status: 422 }, env);
    }

    const role = normalizeOptionalString(payload.role) || 'admin';
    const permissions = Array.isArray(payload.permissions) ? payload.permissions : [];

    // P0 FIX: Non-super-admins cannot create admins with elevated privileges
    const authedIsSuper = authedAdmin.is_super || authedAdmin.role === 'super_admin' || (authedAdmin.permissions && authedAdmin.permissions.includes('*'));
    if (!authedIsSuper) {
      if (role === 'super_admin') {
        return jsonResponse({ detail: 'Only super admins can create super admin accounts' }, { status: 403 }, env);
      }
      if (permissions.includes('*')) {
        return jsonResponse({ detail: 'Only super admins can grant wildcard permissions' }, { status: 403 }, env);
      }
    }

    try {
      await adminRepo.ensureSchema(env);
      const newAdmin = await adminRepo.addAdmin(env, {
        telegram_id,
        role,
        permissions,
        created_by: String(authedAdmin.telegram_id),
      });

      if (!newAdmin) {
        return jsonResponse({ status: 'error', message: 'Admin already exists' }, { status: 409 }, env);
      }

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'add_admin',
        target_type: 'admin',
        target_id: String(newAdmin.id),
        details: { telegram_id, role, permissions },
        ip: getClientIp(request),
      });

      return jsonResponse({ status: 'success', admin: newAdmin }, {}, env);
    } catch (error) {
      console.warn(safeError('add-admin', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 5. handleUpdateAdmin — PUT /api/admin/admins/:id
  // ---------------------------------------------------------------------------

  async function handleUpdateAdmin(request, env, adminId) {
    // P0 FIX: Use granular permission 'admins.edit' instead of legacy 'manage_admins'
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'admins.edit');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    try {
      // Fetch the target admin to check super admin status
      const allAdmins = await adminRepo.listAdmins(env);
      const targetAdmin = allAdmins.find((a) => String(a.id) === String(adminId));

      if (!targetAdmin) {
        return jsonResponse({ status: 'error', message: 'Admin not found' }, { status: 404 }, env);
      }

      // Cannot modify super admin (env var or DB role)
      const targetIsSuper = adminRepo.isSuperAdmin(env, String(targetAdmin.telegram_id)) || targetAdmin.role === 'super_admin';
      if (targetIsSuper) {
        return jsonResponse({ detail: 'Cannot modify super admin' }, { status: 403 }, env);
      }

      // P0 FIX: Non-super-admins cannot escalate privileges
      const authedIsSuper = authedAdmin.is_super || authedAdmin.role === 'super_admin' || (authedAdmin.permissions && authedAdmin.permissions.includes('*'));
      if (!authedIsSuper) {
        // Cannot set role to super_admin
        if (payload.role === 'super_admin') {
          return jsonResponse({ detail: 'Only super admins can assign super_admin role' }, { status: 403 }, env);
        }
        // Cannot set permissions to include '*'
        if (Array.isArray(payload.permissions) && payload.permissions.includes('*')) {
          return jsonResponse({ detail: 'Only super admins can grant wildcard permissions' }, { status: 403 }, env);
        }
        // P0 FIX: Non-super-admins cannot modify their own role or permissions (self-escalation)
        if (String(targetAdmin.telegram_id) === String(authedAdmin.telegram_id)) {
          if (payload.role !== undefined || payload.permissions !== undefined) {
            return jsonResponse({ detail: 'Cannot modify your own role or permissions' }, { status: 403 }, env);
          }
        }
      }

      const updates = {};
      if (payload.role !== undefined) updates.role = payload.role;
      if (payload.permissions !== undefined) updates.permissions = payload.permissions;
      if (payload.active !== undefined) updates.active = payload.active;

      if (Object.keys(updates).length === 0) {
        return jsonResponse(
          buildBodyFieldValidationError('body', 'value_error', 'At least one update field (role, permissions, active) is required', payload),
          { status: 422 }, env);
      }

      const updated = await adminRepo.updateAdmin(env, adminId, updates);

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'update_admin',
        target_type: 'admin',
        target_id: String(adminId),
        details: updates,
        ip: getClientIp(request),
      });

      return jsonResponse({ status: 'success', admin: updated }, {}, env);
    } catch (error) {
      console.warn(safeError('update-admin', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 6. handleDeleteAdmin — DELETE /api/admin/admins/:id
  // ---------------------------------------------------------------------------

  async function handleDeleteAdmin(request, env, adminId) {
    // P0 FIX: Use granular permission 'admins.delete' instead of legacy 'manage_admins'
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'admins.delete');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    try {
      // Fetch the target admin to check super admin status
      const allAdmins = await adminRepo.listAdmins(env);
      const targetAdmin = allAdmins.find((a) => String(a.id) === String(adminId));

      if (!targetAdmin) {
        return jsonResponse({ status: 'error', message: 'Admin not found' }, { status: 404 }, env);
      }

      // Cannot delete super admin (env var or DB role)
      const targetIsSuper = adminRepo.isSuperAdmin(env, String(targetAdmin.telegram_id)) || targetAdmin.role === 'super_admin';
      if (targetIsSuper) {
        return jsonResponse({ detail: 'Cannot delete super admin' }, { status: 403 }, env);
      }

      const deleted = await adminRepo.deleteAdmin(env, adminId);
      if (!deleted) {
        return jsonResponse({ status: 'error', message: 'Admin not found' }, { status: 404 }, env);
      }

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'delete_admin',
        target_type: 'admin',
        target_id: String(adminId),
        details: { deleted_telegram_id: targetAdmin.telegram_id },
        ip: getClientIp(request),
      });

      return jsonResponse({ status: 'success' }, {}, env);
    } catch (error) {
      console.warn(safeError('delete-admin', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 7. handleListUsers — GET /api/admin/users
  // ---------------------------------------------------------------------------

  async function handleListUsers(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'view_users');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);
    const search = url.searchParams.get('search') || '';

    try {
      const result = await adminRepo.searchUsers(env, { search, page, limit });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-users', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 8. handleUserDetail — GET /api/admin/users/:id/stats
  // ---------------------------------------------------------------------------

  async function handleUserDetail(request, env, userId) {
    const { error: authErr } = await requireAdmin(request, env, 'view_users');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    try {
      const user = await adminRepo.getUserDetail(env, userId);
      if (!user) {
        return jsonResponse({ status: 'error', message: 'User not found' }, { status: 404 }, env);
      }
      return jsonResponse({ status: 'success', user }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-user-detail', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 9. handleListTickets — GET /api/admin/tickets
  // ---------------------------------------------------------------------------

  async function handleListTickets(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'tickets.view');
    if (authErr) {
      return authErr;
    }

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);
    const status = url.searchParams.get('status') || '';

    try {
      const result = await adminRepo.listTicketsAdmin(env, { status: status || undefined, page, limit });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-tickets', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 10. handleReplyTicket — POST /api/admin/tickets/:id/reply
  // ---------------------------------------------------------------------------

  async function handleReplyTicket(request, env, ticketId) {
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'tickets.reply');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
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
      // Get ticket info for notification
      const ticketInfo = await adminRepo.findTicketById(env, ticketId);
      if (!ticketInfo) {
        return jsonResponse({ status: 'error', message: 'Ticket not found' }, { status: 404 }, env);
      }

      // Insert reply via adminRepo
      await adminRepo.insertTicketReply(env, ticketId, String(authedAdmin.telegram_id), message);
      await adminRepo.updateTicketStatus(env, ticketId, 'answered');

      // Phase 2: Notify ticket owner via NotificationService (single entry point)
      // No fallback — service is always available (wired in worker-proxy.js DI)
      try {
        const ownerId = String(ticketInfo.user_id);
        if (notificationService) {
          // PHASE 3 FIX: Use deterministic dedupKey (ticketId + message hash)
          // instead of Date.now() to prevent duplicate notifications on retry.
          const _msgHash = await _sha256Hex12(message);
          await notificationService.create(env, {
            userId: ownerId,
            category: 'tickets',
            priority: 'medium',
            channel: 'both',
            title: `💬 پاسخ تیکت: ${ticketInfo.title || ''}`,
            message,
            metadata: { ticket_id: String(ticketId), title: ticketInfo.title || '' },
            dedupKey: `admin_reply_${ticketId}_${_msgHash}`,
          }).catch(() => {});
        }
      } catch (notifyErr) {
        console.warn(safeError('admin-ticket-reply-notify', notifyErr));
      }

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'reply_ticket',
        target_type: 'ticket',
        target_id: String(ticketId),
        details: { message },
        ip: getClientIp(request),
      });

      return jsonResponse({ status: 'success', message: 'Reply sent' }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-reply-ticket', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 11. handleUpdateTicketStatus — PUT /api/admin/tickets/:id/status
  // ---------------------------------------------------------------------------

  async function handleUpdateTicketStatus(request, env, ticketId) {
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'tickets.close');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    const status = normalizeOptionalString(payload.status);
    if (!status) {
      return jsonResponse(
        buildBodyFieldValidationError('status', 'string_too_short', 'status is required', status, { min_length: 1 }),
        { status: 422 }, env);
    }

    try {
      const updated = await adminRepo.updateTicketStatus(env, ticketId, status);
      if (!updated) {
        return jsonResponse({ status: 'error', message: 'Ticket not found' }, { status: 404 }, env);
      }

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'update_ticket_status',
        target_type: 'ticket',
        target_id: String(ticketId),
        details: { status },
        ip: getClientIp(request),
      });

      return jsonResponse({ status: 'success', ticket: updated }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-update-ticket-status', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 12. handleCreateBroadcast — POST /api/admin/broadcasts
  // ---------------------------------------------------------------------------

  async function handleCreateBroadcast(request, env) {
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'broadcast');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    const content = normalizeOptionalString(payload.content);
    if (!content) {
      return jsonResponse(
        buildBodyFieldValidationError('content', 'string_too_short', 'content is required', content, { min_length: 1 }),
        { status: 422 }, env);
    }

    const target_type = normalizeOptionalString(payload.target_type) || 'all';
    const target_value = normalizeOptionalString(payload.target_value);
    const message_type = normalizeOptionalString(payload.message_type) || 'text';

    try {
      const broadcast = await adminRepo.createBroadcast(env, {
        sender_id: String(authedAdmin.telegram_id),
        target_type,
        target_value,
        message_type,
        content,
      });

      // Fetch target users via adminRepo
      const targetUsers = await adminRepo.getBroadcastTargetUsers(env, target_type, target_value);

      let sentCount = 0;
      let failedCount = 0;

      // A-4 FIX: Process broadcasts in bounded batches (25 per batch) instead of
      // sequential per-user loop. This prevents Worker timeout on large user bases
      // and limits DB connection pressure. Each batch runs with bounded concurrency
      // (25 parallel notificationService.create calls), then waits for the batch to
      // complete before starting the next. This stays within Cloudflare Workers'
      // 50-subrequest limit and prevents unbounded DB operations.
      const BROADCAST_BATCH_SIZE = 25;
      for (let i = 0; i < targetUsers.length; i += BROADCAST_BATCH_SIZE) {
        const batch = targetUsers.slice(i, i + BROADCAST_BATCH_SIZE);
        const batchResults = await Promise.allSettled(
          batch.map(async (userId) => {
            if (!notificationService) throw new Error('notification_service_unavailable');
            return notificationService.create(env, {
              userId: String(userId),
              category: 'announcement',
              priority: 'high',
              channel: 'both',
              title: '📢 اطلاعیه مدیریت',
              message: content,
              metadata: { broadcast_id: String(broadcast.id), target_type },
              dedupKey: `admin_broadcast_${broadcast.id}_${userId}`,
            });
          })
        );
        for (const r of batchResults) {
          if (r.status === 'fulfilled') {
            if (r.value?.status === 'delivered') sentCount++;
            else if (r.value?.status === 'filtered') { /* user opted out — not a failure */ }
            else failedCount++;
          } else {
            failedCount++;
          }
        }
      }

      // Update broadcast status
      await adminRepo.updateBroadcastStatus(env, broadcast.id, {
        status: 'completed',
        sent_count: sentCount,
        failed_count: failedCount,
      });

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'create_broadcast',
        target_type: 'broadcast',
        target_id: String(broadcast.id),
        details: { target_type, target_value, sent_count: sentCount, failed_count: failedCount },
        ip: getClientIp(request),
      });

      return jsonResponse({
        status: 'success',
        broadcast: { ...broadcast, status: 'completed', sent_count: sentCount, failed_count: failedCount },
      }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-create-broadcast', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 13. handleListBroadcasts — GET /api/admin/broadcasts
  // ---------------------------------------------------------------------------

  async function handleListBroadcasts(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'broadcast');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);

    try {
      const result = await adminRepo.listBroadcasts(env, { page, limit });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-broadcasts', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 14. handleListRewards — GET /api/admin/rewards
  // ---------------------------------------------------------------------------

  async function handleListRewards(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'manage_rewards');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);
    const status = url.searchParams.get('status') || '';

    try {
      const result = await adminRepo.listRewards(env, { status: status || undefined, page, limit });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-rewards', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 15. handleUpdateReward — PUT /api/admin/rewards/:id/status
  // ---------------------------------------------------------------------------

  async function handleUpdateReward(request, env, rewardId) {
    const { error: authErr, admin: authedAdmin } = await requireAdmin(request, env, 'manage_rewards');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, authedAdmin.telegram_id); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const bodyResult = await readJsonBody(request, 102400, env);
    if (bodyResult.error) return bodyResult.error;
    let payload = bodyResult.payload;

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(
        buildBodyFieldValidationError('body', 'type_error', 'Input should be a valid object', payload ?? null),
        { status: 422 }, env);
    }

    const status = normalizeOptionalString(payload.status);
    if (!status) {
      return jsonResponse(
        buildBodyFieldValidationError('status', 'string_too_short', 'status is required', status, { min_length: 1 }),
        { status: 422 }, env);
    }

    // A-2 FIX: Strict whitelist validation for reward status.
    // Only existing business statuses are accepted. Arbitrary strings
    // (e.g., 'hacked', 'random') are rejected before reaching the DB.
    const VALID_REWARD_STATUSES = ['pending', 'approved', 'rejected', 'delivered', 'claimed'];
    if (!VALID_REWARD_STATUSES.includes(status)) {
      return jsonResponse(
        { status: 'error', message: `Invalid status. Must be one of: ${VALID_REWARD_STATUSES.join(', ')}`, code: 'INVALID_STATUS' },
        { status: 422 }, env);
    }

    try {
      const updated = await adminRepo.updateRewardStatus(env, rewardId, status);
      if (!updated) {
        return jsonResponse({ status: 'error', message: 'Reward not found' }, { status: 404 }, env);
      }

      await adminRepo.logAdminAction(env, {
        admin_id: String(authedAdmin.telegram_id),
        action: 'update_reward_status',
        target_type: 'reward',
        target_id: String(rewardId),
        details: { status },
        ip: getClientIp(request),
      });

      return jsonResponse({ status: 'success', reward: updated }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-update-reward', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 16. handleListTransactions — GET /api/admin/transactions
  // ---------------------------------------------------------------------------

  async function handleListTransactions(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'view_transactions');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);
    const user_id = url.searchParams.get('user_id') || '';
    const tx_type = url.searchParams.get('type') || '';

    try {
      const result = await adminRepo.listTransactions(env, {
        page,
        limit,
        user_id: user_id || undefined,
        tx_type: tx_type || undefined,
      });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-transactions', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 17. handleListReferrals — GET /api/admin/referrals
  // ---------------------------------------------------------------------------

  async function handleListReferrals(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'view_referrals');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);
    const search = url.searchParams.get('search') || '';

    try {
      const result = await adminRepo.listReferrals(env, { search, page, limit });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-referrals', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 18. handleSystemHealth — GET /api/admin/system-health
  // ---------------------------------------------------------------------------

  async function handleSystemHealth(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'system.settings');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    try {
      const health = await adminRepo.getSystemHealth(env);
      return jsonResponse({ status: 'success', ...health }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-system-health', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // 19. handleLogs — GET /api/admin/logs
  // ---------------------------------------------------------------------------

  async function handleLogs(request, env) {
    const { error: authErr } = await requireAdmin(request, env, 'system.logs');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    const url = new URL(request.url);
    const { page, limit } = getPagination(url);
    const action = url.searchParams.get('action') || '';

    try {
      const result = await adminRepo.getAdminLogs(env, { action: action || undefined, page, limit });
      return jsonResponse({ status: 'success', ...result }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-logs', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // PHASE 3 FIX (Bug 5): handleDeleteTicket — admin DELETE ticket
  // ---------------------------------------------------------------------------

  async function handleDeleteTicket(request, env, ticketId) {
    const { error: authErr, admin } = await requireAdmin(request, env, 'tickets.close');
    if (authErr) return authErr;
    const _rlErr = await checkAdminRateLimit(request, env, admin?.telegram_id || "unknown"); if (_rlErr) return _rlErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    try {
      const deleted = await adminRepo.deleteTicket(env, ticketId);
      if (!deleted) {
        return jsonResponse({ status: 'error', message: 'Ticket not found' }, { status: 404 }, env);
      }
      return jsonResponse({ status: 'success', deleted: true }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-delete-ticket', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  // ---------------------------------------------------------------------------
  // PHASE 3 FIX (Bug 6): handleListTicketReplies — fetch ticket conversation
  // ---------------------------------------------------------------------------

  async function handleListTicketReplies(request, env, ticketId) {
    const { error: authErr } = await requireAdmin(request, env, 'tickets.view');
    if (authErr) return authErr;

    if (!isDatabaseConfigured(env)) {
      return jsonResponse({ status: 'error', message: 'Database not configured' }, { status: 503 }, env);
    }

    try {
      const replies = await adminRepo.listTicketReplies(env, ticketId);
      return jsonResponse({ status: 'success', replies }, {}, env);
    } catch (error) {
      console.warn(safeError('admin-list-ticket-replies', error));
      return safeDbErrorResponse(error, {}, env);
    }
  }

  return Object.freeze({
    requireAdmin,
    handleIsAdmin,
    handleDashboard,
    handleListAdmins,
    handleAddAdmin,
    handleUpdateAdmin,
    handleDeleteAdmin,
    handleListUsers,
    handleUserDetail,
    handleListTickets,
    handleReplyTicket,
    handleUpdateTicketStatus,
    handleDeleteTicket,
    handleListTicketReplies,
    handleCreateBroadcast,
    handleListBroadcasts,
    handleListRewards,
    handleUpdateReward,
    handleListTransactions,
    handleListReferrals,
    handleSystemHealth,
    handleLogs,
  });
}