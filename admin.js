/* ============================================================
   Admin Control Center — Frontend Logic (Vanilla JS)
   ROOT CAUSE FIX: Uses dedicated adminApiFetch() instead of app.js apiFetch().
   This avoids waitForApiReady blocking, request deduplication cascade failures,
   and adds built-in retry with exponential backoff + longer timeout.
   ============================================================ */

// ─── State ──────────────────────────────────────────────────
let _adminPanelOpen = false;
let _currentAdminSection = 'dashboard';
let _adminUserSearchTimeout = null;
let _adminReferralSearchTimeout = null;
// Request cancellation token — increments on each section switch.
// When a loader finishes, it checks if its token matches the current one.
// If not, the response is stale and the loader silently discards it.
let _adminLoadToken = 0;
let _adminDashboardSeq = 0;
let _dashboardBannerSeq = 0;
let _adminUsersSeq = 0;
let _adminUsersStatsSeq = 0;
let _adminTicketsSeq = 0;
let _adminTicketsFilter = 'all';
let _adminRewardsFilter = 'all';
let _adminData = { is_admin: false, role: '', permissions: [] };
let _adminUsersPage = 1;
let _adminTicketsPage = 1;
let _adminTransactionsPage = 1;
let _adminLogsPage = 1;

// ─── Permission & Role System (single source of truth) ───────────────────
// These mirror the backend requireAdmin() permission checks. Each sidebar
// section maps to one or more permissions. The sidebar is built dynamically
// from the admin's actual permissions (fetched from /api/admin/is-admin).
//
// Permission keys MUST match the strings passed to requireAdmin(request, env, '<key>')
// in src/controllers/admin.js — otherwise enforcement and UI will disagree.

const ADMIN_PERMISSIONS = {
    // Analysis
    'analysis.publish':  { label: t('adm_perm_analysis_publish'),  group: t('adm_perm_group_analysis') },
    'analysis.edit':     { label: t('adm_perm_analysis_edit'),     group: t('adm_perm_group_analysis') },
    'analysis.delete':   { label: t('adm_perm_analysis_delete'),   group: t('adm_perm_group_analysis') },
    // News
    'news.publish':      { label: t('adm_perm_news_publish'),      group: t('adm_perm_group_news') },
    'news.edit':         { label: t('adm_perm_news_edit'),         group: t('adm_perm_group_news') },
    'news.delete':       { label: t('adm_perm_news_delete'),       group: t('adm_perm_group_news') },
    // Users
    'users.view':        { label: t('adm_perm_users_view'),        group: t('adm_perm_group_users') },
    'users.manage':      { label: t('adm_perm_users_manage'),      group: t('adm_perm_group_users') },
    'users.block':       { label: t('adm_perm_users_block'),       group: t('adm_perm_group_users') },
    // Admins
    'admins.view':       { label: t('adm_perm_admins_view'),       group: t('adm_perm_group_admins') },
    'admins.add':        { label: t('adm_perm_admins_add'),        group: t('adm_perm_group_admins') },
    'admins.edit':       { label: t('adm_perm_admins_edit'),       group: t('adm_perm_group_admins') },
    'admins.delete':     { label: t('adm_perm_admins_delete'),     group: t('adm_perm_group_admins') },
    // Wallet
    'wallet.view':       { label: t('adm_perm_wallet_view'),       group: t('adm_perm_group_wallet') },
    'wallet.manage':     { label: t('adm_perm_wallet_manage'),     group: t('adm_perm_group_wallet') },
    'wallet.reward':     { label: t('adm_perm_wallet_reward'),     group: t('adm_perm_group_wallet') },
    // Referral
    'referral.manage':   { label: t('adm_perm_referral_manage'),   group: t('adm_perm_group_referral') },
    'referral.reward':   { label: t('adm_perm_referral_reward'),   group: t('adm_perm_group_referral') },
    // Tickets
    'tickets.view':      { label: t('adm_perm_tickets_view'),      group: t('adm_perm_group_tickets') },
    'tickets.reply':     { label: t('adm_perm_tickets_reply'),      group: t('adm_perm_group_tickets') },
    'tickets.close':     { label: t('adm_perm_tickets_close'),      group: t('adm_perm_group_tickets') },
    // Notifications
    'notifications.send':    { label: t('adm_perm_notifications_send'),  group: t('adm_perm_group_notifications') },
    'notifications.manage':  { label: t('adm_perm_notifications_manage'),group: t('adm_perm_group_notifications') },
    // Market
    'market.manage':     { label: t('adm_perm_market_manage'),     group: t('adm_perm_group_market') },
    'market.alerts':     { label: t('adm_perm_market_alerts'),     group: t('adm_perm_group_market') },
    // System
    'system.logs':       { label: t('adm_perm_system_logs'),       group: t('adm_perm_group_system') },
    'system.settings':   { label: t('adm_perm_system_settings'),   group: t('adm_perm_group_system') },
    'system.maintenance':{ label: t('adm_perm_system_maintenance'), group: t('adm_perm_group_system') },
    // Advertisement
    'ads.banners':       { label: t('adm_perm_ads_banners'),       group: t('adm_perm_group_ads') },
    'ads.manage':        { label: t('adm_perm_ads_manage'),        group: t('adm_perm_group_ads') },
    // Campaigns
    'campaigns.view':    { label: (typeof currentLang !== 'undefined' && currentLang === 'en') ? 'View Campaigns' : 'مشاهده کمپین‌ها',   group: t('adm_sidebar_campaigns') },
    'campaigns.manage':  { label: (typeof currentLang !== 'undefined' && currentLang === 'en') ? 'Manage Campaigns' : 'مدیریت کمپین‌ها', group: t('adm_sidebar_campaigns') },
    // Membership
    'membership.manage': { label: (typeof currentLang !== 'undefined' && currentLang === 'en') ? 'Manage Membership' : 'مدیریت عضویت', group: t('adm_sidebar_membership') },
};

// Each role maps to a fixed set of permissions. Super Admin always gets ['*'].
const ADMIN_ROLES = {
    'super_admin':       { label: 'Super Admin', permissions: ['*'] },
    'administrator':     { label: 'Administrator', permissions: [
        'analysis.publish','analysis.edit','analysis.delete',
        'news.publish','news.edit','news.delete',
        'users.view','users.manage','users.block',
        'admins.view',
        'wallet.view','wallet.manage','wallet.reward',
        'referral.manage','referral.reward',
        'tickets.view','tickets.reply','tickets.close',
        'notifications.send','notifications.manage',
        'market.manage','market.alerts',
        'system.logs','system.settings','system.maintenance',
        'ads.banners','ads.manage',
        'campaigns.view','campaigns.manage',
        'membership.manage',
    ]},
    'content_manager':   { label: 'Content Manager', permissions: [
        'analysis.publish','analysis.edit','analysis.delete',
        'news.publish','news.edit','news.delete',
    ]},
    'market_analyst':    { label: 'Market Analyst', permissions: [
        'analysis.publish','analysis.edit',
        'market.manage','market.alerts',
    ]},
    'news_editor':       { label: 'News Editor', permissions: [
        'news.publish','news.edit','news.delete',
    ]},
    'support_manager':   { label: 'Support Manager', permissions: [
        'tickets.view','tickets.reply','tickets.close',
        'users.view',
    ]},
    'support_agent':     { label: 'Support Agent', permissions: [
        'tickets.view','tickets.reply',
    ]},
    'wallet_manager':    { label: 'Wallet Manager', permissions: [
        'wallet.view','wallet.manage','wallet.reward',
        'referral.manage','referral.reward',
    ]},
    'marketing_manager': { label: 'Marketing Manager', permissions: [
        'notifications.send','notifications.manage',
        'ads.banners','ads.manage',
        'campaigns.view','campaigns.manage',
    ]},
    'moderator':         { label: 'Moderator', permissions: [
        'users.view','users.block',
        'tickets.view','tickets.close',
    ]},
};

// Map sidebar sections → required permission(s). A section is shown if the
// admin has ANY of the listed permissions (or '*' / is_super).
const ADMIN_SECTION_PERMS = {
    'dashboard':           null,  // all admins see the dashboard
    'users':               ['users.view','users.manage','users.block'],
    'admins':              ['admins.view','admins.add','admins.edit','admins.delete'],
    'tickets':             ['tickets.view','tickets.reply','tickets.close'],
    'rewards':             ['wallet.reward','referral.reward'],
    'transactions':        ['wallet.view','wallet.manage'],
    'referrals':           ['referral.manage','referral.reward'],
    'reward-center':       ['wallet.reward','referral.reward'],
    'notification-center': ['notifications.send','notifications.manage'],
    'alert-economy':       ['market.alerts'],
    'advertisements':      ['ads.banners','ads.manage'],
    'vpn-purchases':       ['wallet.view','wallet.manage'],
    'campaigns':            ['campaigns.view','campaigns.manage'],
    'membership':          ['membership.manage'],
    'system-controls':     ['system.settings','system.maintenance'],
    'system-health':       ['system.settings'],
    'logs':                ['system.logs'],
};

// Check if current admin has a permission (or '*' / is_super).
function _adminHasPerm(perm) {
    if (!_adminData) return false;
    if (_adminData.is_super) return true;
    const perms = _adminData.permissions || [];
    if (perms.includes('*')) return true;
    if (perm && perms.includes(perm)) return true;
    return false;
}

// Check if current admin can access a section (any of its required perms).
function _adminCanAccessSection(section) {
    const required = ADMIN_SECTION_PERMS[section];
    if (!required) return true; // no permission required (e.g. dashboard)
    if (_adminData && _adminData.is_super) return true;
    const perms = _adminData ? (_adminData.permissions || []) : [];
    if (perms.includes('*')) return true;
    return required.some(p => perms.includes(p));
}

// ─── Helpers ────────────────────────────────────────────────

function adminEscapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.appendChild(document.createTextNode(String(str)));
    return div.innerHTML;
}

// A-1 FIX: Escape a value for safe use inside a JavaScript string literal
// within an HTML onclick attribute. This handles BOTH contexts:
//   1. HTML attribute context (quotes, angle brackets)
//   2. JavaScript string context (single quotes, backslashes)
// Use this for ANY dynamic value placed inside onclick="fn('VALUE')"
// or onclick="fn(\"VALUE\")" or template-literal onclick.
function adminEscapeJsId(value) {
    // First: HTML-escape for attribute context
    var htmlEscaped = adminEscapeHtml(String(value || ''));
    // Then: escape single quotes and backslashes for JS string context
    // adminEscapeHtml already converts ' to &#39; and " to &quot;,
    // but within onclick="..." the browser decodes HTML entities BEFORE
    // parsing the JS. So &#39; becomes ' again in the JS engine.
    // We need to prevent the ' from terminating the JS string.
    // Solution: replace &#39; (which decodes to ') with \\' (JS-escaped quote)
    // and replace &quot; (which decodes to ") with \\" (JS-escaped quote)
    // and backslash with \\\\
    return htmlEscaped
        .replace(/&#39;/g, '\\&#39;')   // &#39; → \' (prevent JS string termination)
        .replace(/&quot;/g, '\\&quot;')  // &quot; → \" (prevent JS string termination)
        .replace(/\\/g, '\\\\');          // \ → \\ (prevent JS escape sequence injection)
}

// SEC-01 FIX: Escape a value for safe interpolation into a QUOTED HTML
// ATTRIBUTE (value="…", src="…", placeholder="…").
// adminEscapeHtml (DOM text-node serialization above) escapes only & < > —
// double and single quotes pass through RAW, so a stored value like
//   x" autofocus onfocus="alert(1)
// terminates the value attribute early and injects NEW attributes (event
// handlers) / markup — stored XSS in every admin edit form that prefills
// input fields from DB-stored campaign/ad/template data (write path stores
// raw: length-only validation, no HTML sanitization).
// This helper escapes all five HTML-special characters, which is correct for
// double-quoted (and single-quoted) attribute serialization: entity-encoded
// quotes round-trip through innerHTML parsing back to the literal character,
// so legitimate values containing & < > " ' render identically. Use for ANY
// attribute-value interpolation of untrusted data; keep adminEscapeHtml for
// element TEXT content and adminEscapeJsId for inline JS-string contexts.
function adminEscapeAttr(s) {
    if (!s) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function adminFormatDate(iso) {
    if (!iso) return '—';
    try {
        const d = new Date(iso);
        // AD P2 (UX copy audit): unify admin date rendering — previously the
        // panel mixed en-US short dates (this helper, browser-local tz) with
        // fa-IR solar dates elsewhere (e.g. VPN purchases table). Now ONE
        // helper drives all admin dates: calendar follows the panel language
        // (fa → Persian solar, en → Gregorian) and the timezone is pinned to
        // Asia/Tehran — the app's canonical timezone (economy resets,
        // calendar events, missions) — so timestamps no longer depend on the
        // admin's browser locale/zone.
        // currentLang guard: admin.js loads after i18n.js, but the date
        // helper must never hard-crash if the dictionary failed to load.
        const _fa = (typeof currentLang === 'undefined') || (currentLang === 'fa');
        return _fa
            ? d.toLocaleDateString('fa-IR', {
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tehran',
            })
            : d.toLocaleDateString('en-US', {
                month: 'short', day: 'numeric', year: 'numeric',
                hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tehran',
            });
    } catch (e) {
        return String(iso);
    }
}

function adminFormatNumber(n) {
    if (n == null) return '0';
    return Number(n).toLocaleString('en-US');
}

function _formatCooldownHuman(seconds) {
    seconds = Number(seconds) || 0;
    if (seconds <= 0) return t('adm_no_cooldown');
    var hours = Math.floor(seconds / 3600);
    var days = Math.floor(hours / 24);
    if (days >= 7) return t('adm_cooldown_weeks', { n: (days / 7) });
    if (days >= 1) return t('adm_cooldown_days', { n: days });
    if (hours >= 1) return t('adm_cooldown_hours', { n: hours });
    return t('adm_cooldown_seconds', { n: seconds });
}

/**
 * @deprecated Use adminToast() instead. Kept as a thin alias so legacy call
 *   sites (admin settings, tickets, broadcasts) keep working without edits.
 */
function showAdminToast(message, type) {
    adminToast(message, type);
}

function adminEmpty(message) {
    return '<div class="admin-empty">' + adminEscapeHtml(message || 'No data found') + '</div>';
}

/**
 * Generate a loading skeleton grid (premium loading state).
 * @param {number} count - Number of skeleton cards
 * @returns {string} HTML for skeleton cards
 */
function adminSkeletonGrid(count) {
    count = count || 6;
    let html = '';
    for (let i = 0; i < count; i++) {
        html += '<div class="adm-skeleton adm-skeleton-card"></div>';
    }
    return html;
}

/**
 * Generate an error state with retry button.
 * @param {string} message - Error message
 * @param {string} retryFn - Function name to call on retry (e.g. 'loadAdminUsers')
 * @returns {string} HTML for error state
 */
function adminErrorState(message, retryFn) {
    return '<div class="admin-empty" style="color:#f87171;border-color:rgba(239,68,68,0.20);">' +
        adminEscapeHtml(message || t('adm_rc_load_error')) +
        (retryFn ? '<button class="adm-retry-btn" onclick="' + adminEscapeHtml(retryFn) + '()">' + t('adm_ads_retry_btn') + '</button>' : '') +
        '</div>';
}

/**
 * Check if the current load token is still valid.
 * Use at the start of async loaders: const token = _adminLoadToken;
 * Then after await: if (token !== _adminLoadToken) return;
 * This prevents stale responses from overwriting current section content.
 */
function _isLoadTokenStale(token) {
    return token !== _adminLoadToken;
}

/**
 * ROOT CAUSE FIX: Dedicated admin API fetch with retry + backoff + longer timeout.
 *
 * Previous version used app.js apiFetch() which had 3 critical problems:
 *   1. waitForApiReady(8000) — every admin request waited up to 8s for Telegram auth
 *   2. Request deduplication — two calls to same path shared one promise; if it
 *      failed, BOTH failed (cascade failure)
 *   3. No retry — one network hiccup → "Failed to load" → user must refresh
 *
 * adminApiFetch fixes all 3:
 *   - No waitForApiReady (admin has its own auth via X-Telegram-Init-Data header)
 *   - No deduplication (each call is independent)
 *   - 3 retry attempts with exponential backoff (1s, 2s, 4s)
 *   - 30s timeout (was 15s — too short for system-health with 8 service checks)
 *   - Cache-Control: no-store (never use browser cache for admin data)
 *
 * @param {string} path - API path (e.g. '/api/admin/dashboard')
 * @param {object} options - fetch options
 * @returns {Promise<object>} parsed JSON response
 */
async function adminApiFetch(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    let hasIdempotencyKey = false;
    if (options.headers) {
        if (typeof Headers !== 'undefined' && options.headers instanceof Headers) {
            hasIdempotencyKey = Boolean(String(options.headers.get('X-Idempotency-Key') || '').trim());
        } else if (typeof options.headers === 'object') {
            for (const [k, v] of Object.entries(options.headers)) {
                if (k.toLowerCase() === 'x-idempotency-key' && v != null && String(v).trim() !== '') {
                    hasIdempotencyKey = true;
                    break;
                }
            }
        }
    }
    const isSafeMethod = method === 'GET' || method === 'HEAD';
    const canAutoRetry = isSafeMethod || hasIdempotencyKey;
    const maxRetries = canAutoRetry ? 3 : 1;
    const baseDelay = 1000; // 1s, 2s, 4s
    const url = `${API_BASE}${path}`;

    // Bounded cold-start auth readiness: wait briefly ONLY when initData is empty
    // and ensureTelegramAuthReady is available. Never store raw initData beyond request headers.
    if ((typeof getTelegramInitData !== 'function' || !getTelegramInitData()) && typeof ensureTelegramAuthReady === 'function') {
        try { await ensureTelegramAuthReady(2500); } catch (_) {}
    }

    let lastError = null;
    let authRetried = false;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        const currentInitData = (typeof getTelegramInitData === 'function') ? getTelegramInitData() : '';
        const extraHeaders = {};
        if (options.headers) {
            if (typeof Headers !== 'undefined' && options.headers instanceof Headers) {
                options.headers.forEach((v, k) => { extraHeaders[k] = v; });
            } else if (typeof options.headers === 'object') {
                Object.assign(extraHeaders, options.headers);
            }
        }
        const headers = {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            ...(currentInitData ? { 'X-Telegram-Init-Data': currentInitData } : {}),
            ...extraHeaders,
        };
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 30000); // 30s timeout
            const fetchOpts = { ...options, method, headers, signal: controller.signal };
            const res = await fetch(url, fetchOpts);
            clearTimeout(timeoutId);

            if (!res.ok) {
                let detail = '';
                try { detail = await res.text(); } catch (_) {}
                let errMsg = detail || `HTTP ${res.status}`;
                let errorBody = null;
                try { const j = JSON.parse(detail); errorBody = j; if (j.detail) errMsg = j.detail; if (j.message) errMsg = j.message; } catch (_) {}
                const err = new Error(errMsg);
                err.status = res.status;
                err.body = errorBody;
                // Single bounded 401 auth-transition retry ONLY on idempotent requests when auth transitions
                if (res.status === 401 && canAutoRetry && !authRetried && typeof ensureTelegramAuthReady === 'function' && attempt < maxRetries - 1) {
                    authRetried = true;
                    try { await ensureTelegramAuthReady(2000); } catch (_) {}
                    const refreshed = (typeof getTelegramInitData === 'function') ? getTelegramInitData() : '';
                    if (refreshed && refreshed !== currentInitData) {
                        continue;
                    }
                }
                // Don't retry on 401/403/422 — auth/validation errors
                // Don't retry on 404 — resource already deleted (double-click)
                // Don't retry on 409 — conflict (CAMPAIGN_RECENTLY_SENT, already exists)
                // These are permanent client errors — retrying won't help.
                if (res.status === 401 || res.status === 403 || res.status === 422 || res.status === 404 || res.status === 409) {
                    throw err;
                }
                // Retry on 500/502/503/504 and network errors (only if canAutoRetry)
                throw err;
            }

            // Parse JSON — if response is HTML (CF error page), throw
            try {
                return await res.json();
            } catch (parseErr) {
                throw new Error(`Invalid JSON response from ${path}`);
            }
        } catch (e) {
            lastError = e;
            // Don't retry on auth/validation/client errors
            if (e.status === 401 || e.status === 403 || e.status === 422 || e.status === 404 || e.status === 409) {
                throw e;
            }
            // Last attempt (or non-idempotent single-attempt mutation) — throw immediately
            if (attempt >= maxRetries - 1) {
                throw e;
            }
            // Wait before retry (exponential backoff: 1s, 2s, 4s)
            const delay = baseDelay * Math.pow(2, attempt);
            await new Promise(r => setTimeout(r, delay));
        }
    }
    throw lastError || new Error('Request failed after ' + maxRetries + ' attempts');
}
// Make adminApiFetch available globally
window.adminApiFetch = adminApiFetch;

/**
 * Show a toast notification in the admin panel.
 * @param {string} message - The message to display
 * @param {string} type - 'success' | 'error' | 'info'
 */
function adminToast(message, type) {
    var t = document.createElement('div');
    t.className = 'admin-toast admin-toast-' + (type || 'info');
    t.textContent = message || '';
    t.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:99999;padding:10px 20px;border-radius:10px;font-size:13px;font-weight:700;font-family:inherit;transition:opacity 0.3s ease,transform 0.3s ease;opacity:0;transform:translateX(-50%) translateY(10px);';
    if (type === 'success') { t.style.background = 'rgba(0,200,150,0.95)'; t.style.color = '#020611'; }
    else if (type === 'error') { t.style.background = 'rgba(255,77,77,0.95)'; t.style.color = '#FFF'; }
    else { t.style.background = 'rgba(245,166,35,0.95)'; t.style.color = '#020611'; }
    document.body.appendChild(t);
    requestAnimationFrame(function() {
        t.style.opacity = '1';
        t.style.transform = 'translateX(-50%) translateY(0)';
    });
    setTimeout(function() {
        t.style.opacity = '0';
        t.style.transform = 'translateX(-50%) translateY(10px)';
        setTimeout(function() { if (t.parentNode) t.parentNode.removeChild(t); }, 300);
    }, 2500);
}

function adminBadge(text, color) {
    const cls = {
        green: 'admin-badge-green',
        red: 'admin-badge-red',
        orange: 'admin-badge-orange',
        blue: 'admin-badge-blue',
        gray: 'admin-badge-gray'
    };
    return '<span class="admin-badge ' + (cls[color] || cls.gray) + '">' + adminEscapeHtml(text) + '</span>';
}

function adminStatCard(value, label) {
    return '<div class="admin-stat-card"><div class="admin-stat-value">' +
        adminEscapeHtml(String(value)) +
        '</div><div class="admin-stat-label">' + adminEscapeHtml(label) + '</div></div>';
}

/**
 * Enhanced stat card with icon and color theming.
 * @param {string} value - The stat value
 * @param {string} label - The stat label
 * @param {string} iconKey - Key in _adminStatIcons
 * @param {string} color - Color theme: 'orange'|'green'|'blue'|'red'|'purple'|'gray'
 */
function adminStatCardV2(value, label, iconKey, color) {
    const icons = {
        users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
        active: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
        new: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/></svg>',
        tickets: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
        open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
        tx: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>',
        rewards: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><circle cx="12" cy="8" r="6"/><path d="M8.21 13.89 7 23l5-3 5 3-1.21-9.12"/></svg>',
        admins: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    };
    const colors = {
        orange: { bg: 'rgba(247,147,26,0.12)', color: '#f7b950', glow: 'rgba(247,147,26,0.08)' },
        green: { bg: 'rgba(0,200,150,0.12)', color: '#4ade80', glow: 'rgba(0,200,150,0.08)' },
        blue: { bg: 'rgba(96,165,250,0.12)', color: '#60a5fa', glow: 'rgba(96,165,250,0.08)' },
        red: { bg: 'rgba(239,68,68,0.12)', color: '#f87171', glow: 'rgba(239,68,68,0.08)' },
        purple: { bg: 'rgba(167,139,250,0.12)', color: '#a78bfa', glow: 'rgba(167,139,250,0.08)' },
        gray: { bg: 'rgba(255,255,255,0.06)', color: '#a8b2c5', glow: 'rgba(255,255,255,0.04)' },
    };
    const c = colors[color] || colors.orange;
    const icon = icons[iconKey] || icons.users;
    return '<div class="adm-stat-card-v2" style="--stat-bg:' + c.bg + ';--stat-color:' + c.color + ';--stat-glow:' + c.glow + '">' +
        '<div class="adm-stat-card-v2-icon">' + icon + '</div>' +
        '<div class="adm-stat-card-v2-value">' + adminEscapeHtml(String(value)) + '</div>' +
        '<div class="adm-stat-card-v2-label">' + adminEscapeHtml(label) + '</div>' +
        '</div>';
}

function adminPagination(containerId, currentPage, totalPages, loadFn) {
    const container = document.getElementById(containerId);
    if (!container || totalPages <= 1) {
        if (container) container.innerHTML = '';
        return;
    }
    let html = '';
    html += '<button ' + (currentPage <= 1 ? 'disabled' : '') +
        ' onclick="' + loadFn + '(' + (currentPage - 1) + ')">Prev</button>';
    html += '<span style="color:var(--text-secondary);font-size:13px;padding:6px 8px;">' +
        currentPage + ' / ' + totalPages + '</span>';
    html += '<button ' + (currentPage >= totalPages ? 'disabled' : '') +
        ' onclick="' + loadFn + '(' + (currentPage + 1) + ')">Next</button>';
    container.innerHTML = html;
}

// ─── Initialize ─────────────────────────────────────────────

async function initAdminPanel() {
    // Fetch the current admin's role + permissions from the backend.
    // This is the SINGLE source of truth for sidebar visibility + permission
    // checks. Without this, a newly-added admin sees all sidebar items but
    // gets 403 on every click (the "new admin can't access panel" bug).
    await _fetchAdminData();
    _adminPanelInitialized = true;
}

// Fetch the current admin's role + permissions from /api/admin/is-admin.
// Stores the result in _adminData and rebuilds the sidebar accordingly.
// Called on panel open AND after any role/permission change (add/edit/remove admin).
async function _fetchAdminData() {
    try {
        if ((typeof getTelegramInitData !== 'function' || !getTelegramInitData()) && typeof ensureTelegramAuthReady === 'function') {
            await ensureTelegramAuthReady(2500).catch(() => false);
        }
        const data = await adminApiFetch('/api/admin/is-admin');
        if (data && data.is_admin) {
            _adminData = {
                is_admin: true,
                role: data.role || '',
                permissions: data.permissions || [],
                is_super: Boolean(data.is_super),
            };
        } else {
            _adminData = { is_admin: false, role: '', permissions: [], is_super: false };
        }
    } catch (e) {
        console.warn('[ADMIN] _fetchAdminData failed:', e?.message);
        _adminData = { is_admin: false, role: '', permissions: [], is_super: false };
    }
    // Rebuild sidebar based on actual permissions
    _applySidebarPermissions();
    _updateAdminSidebarUser();
    return _adminData;
}

// Show/hide sidebar nav items based on _adminData permissions.
// Items the admin can't access are hidden (display:none) — NOT removed — so
// the DOM structure stays stable. This runs on every panel open.
function _applySidebarPermissions() {
    const navItems = document.querySelectorAll('.adm-nav-item, .admin-nav-item');
    navItems.forEach(function (item) {
        const section = item.getAttribute('data-admin-section');
        if (!section) return;
        const canAccess = _adminCanAccessSection(section);
        item.style.display = canAccess ? '' : 'none';
    });
}

// ─── Panel Open / Close ─────────────────────────────────────

// Section labels (Persian) for the header subtitle
const _adminSectionLabels = {
    'dashboard': t('adm_sidebar_dashboard'),
    'users': t('adm_sidebar_users'),
    'admins': t('adm_sidebar_admins'),
    'tickets': t('adm_sidebar_tickets'),
    'broadcast': t('adm_stat_broadcast'),
    'rewards': t('adm_sidebar_rewards'),
    'transactions': t('adm_sidebar_transactions'),
    'referrals': t('adm_sidebar_referral'),
    'reward-center': t('adm_sidebar_reward_center'),
    'notification-center': t('adm_sidebar_notification_center'),
    'alert-economy': t('adm_sidebar_alert_economy'),
    'advertisements': t('adm_sidebar_ads'),
    'campaigns': t('adm_sidebar_campaigns'),
    'system-controls': t('adm_sidebar_system_control'),
    'system-health': t('adm_sidebar_health'),
    'logs': t('adm_sidebar_logs'),
    'membership': t('adm_sidebar_membership'),
};

function openAdminPanel() {
    const panel = document.getElementById('admin-panel');
    if (!panel) return;
    panel.style.display = 'flex';
    _adminPanelOpen = true;
    document.body.style.overflow = 'hidden';
    // Fetch admin data (role + permissions) BEFORE building sidebar / loading
    // any section. This ensures the sidebar reflects the admin's real access.
    _fetchAdminData().then(function () {
        // If the current section is not accessible, fall back to dashboard.
        if (!_adminCanAccessSection(_currentAdminSection)) {
            _currentAdminSection = 'dashboard';
        }
        // Update admin sidebar user info
        _updateAdminSidebarUser();
        // Load dashboard by default (or the current section if accessible)
        if (_currentAdminSection === 'dashboard') {
            loadAdminDashboard();
        } else {
            switchAdminSection(_currentAdminSection, null);
        }
    });
    // On mobile, start with sidebar closed (content visible).
    // On desktop, sidebar is always visible via CSS.
    closeAdminSidebar();
}

function closeAdminPanel() {
    const panel = document.getElementById('admin-panel');
    if (!panel) return;
    panel.style.display = 'none';
    _adminPanelOpen = false;
    document.body.style.overflow = '';
    closeAdminSidebar();
}

// ─── Sidebar Toggle (hamburger menu) ────────────────────────

function toggleAdminSidebar() {
    const sidebar = document.getElementById('adm-sidebar');
    const backdrop = document.getElementById('adm-sidebar-backdrop');
    if (!sidebar) return;
    const isOpen = sidebar.classList.contains('open');
    if (isOpen) {
        closeAdminSidebar();
    } else {
        openAdminSidebar();
    }
}

function openAdminSidebar() {
    const sidebar = document.getElementById('adm-sidebar');
    const backdrop = document.getElementById('adm-sidebar-backdrop');
    if (sidebar) sidebar.classList.add('open');
    if (backdrop) backdrop.classList.add('open');
}

function closeAdminSidebar() {
    const sidebar = document.getElementById('adm-sidebar');
    const backdrop = document.getElementById('adm-sidebar-backdrop');
    if (sidebar) sidebar.classList.remove('open');
    if (backdrop) backdrop.classList.remove('open');
}

// ─── Update admin sidebar user info from current user ───────

function _updateAdminSidebarUser() {
    try {
        // Try to read from getTelegramUser() if available (defined in app.js)
        const tg = (typeof getTg === 'function') ? getTg() : null;
        const u = tg?.initDataUnsafe?.user || (typeof getTelegramUser === 'function' ? getTelegramUser() : null);
        const nameEl = document.querySelector('.adm-sidebar-username');
        const roleEl = document.querySelector('.adm-sidebar-userrole');
        const avatarEl = document.querySelector('.adm-sidebar-avatar');
        if (u) {
            const fullName = ((u.first_name || '') + ' ' + (u.last_name || '')).trim();
            if (nameEl) nameEl.textContent = fullName || t('adm_role_admin');
            if (avatarEl) avatarEl.textContent = (u.first_name || 'A').charAt(0).toUpperCase();
        }
        // Show the admin's real role + permission count from _adminData
        if (roleEl) {
            const role = _adminData.role || '';
            const roleLabel = ADMIN_ROLES[role] ? ADMIN_ROLES[role].label : (role || t('adm_role_admin'));
            const permCount = _adminData.is_super ? '∞' : (_adminData.permissions || []).length;
            roleEl.textContent = roleLabel + ' · ' + t('adm_perm_count', { n: permCount });
        }
    } catch (e) { /* ignore */ }
}

function switchAdminSection(section, btn) {
    // Permission guard: if the admin can't access this section, refuse + toast
    if (!_adminCanAccessSection(section)) {
        showAdminToast(t('adm_no_access'), 'error');
        return;
    }
    _currentAdminSection = section;
    // Increment load token — any in-flight loader from a previous section
    // will see a stale token and discard its response.
    _adminLoadToken++;

    // Update nav buttons (both new .adm-nav-item and legacy .admin-nav-item)
    const navItems = document.querySelectorAll('.adm-nav-item, .admin-nav-item');
    navItems.forEach(function (item) { item.classList.remove('active'); });
    if (btn) {
        btn.classList.add('active');
    } else {
        const target = document.querySelector('.adm-nav-item[data-admin-section="' + section + '"], .admin-nav-item[data-admin-section="' + section + '"]');
        if (target) target.classList.add('active');
    }

    // Update content sections (both .adm-section and legacy .admin-section)
    const sections = document.querySelectorAll('.adm-section, .admin-section');
    sections.forEach(function (s) { s.classList.remove('active'); });
    const activeSection = document.getElementById('admin-section-' + section);
    if (activeSection) activeSection.classList.add('active');

    // Update header subtitle label
    const labelEl = document.getElementById('adm-section-label');
    if (labelEl) labelEl.textContent = _adminSectionLabels[section] || section;

    // Scroll sidebar item into view
    if (btn && btn.scrollIntoView) {
        try { btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' }); } catch (e) {}
    }

    // On mobile, close sidebar after selection
    if (window.matchMedia && window.matchMedia('(max-width: 899px)').matches) {
        closeAdminSidebar();
    }

    // Load section data
    switch (section) {
        case 'dashboard': loadAdminDashboard(); break;
        case 'admins': loadAdminList(); break;
        case 'users': loadAdminUsers(1); break;
        case 'tickets': loadAdminTickets(1); break;
        case 'rewards': loadAdminRewards(); break;
        case 'transactions': loadAdminTransactions(1); break;
        case 'referrals': loadAdminReferrals(); break;
        case 'reward-center': loadRewardCenterOverview(); break;
        case 'notification-center': loadNpOverview(); break;
        case 'alert-economy': loadAlertEconomyDashboard(); loadAlertEconomyConfigs(); break;
        case 'advertisements': loadAdvertisementsOverview(); break;
        case 'campaigns': loadAdminCampaigns(1); break;
        case 'membership': loadAdminMembership(); break;
        case 'system-controls': loadMaintenanceSettings(); loadMaintenanceNotifTexts(); break;
        case 'system-health': loadAdminSystemHealth(); break;
        case 'logs': loadAdminLogs(1); break;
    }

    // Scroll content to top
    const content = document.getElementById('admin-content');
    if (content) content.scrollTop = 0;
}

// ─── Maintenance Mode Admin Controls ─────────────────────────

async function loadMaintenanceSettings() {
    const statusEl = document.getElementById('adm-maint-status');
    try {
        const data = await adminApiFetch('/api/system/status');
        if (!data) throw new Error('No data');
        const maint = data.maintenance || {};
        const toggle = document.getElementById('adm-maint-toggle');
        const body = document.getElementById('adm-maint-body');
        const titleInput = document.getElementById('adm-maint-title-input');
        const descInput = document.getElementById('adm-maint-desc-input');
        const progressInput = document.getElementById('adm-maint-progress');
        const progressVal = document.getElementById('adm-progress-val');
        const progressFill = document.getElementById('adm-progress-fill');
        const statStatus = document.getElementById('adm-stat-maint-status');
        const statProgress = document.getElementById('adm-stat-maint-progress');
        const statUpdated = document.getElementById('adm-stat-maint-updated');

        if (toggle) toggle.checked = Boolean(maint.enabled);
        if (body) body.style.display = Boolean(maint.enabled) ? 'flex' : 'none';
        if (titleInput) titleInput.value = maint.title || '';
        if (descInput) descInput.value = maint.description || '';
        const pct = Math.max(0, Math.min(100, Number(maint.progress) || 0));
        if (progressInput) progressInput.value = pct;
        if (progressVal) progressVal.textContent = pct + '%';
        if (progressFill) progressFill.style.width = pct + '%';
        if (statStatus) {
            statStatus.textContent = maint.enabled ? t('adm_status_active') : t('adm_status_inactive');
            statStatus.style.color = maint.enabled ? '#f7b950' : '#a8b2c5';
        }
        if (statProgress) statProgress.textContent = pct + '%';
        if (statUpdated) statUpdated.textContent = maint.updated_at ? adminFormatDate(maint.updated_at) : '—';
    } catch (e) {
        if (statusEl) {
            statusEl.className = 'adm-maint-status error';
            statusEl.textContent = t('adm_load_error_status') + (e.message || t('adm_status_unknown'));
        }
        console.error('loadMaintenanceSettings:', e);
    }
}

function onMaintenanceToggleChange(checked) {
    const body = document.getElementById('adm-maint-body');
    if (body) body.style.display = checked ? 'flex' : 'none';
}

function onMaintenanceProgressChange(val) {
    const pct = Math.max(0, Math.min(100, Number(val) || 0));
    const valEl = document.getElementById('adm-progress-val');
    const fillEl = document.getElementById('adm-progress-fill');
    if (valEl) valEl.textContent = pct + '%';
    if (fillEl) fillEl.style.width = pct + '%';
}

async function saveMaintenanceSettings() {
    const statusEl = document.getElementById('adm-maint-status');
    const toggle = document.getElementById('adm-maint-toggle');
    const titleInput = document.getElementById('adm-maint-title-input');
    const descInput = document.getElementById('adm-maint-desc-input');
    const progressInput = document.getElementById('adm-maint-progress');

    const payload = {
        enabled: Boolean(toggle && toggle.checked),
        title: (titleInput && titleInput.value.trim()) || t('adm_maint_title_ph'),
        description: (descInput && descInput.value.trim()) || t('adm_maint_desc_default'),
        progress: Math.max(0, Math.min(100, Number(progressInput && progressInput.value) || 0)),
    };

    try {
        const data = await adminApiFetch('/api/admin/maintenance', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        // CRITICAL FIX: Use the response data to update the UI immediately,
        // rather than re-fetching from /api/system/status which might return
        // stale data if KV write failed but in-memory fallback is active.
        if (data && data.maintenance) {
            const m = data.maintenance;
            // Update the form to reflect the saved state
            if (toggle) toggle.checked = Boolean(m.enabled);
            const body = document.getElementById('adm-maint-body');
            if (body) body.style.display = Boolean(m.enabled) ? 'flex' : 'none';
            const statStatus = document.getElementById('adm-stat-maint-status');
            if (statStatus) {
                statStatus.textContent = m.enabled ? t('adm_status_active') : t('adm_status_inactive');
                statStatus.style.color = m.enabled ? '#f7b950' : '#a8b2c5';
            }
            const statProgress = document.getElementById('adm-stat-maint-progress');
            if (statProgress) statProgress.textContent = (m.progress || 0) + '%';
            const statUpdated = document.getElementById('adm-stat-maint-updated');
            if (statUpdated) statUpdated.textContent = m.updated_at ? adminFormatDate(m.updated_at) : '—';
        }

        if (statusEl) {
            statusEl.className = 'adm-maint-status success';
            if (data && data.warning) {
                statusEl.textContent = t('adm_maint_saved_cache_prefix') + data.warning;
            } else {
                statusEl.textContent = t('adm_maint_saved_ok');
            }
        }
        showAdminToast(data && data.warning ? t('adm_maint_saved_cache_toast') : t('adm_maint_saved_toast'), 'success');

        // Reload to confirm state persisted (but the UI already shows the correct state)
        loadMaintenanceSettings();
    } catch (e) {
        if (statusEl) {
            statusEl.className = 'adm-maint-status error';
            statusEl.textContent = t('adm_maint_save_error_prefix') + (e.message || t('adm_status_unknown'));
        }
        showAdminToast(t('adm_maint_save_error_toast'), 'error');
        console.error('saveMaintenanceSettings:', e);
    }
}

/**
 * Quick Maintenance Presets — one-click scenarios for common maintenance situations.
 * Each preset fills the form fields with appropriate values + saves automatically.
 * @param {string} presetKey - 'deploy'|'upgrade'|'database'|'emergency'|'end'
 */
const MAINT_PRESETS = {
    deploy: {
        enabled: true,
        title: t('adm_preset_new_release_title'),
        description: t('adm_preset_new_release_desc'),
        progress: 25,
    },
    upgrade: {
        enabled: true,
        title: t('adm_preset_upgrade_title'),
        description: t('adm_preset_upgrade_desc'),
        progress: 50,
    },
    database: {
        enabled: true,
        title: t('adm_preset_migration_title'),
        description: t('adm_preset_migration_desc'),
        progress: 75,
    },
    emergency: {
        enabled: true,
        title: t('adm_preset_hotfix_title'),
        description: t('adm_preset_hotfix_desc'),
        progress: 10,
    },
    end: {
        enabled: false,
        title: t('adm_preset_end_title'),
        description: t('adm_maint_desc_default'),
        progress: 100,
    },
};

async function applyMaintenancePreset(presetKey) {
    const preset = MAINT_PRESETS[presetKey];
    if (!preset) {
        showAdminToast(t('adm_preset_unknown'), 'error');
        return;
    }

    // Confirm before enabling maintenance (not for 'end' preset)
    if (preset.enabled) {
        const confirmed = confirm(
            t('adm_preset_enable_confirm', { title: preset.title })
        );
        if (!confirmed) return;
    } else {
        const confirmed = confirm(t('adm_preset_end_confirm'));
        if (!confirmed) return;
    }

    // Fill form fields
    const toggle = document.getElementById('adm-maint-toggle');
    const titleInput = document.getElementById('adm-maint-title-input');
    const descInput = document.getElementById('adm-maint-desc-input');
    const progressInput = document.getElementById('adm-maint-progress');
    const body = document.getElementById('adm-maint-body');

    if (toggle) toggle.checked = preset.enabled;
    if (titleInput) titleInput.value = preset.title;
    if (descInput) descInput.value = preset.description;
    if (progressInput) progressInput.value = preset.progress;
    if (body) body.style.display = preset.enabled ? 'flex' : 'none';

    // Update progress display
    onMaintenanceProgressChange(preset.progress);

    // Save automatically
    await saveMaintenanceSettings();

    // Reload dashboard banner to reflect new state
    if (typeof loadDashboardMaintenanceBanner === 'function') {
        loadDashboardMaintenanceBanner();
    }
}

// ─── Dashboard ──────────────────────────────────────────────

async function loadAdminDashboard() {
    const grid = document.getElementById('admin-stats-grid');
    const activityList = document.getElementById('admin-activity-list');
    if (!grid) return;

    const token = _adminLoadToken;
    const seq = ++_adminDashboardSeq;

    // Load maintenance status banner (independent of dashboard API, bound to current load token)
    loadDashboardMaintenanceBanner(token);

    grid.innerHTML = adminSkeletonGrid(8);
    if (activityList) activityList.innerHTML = '<div class="adm-skeleton" style="height:60px;margin-bottom:8px;"></div><div class="adm-skeleton" style="height:60px;margin-bottom:8px;"></div><div class="adm-skeleton" style="height:60px;"></div>';

    try {
        const data = await adminApiFetch('/api/admin/dashboard');
        if (_isLoadTokenStale(token) || seq !== _adminDashboardSeq) return; // Section switched or superseded, discard stale response
        if (!data) throw new Error('No data');

        // Stats — ROOT CAUSE FIX: match new backend field names exactly.
        // Previous version expected 'new_users_today' (didn't exist) and
        // 'total_rewards' (didn't exist) → those cards showed nothing.
        let statsHtml = '';
        if (data.stats) {
            const s = data.stats;
            // Helper: show '--' for null values (metrics we can't compute)
            const fmt = function (v) { return (v == null) ? '--' : adminFormatNumber(v); };
            // User metrics (top row — most important)
            statsHtml += adminStatCardV2(fmt(s.total_users), t('adm_stat_total_users'), 'users', 'blue');
            statsHtml += adminStatCardV2(fmt(s.new_today), t('adm_stat_new_today'), 'new', 'green');
            statsHtml += adminStatCardV2(fmt(s.new_this_week), t('adm_stat_new_this_week'), 'week', 'purple');
            statsHtml += adminStatCardV2(fmt(s.new_this_month), t('adm_stat_new_this_month'), 'month', 'purple');
            statsHtml += adminStatCardV2(fmt(s.joined_channel), t('adm_stat_joined_channel'), 'channel', 'green');
            statsHtml += adminStatCardV2(fmt(s.join_percentage) + '%', t('adm_stat_join_percentage'), 'percent', 'orange');
            statsHtml += adminStatCardV2(fmt(s.joined_bot), t('adm_stat_joined_bot'), 'bot', 'blue');
            statsHtml += adminStatCardV2(fmt(s.opened_mini_app), t('adm_stat_opened_mini_app'), 'app', 'blue');
            // Alert metrics
            statsHtml += adminStatCardV2(fmt(s.active_alerts), t('adm_stat_active_alerts'), 'alerts', 'orange');
            statsHtml += adminStatCardV2(fmt(s.triggered_today), t('adm_stat_triggered_today'), 'triggered', 'green');
            // Other metrics
            statsHtml += adminStatCardV2(fmt(s.open_tickets), t('adm_stat_open_tickets'), 'open', 'red');
            statsHtml += adminStatCardV2(fmt(s.total_transactions), t('adm_stat_total_transactions'), 'tx', 'orange');
            statsHtml += adminStatCardV2(fmt(s.admins_count), t('adm_stat_admins_count'), 'admins', 'purple');
        }
        grid.innerHTML = statsHtml || adminEmpty(t('adm_stat_no_stats'));

        // Activity
        if (activityList && data.recent_activity) {
            // PHASE 3 FIX (Bug 2): Backend returns an OBJECT {admin_logs, analyses, tickets},
            // not an array. Previous code called .forEach on the object → activity feed
            // was always empty. Now we flatten the object into a single activity array.
            const ra = data.recent_activity;
            const activities = [];
            if (Array.isArray(ra.admin_logs)) {
                ra.admin_logs.forEach(function (a) {
                    activities.push({
                        type: 'admin',
                        message: 'Admin ' + adminEscapeHtml(a.admin_id) + ': ' + adminEscapeHtml(a.action) +
                            (a.target_type ? ' → ' + adminEscapeHtml(a.target_type) : ''),
                        created_at: a.created_at,
                    });
                });
            }
            if (Array.isArray(ra.analyses)) {
                ra.analyses.forEach(function (a) {
                    activities.push({
                        type: 'analysis',
                        message: t('adm_act_new_analysis', { coin: adminEscapeHtml(a.coin || '') }) + (a.author ? t('adm_act_analysis_by_author', { author: adminEscapeHtml(a.author) }) : ''),
                        created_at: a.created_at,
                    });
                });
            }
            if (Array.isArray(ra.tickets)) {
                ra.tickets.forEach(function (activity) {
                    activities.push({
                        type: 'user',
                        message: t('adm_act_ticket', { title: adminEscapeHtml(activity.title || ''), status: adminEscapeHtml(activity.status || '') }),
                        created_at: activity.created_at,
                    });
                });
            }
            // Sort by created_at DESC
            activities.sort(function (a, b) {
                return new Date(b.created_at || 0) - new Date(a.created_at || 0);
            });
            const topActivities = activities.slice(0, 10);

            if (topActivities.length === 0) {
                activityList.innerHTML = adminEmpty(t('adm_act_no_recent'));
            } else {
                let actHtml = '';
                topActivities.forEach(function (act) {
                    const dotColor = act.type === 'admin' ? 'orange' :
                        act.type === 'error' ? 'red' :
                            act.type === 'user' ? 'blue' : 'green';
                    actHtml += '<div class="admin-activity-item">' +
                        '<div class="admin-activity-dot ' + dotColor + '"></div>' +
                        '<div style="flex:1;min-width:0;">' + act.message + '</div>' +
                        '<div class="admin-activity-time">' + adminFormatDate(act.created_at) + '</div>' +
                        '</div>';
                });
                activityList.innerHTML = actHtml;
            }
        } else if (activityList) {
            activityList.innerHTML = adminEmpty(t('adm_act_no_recent'));
        }
    } catch (e) {
        if (_isLoadTokenStale(token) || seq !== _adminDashboardSeq) return;
        grid.innerHTML = adminErrorState(t('adm_act_load_failed'), 'loadAdminDashboard');
        if (activityList) activityList.innerHTML = adminErrorState(t('adm_act_load_failed'), 'loadAdminDashboard');
        console.error('loadAdminDashboard:', e);
    }
}

/**
 * Load maintenance status into the dashboard banner.
 * This is independent of the main dashboard API so the banner always works
 * even if /api/admin/dashboard fails.
 */
async function loadDashboardMaintenanceBanner(expectedToken) {
    const banner = document.getElementById('adm-maint-banner');
    const titleEl = document.getElementById('adm-maint-banner-title');
    const subEl = document.getElementById('adm-maint-banner-sub');
    if (!banner || !titleEl || !subEl) return;

    const token = (expectedToken !== undefined && expectedToken !== null) ? expectedToken : _adminLoadToken;
    const seq = ++_dashboardBannerSeq;

    try {
        const data = await adminApiFetch('/api/system/status');
        if (_isLoadTokenStale(token) || seq !== _dashboardBannerSeq) return;
        if (!data || !data.maintenance) {
            titleEl.textContent = t('adm_maint_status_off_text');
            subEl.textContent = t('adm_maint_system_normal');
            banner.classList.remove('is-active');
            return;
        }
        const m = data.maintenance;
        if (m.enabled) {
            titleEl.textContent = t('adm_maint_status_on_text');
            const pct = Math.max(0, Math.min(100, Number(m.progress) || 0));
            subEl.textContent = t('adm_maint_progress_label_full', { pct: pct });
            banner.classList.add('is-active');
        } else {
            titleEl.textContent = t('adm_maint_status_off_ok');
            subEl.textContent = t('adm_maint_system_normal');
            banner.classList.remove('is-active');
        }
    } catch (e) {
        if (_isLoadTokenStale(token) || seq !== _dashboardBannerSeq) return;
        titleEl.textContent = t('adm_maint_status_unknown_text');
        subEl.textContent = t('adm_maint_status_error');
        banner.classList.remove('is-active');
    }
}

// ─── Admin Management ───────────────────────────────────────

async function loadAdminList() {
    const container = document.getElementById('admin-list');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);

    try {
        const data = await adminApiFetch('/api/admin/admins');
        if (!data || !Array.isArray(data.admins) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty(t('adm_no_admins'));
            return;
        }

        const admins = Array.isArray(data.admins) ? data.admins : (Array.isArray(data) ? data : []);
        if (admins.length === 0) {
            container.innerHTML = adminEmpty(t('adm_no_admins'));
            return;
        }

        let html = '';
        admins.forEach(function (admin) {
            const isActive = admin.active !== false && admin.is_active !== false;
            const role = admin.role || 'admin';
            const isSuper = role === 'super_admin' || admin.is_super;
            const perms = admin.permissions || [];
            const roleLabel = ADMIN_ROLES[role] ? ADMIN_ROLES[role].label : (isSuper ? 'Super Admin' : role);
            const displayName = admin.name || admin.username || (admin.first_name ? (admin.first_name + (admin.last_name ? ' ' + admin.last_name : '')) : t('adm_role_admin'));
            const tgId = String(admin.telegram_id || admin.id || '');
            const username = admin.username ? '@' + admin.username : null;
            const permCount = perms.includes('*') ? Object.keys(ADMIN_PERMISSIONS).length : perms.length;

            // Role badge color: super=red, administrator=orange, others=blue
            const roleBadgeColor = isSuper ? 'red' : (role === 'administrator' ? 'orange' : 'blue');
            // Status badge — FIX #2: "INACTIVE" (gray) instead of "BLOCKED" (red).
            // is_active=false means "no activity in 24h", NOT a ban/suspension.
            const statusBadge = isActive ? adminBadge(t('adm_status_active'), 'green') : adminBadge(t('adm_status_inactive'), 'gray');

            // Permission summary: show count + up to 3 badges, then "+N"
            let permBadgesHtml = '';
            if (perms.includes('*') || isSuper) {
                permBadgesHtml = adminBadge('FULL ACCESS', 'red');
            } else if (permCount > 0) {
                const shown = perms.slice(0, 3).map(function (p) {
                    const def = ADMIN_PERMISSIONS[p];
                    return adminBadge(def ? def.label : p, 'blue');
                }).join(' ');
                const extra = permCount > 3 ? ' <span class="admin-badge admin-badge-gray">+' + (permCount - 3) + '</span>' : '';
                permBadgesHtml = shown + extra;
            } else {
                permBadgesHtml = adminBadge(t('adm_admins_no_perms'), 'gray');
            }

            html += '<div class="admin-list-item adm-user-card">' +
                // Row 1: avatar + name + role badge + status badge
                '<div class="adm-card-top">' +
                    '<div class="adm-card-avatar">' + adminEscapeHtml((displayName || t('adm_admins_initial')).charAt(0)) + '</div>' +
                    '<div class="adm-card-id">' +
                        '<div class="adm-card-name">' + adminEscapeHtml(displayName) + '</div>' +
                        '<div class="adm-card-sub">' +
                            (username ? adminEscapeHtml(username) + ' · ' : '') +
                            'ID: <span class="adm-card-tgid">' + adminEscapeHtml(tgId) + '</span>' +
                        '</div>' +
                    '</div>' +
                    '<div class="adm-card-badges">' +
                        adminBadge(roleLabel, roleBadgeColor) +
                        statusBadge +
                    '</div>' +
                '</div>' +
                // Row 2: meta info (joined, last active, perm count)
                '<div class="adm-card-meta">' +
                    '<span class="adm-meta-item"><span class="adm-meta-label">' + t('adm_admins_label_membership') + '</span><span class="adm-meta-val adm-meta-val-date">' + adminFormatDate(admin.created_at) + '</span></span>' +
                    '<span class="adm-meta-item"><span class="adm-meta-label">' + t('adm_admins_label_last_login') + '</span><span class="adm-meta-val adm-meta-val-date">' + (admin.last_active ? adminFormatDate(admin.last_active) : '—') + '</span></span>' +
                    '<span class="adm-meta-item"><span class="adm-meta-label">' + t('adm_admins_label_perms') + '</span><span class="adm-meta-val">' + permCount + '</span></span>' +
                '</div>' +
                // Row 3: permission badges
                '<div class="adm-card-perms">' + permBadgesHtml + '</div>' +
                // Row 4: action buttons (fixed position)
                '<div class="adm-card-actions">' +
                    '<button class="admin-btn admin-btn-sm admin-btn-' + (isActive ? 'ghost' : 'green') +
                    '" onclick="toggleAdminActive(\'' + adminEscapeJsId(admin.id) + '\', ' + isActive + ')">' +
                    (isActive ? t('adm_admins_btn_deactivate') : t('adm_admins_btn_activate')) + '</button>' +
                    (!isSuper ? '<button class="admin-btn admin-btn-sm admin-btn-red" onclick="removeAdmin(\'' + adminEscapeJsId(admin.id) + '\', \'' + adminEscapeJsId(admin.telegram_id) + '\')">' + t('delete') + '</button>' : '<span class="adm-card-protected">' + t('adm_admins_protected') + '</span>') +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
    } catch (e) {
        container.innerHTML = adminErrorState(t('adm_admins_load_error'), 'loadAdminList');
        console.error('loadAdminList:', e);
    }
}

function openAddAdminForm() {
    const form = document.getElementById('admin-add-form');
    if (form) form.style.display = 'flex';
    // Render permission checkboxes grouped by category, pre-filled from the
    // default role (support_agent). Changing the role updates the checkboxes.
    _renderAdminPermChecks();
}

function closeAddAdminForm() {
    const form = document.getElementById('admin-add-form');
    if (form) form.style.display = 'none';
}

// Render permission checkboxes grouped by ADMIN_PERMISSIONS.group.
// Pre-checks the permissions of the currently selected role.
function _renderAdminPermChecks() {
    const container = document.getElementById('admin-new-permissions');
    if (!container) return;
    const roleSelect = document.getElementById('admin-new-role');
    const roleKey = roleSelect ? roleSelect.value : 'support_agent';
    const roleDef = ADMIN_ROLES[roleKey] || { permissions: [] };
    const rolePerms = roleDef.permissions.includes('*') ? Object.keys(ADMIN_PERMISSIONS) : roleDef.permissions;

    // Group permissions by their .group field
    const groups = {};
    for (const [key, def] of Object.entries(ADMIN_PERMISSIONS)) {
        if (!groups[def.group]) groups[def.group] = [];
        groups[def.group].push({ key, label: def.label });
    }

    let html = '';
    for (const [groupName, perms] of Object.entries(groups)) {
        html += '<div class="adm-perm-group"><div class="adm-perm-group-label">' + adminEscapeHtml(groupName) + '</div><div class="adm-perm-group-items">';
        for (const p of perms) {
            const checked = rolePerms.includes(p.key) ? 'checked' : '';
            html += '<label class="adm-chip"><input type="checkbox" value="' + adminEscapeHtml(p.key) + '" ' + checked + '> ' + adminEscapeHtml(p.label) + '</label>';
        }
        html += '</div></div>';
    }
    container.innerHTML = html;
}

// When the role <select> changes, re-render the permission checkboxes with
// the new role's default permissions pre-checked. Existing manual edits are
// overwritten — this is intentional (selecting a role = applying its template).
function _onAdminRoleChange() {
    _renderAdminPermChecks();
}

async function submitAddAdmin() {
    const telegramId = document.getElementById('admin-new-telegram-id');
    const role = document.getElementById('admin-new-role');
    const permChecks = document.querySelectorAll('#admin-new-permissions input[type="checkbox"]');

    if (!telegramId || !telegramId.value.trim()) {
        showAdminToast(t('adm_admins_err_tg_id_required'), 'error');
        return;
    }
    if (!/^\d{5,20}$/.test(telegramId.value.trim())) {
        showAdminToast(t('adm_admins_err_tg_id_invalid'), 'error');
        return;
    }

    const permissions = [];
    permChecks.forEach(function (cb) {
        if (cb.checked) permissions.push(cb.value);
    });

    try {
        await adminApiFetch('/api/admin/admins', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                telegram_id: telegramId.value.trim(),
                role: role ? role.value : 'support_agent',
                permissions: permissions
            })
        });
        showAdminToast(t('adm_admins_added'), 'success');
        closeAddAdminForm();
        if (telegramId) telegramId.value = '';
        loadAdminList();
    } catch (e) {
        showAdminToast(t('adm_admins_add_error') + (e.message || 'Unknown error'), 'error');
        console.error('submitAddAdmin:', e);
    }
}

async function toggleAdminActive(id, currentActive) {
    try {
        await adminApiFetch('/api/admin/admins/' + id, {
            method: 'PUT',
            body: JSON.stringify({ active: !currentActive })
        });
        showAdminToast(t('adm_admin_status_updated'), 'success');
        loadAdminList();
    } catch (e) {
        showAdminToast(t('adm_tk_status_update_failed'), 'error');
        console.error('toggleAdminActive:', e);
    }
}

function removeAdmin(id, telegramId) {
    // AD-014 fix (UX copy audit): localized destructive confirm naming the entity.
    if (!confirm(t('adm_admin_remove_confirm', { id: telegramId }))) return;
    adminApiFetch('/api/admin/admins/' + id, { method: 'DELETE' })
        .then(function () {
            showAdminToast(t('adm_admin_removed'), 'success');
            loadAdminList();
        })
        .catch(function (e) {
            // AD-014 fix: was t('adm_admin_status_updated').replace('به‌روزرسانی', 'حذف')
            // — a SUCCESS message mutated by string-replace: nonsense in fa
            // ('وضعیت ادمین حذف شد') and plain success text in en.
            showAdminToast(t('adm_admin_remove_failed'), 'error');
            console.error('removeAdmin:', e);
        });
}

// ─── Users ──────────────────────────────────────────────────

async function loadAdminUsers(page) {
    const container = document.getElementById('admin-users-list');
    const paginationEl = document.getElementById('admin-users-pagination');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);
    if (paginationEl) paginationEl.innerHTML = '';
    _adminUsersPage = page || 1;

    const token = _adminLoadToken;
    const seq = ++_adminUsersSeq;

    const searchInput = document.getElementById('admin-user-search');
    const search = searchInput ? searchInput.value.trim() : '';

    // PHASE 2: Load user stats cards at top of Users section.
    // Uses /api/admin/dashboard which returns all user metrics in one call.
    // No separate endpoint needed — reuses dashboard stats.
    loadUsersStats();

    try {
        let url = '/api/admin/users?page=' + _adminUsersPage;
        if (search) url += '&search=' + encodeURIComponent(search);
        const data = await adminApiFetch(url);
        if (_isLoadTokenStale(token) || seq !== _adminUsersSeq) return;

        if (!data || !Array.isArray(data.users) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty(t('adm_no_users'));
            return;
        }

        const users = Array.isArray(data.users) ? data.users : (Array.isArray(data) ? data : []);
        const totalPages = data.total_pages || Math.ceil((data.total || users.length) / 20) || 1;

        if (users.length === 0) {
            container.innerHTML = adminEmpty(t('adm_no_users'));
            return;
        }

        let html = '';
        users.forEach(function (u) {
            // Build a modern, uniform user card with aligned badges + meta grid.
            const isActive = u.is_active !== false;
            const isTelegramPremium = u.is_premium;       // Telegram messenger Premium ($5/mo Telegram subscription)
            const isAppPremium = u.is_app_premium;        // App Membership Premium (authoritative: membershipAuthority.isPremium logic)
            const membershipLevel = u.membership_level || 'FREE';
            const membershipStatus = u.membership_status || 'INACTIVE';
            const channelJoined = u.channel_joined;
            const displayName = (u.first_name || u.name || t('adm_users_default_name')) + (u.last_name ? ' ' + u.last_name : '');
            const tgId = String(u.telegram_id || u.id || '');
            const username = u.username ? '@' + u.username : null;
            const tokens = (u.token_balance !== undefined && u.token_balance !== null) ? u.token_balance : (u.tokens || 0);

            // Badges — all same size, aligned in one row.
            //
            // FIX #2 (BLOCKED → INACTIVE): the previous "BLOCKED" label implied
            // the user was banned/suspended/deleted, but is_active=false actually
            // only means "no activity in the last 24h". Renamed to "INACTIVE" to
            // reflect the true meaning without implying a ban.
            const statusBadge = isActive ? adminBadge(t('adm_status_active'), 'green') : adminBadge(t('adm_status_inactive'), 'gray');
            const channelBadge = channelJoined ? adminBadge(t('adm_joined'), 'green') : adminBadge(t('adm_not_joined'), 'gray');
            // FIX #1 (Premium badge disambiguation): previously the badge showed
            // just "PREMIUM" for users.is_premium (Telegram messenger Premium),
            // which admins misread as App Membership Premium. Now:
            //   - Telegram Premium → "TG PREMIUM" (gray, distinct from App Premium)
            //   - App Membership Premium → "APP PREMIUM" (orange + gold avatar)
            // App Premium is the authoritative entitlement (membershipAuthority.isPremium
            // logic: APPROVED + VIP/PREMIUM/ELITE + not expired).
            const tgPremiumBadge = isTelegramPremium ? adminBadge('TG PREMIUM', 'gray') : '';
            const appPremiumBadge = isAppPremium ? adminBadge('APP PREMIUM', 'orange') : '';
            // FIX #3 (Role badge removed): the previous role badge read u.role,
            // but the API never returned a `role` field — it was dead code that
            // always rendered as an empty string. Removed to avoid confusion.

            // Avatar gold gradient only for APP Premium (the real entitlement),
            // NOT for Telegram messenger Premium.
            const walletAdjustBtn = _adminHasPerm('wallet.manage') && /^\d{1,20}$/.test(tgId)
                ? '<button type="button" class="adm-btn-sm adm-wallet-adjust-btn" data-user-id="' + adminEscapeAttr(tgId) + '" data-user-name="' + adminEscapeAttr(displayName) + '" data-user-balance="' + adminEscapeAttr(String(tokens)) + '">± AB</button>'
                : '';

            html += '<div class="admin-list-item adm-user-card">' +
                // Row 1: avatar + name + badges
                '<div class="adm-card-top">' +
                    '<div class="adm-card-avatar' + (isAppPremium ? ' adm-card-avatar--premium' : '') + '">' + adminEscapeHtml((displayName || t('adm_users_initial')).charAt(0)) + '</div>' +
                    '<div class="adm-card-id">' +
                        '<div class="adm-card-name">' + adminEscapeHtml(displayName) + '</div>' +
                        '<div class="adm-card-sub">' +
                            (username ? adminEscapeHtml(username) + ' · ' : '') +
                            'ID: <span class="adm-card-tgid">' + adminEscapeHtml(tgId) + '</span>' +
                        '</div>' +
                    '</div>' +
                    '<div class="adm-card-badges">' +
                        statusBadge + channelBadge + tgPremiumBadge + appPremiumBadge + walletAdjustBtn +
                    '</div>' +
                '</div>' +
                // Row 2: meta grid — uniform columns
                '<div class="adm-card-meta">' +
                    '<span class="adm-meta-item"><span class="adm-meta-label">' + t('adm_admins_label_membership') + '</span><span class="adm-meta-val adm-meta-val-date">' + adminFormatDate(u.created_at || u.join_date) + '</span></span>' +
                    '<span class="adm-meta-item"><span class="adm-meta-label">' + t('adm_users_label_last_active') + '</span><span class="adm-meta-val adm-meta-val-date">' + (u.last_active ? adminFormatDate(u.last_active) : '—') + '</span></span>' +
                    '<span class="adm-meta-item"><span class="adm-meta-label">' + t('adm_users_label_tokens') + '</span><span class="adm-meta-val">' + adminEscapeHtml(String(tokens)) + '</span></span>' +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
        if (!container.dataset.walletAdjustBound) {
            container.dataset.walletAdjustBound = '1';
            container.addEventListener('click', function (ev) {
                const btn = ev.target && ev.target.closest ? ev.target.closest('.adm-wallet-adjust-btn') : null;
                if (!btn) return;
                openWalletAdjustModal(
                    btn.getAttribute('data-user-id') || '',
                    btn.getAttribute('data-user-name') || '',
                    btn.getAttribute('data-user-balance') || '0'
                );
            });
        }
        adminPagination('admin-users-pagination', _adminUsersPage, totalPages, 'loadAdminUsers');
    } catch (e) {
        if (_isLoadTokenStale(token) || seq !== _adminUsersSeq) return;
        container.innerHTML = adminErrorState(t('adm_users_load_error'), 'loadAdminUsers');
        console.error('loadAdminUsers:', e);
    }
}

// ─── Manual Wallet Adjustment (Credit / Debit) ──────────────
const _ADMIN_WALLET_MAX_AMOUNT = 100000;
const _ADMIN_WALLET_MIN_REASON = 3;
const _ADMIN_WALLET_MAX_REASON = 500;
let _walletAdjDraft = {
    userId: '',
    userName: '',
    currentBalance: '0',
    key: null,
    payloadSig: '',
    inFlight: false,
    needsMirrorRepair: false,
};

function _genWalletAdjIdemKey() {
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return 'ui_' + crypto.randomUUID();
        }
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            const bytes = new Uint8Array(12);
            crypto.getRandomValues(bytes);
            let hex = '';
            for (let i = 0; i < bytes.length; i++) {
                hex += bytes[i].toString(16).padStart(2, '0');
            }
            return 'ui_' + Date.now().toString(36) + '_' + hex;
        }
    } catch (_) {}
    return 'ui_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
}

function _invalidateWalletAdjIdemKeyOnChange() {
    if (_walletAdjDraft.inFlight) return;
    const dirEl = document.getElementById('adm-wa-direction');
    const amtEl = document.getElementById('adm-wa-amount');
    const rsnEl = document.getElementById('adm-wa-reason');
    const nextSig = [
        _walletAdjDraft.userId,
        dirEl ? dirEl.value : '',
        amtEl ? amtEl.value.trim() : '',
        rsnEl ? rsnEl.value.trim() : '',
    ].join('|');
    if (_walletAdjDraft.payloadSig && nextSig !== _walletAdjDraft.payloadSig) {
        _walletAdjDraft.key = null;
        _walletAdjDraft.payloadSig = '';
        _walletAdjDraft.needsMirrorRepair = false;
        const submitBtn = document.getElementById('adm-wa-submit');
        if (submitBtn && !_walletAdjDraft.inFlight) {
            submitBtn.textContent = 'ثبت عملیات';
        }
        const fbEl = document.getElementById('adm-wa-feedback');
        if (fbEl) {
            fbEl.innerHTML = '';
        }
    }
}

function _ensureWalletAdjustModalEl() {
    let overlay = document.getElementById('adm-wallet-adjust-modal');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'adm-wallet-adjust-modal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.65);display:none;align-items:center;justify-content:center;padding:16px;';
    overlay.innerHTML =
        '<div style="background:#141821;border:1px solid rgba(255,255,255,0.12);border-radius:14px;max-width:420px;width:100%;padding:18px;color:#fff;box-shadow:0 20px 60px rgba(0,0,0,0.5);">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">' +
                '<strong style="font-size:15px;">تغییر دستی موجودی کیف پول (AB)</strong>' +
                '<button type="button" id="adm-wa-close" class="adm-btn-sm" aria-label="بستن">×</button>' +
            '</div>' +
            '<div id="adm-wa-target" style="font-size:12px;opacity:0.85;margin-bottom:12px;line-height:1.6;"></div>' +
            '<div style="display:flex;flex-direction:column;gap:10px;">' +
                '<label style="font-size:12px;display:flex;flex-direction:column;gap:4px;">' +
                    '<span>نوع عملیات</span>' +
                    '<select id="adm-wa-direction" class="adm-input">' +
                        '<option value="credit">افزایش اعتبار (Credit)</option>' +
                        '<option value="debit">کسر اعتبار (Debit)</option>' +
                    '</select>' +
                '</label>' +
                '<label style="font-size:12px;display:flex;flex-direction:column;gap:4px;">' +
                    '<span>مقدار (عدد صحیح بین ۱ تا ۱۰۰,۰۰۰ AB)</span>' +
                    '<input id="adm-wa-amount" class="adm-input" type="number" inputmode="numeric" min="1" max="100000" step="1" placeholder="مثال: 250" />' +
                '</label>' +
                '<label style="font-size:12px;display:flex;flex-direction:column;gap:4px;">' +
                    '<span>دلیل عملیات (۳ تا ۵۰۰ کاراکتر)</span>' +
                    '<textarea id="adm-wa-reason" class="adm-input" rows="3" maxlength="500" placeholder="دلیل دقیق تغییر موجودی..."></textarea>' +
                '</label>' +
                '<div id="adm-wa-feedback" style="font-size:12px;line-height:1.6;min-height:18px;"></div>' +
                '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:4px;">' +
                    '<button type="button" id="adm-wa-cancel" class="adm-btn-sm">انصراف</button>' +
                    '<button type="button" id="adm-wa-submit" class="adm-btn adm-btn-primary">ثبت عملیات</button>' +
                '</div>' +
            '</div>' +
        '</div>';
    document.body.appendChild(overlay);

    overlay.addEventListener('click', function (ev) {
        if (ev.target === overlay && !_walletAdjDraft.inFlight) {
            closeWalletAdjustModal();
        }
    });
    const closeBtn = overlay.querySelector('#adm-wa-close');
    const cancelBtn = overlay.querySelector('#adm-wa-cancel');
    const submitBtn = overlay.querySelector('#adm-wa-submit');
    if (closeBtn) closeBtn.addEventListener('click', closeWalletAdjustModal);
    if (cancelBtn) cancelBtn.addEventListener('click', closeWalletAdjustModal);
    if (submitBtn) submitBtn.addEventListener('click', submitWalletAdjust);
    ['#adm-wa-direction', '#adm-wa-amount', '#adm-wa-reason'].forEach(function (sel) {
        const el = overlay.querySelector(sel);
        if (el) {
            el.addEventListener('input', _invalidateWalletAdjIdemKeyOnChange);
            el.addEventListener('change', _invalidateWalletAdjIdemKeyOnChange);
        }
    });
    return overlay;
}

function openWalletAdjustModal(userId, userName, currentBalance) {
    if (!_adminHasPerm('wallet.manage')) {
        showAdminToast('دسترسی مدیریت کیف پول ندارید', 'error');
        return;
    }
    const cleanUid = String(userId || '').trim();
    if (!/^\d{1,20}$/.test(cleanUid)) {
        showAdminToast('شناسه کاربر نامعتبر است', 'error');
        return;
    }
    const overlay = _ensureWalletAdjustModalEl();
    _walletAdjDraft = {
        userId: cleanUid,
        userName: String(userName || ''),
        currentBalance: String(currentBalance ?? '0'),
        key: _genWalletAdjIdemKey(),
        payloadSig: '',
        inFlight: false,
        needsMirrorRepair: false,
    };
    const targetEl = overlay.querySelector('#adm-wa-target');
    const dirEl = overlay.querySelector('#adm-wa-direction');
    const amtEl = overlay.querySelector('#adm-wa-amount');
    const rsnEl = overlay.querySelector('#adm-wa-reason');
    const fbEl = overlay.querySelector('#adm-wa-feedback');
    const submitBtn = overlay.querySelector('#adm-wa-submit');

    if (targetEl) {
        targetEl.innerHTML =
            'کاربر: <strong>' + adminEscapeHtml(_walletAdjDraft.userName || cleanUid) + '</strong>' +
            ' (ID: <code>' + adminEscapeHtml(cleanUid) + '</code>)<br>' +
            'موجودی فعلی: <strong>' + adminEscapeHtml(_walletAdjDraft.currentBalance) + ' AB</strong>';
    }
    if (dirEl) { dirEl.value = 'credit'; dirEl.disabled = false; }
    if (amtEl) { amtEl.value = ''; amtEl.disabled = false; }
    if (rsnEl) { rsnEl.value = ''; rsnEl.disabled = false; }
    if (fbEl) fbEl.innerHTML = '';
    if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'ثبت عملیات';
    }
    overlay.style.display = 'flex';
}

function closeWalletAdjustModal() {
    if (_walletAdjDraft.inFlight) return;
    const overlay = document.getElementById('adm-wallet-adjust-modal');
    if (overlay) overlay.style.display = 'none';
    _walletAdjDraft = {
        userId: '',
        userName: '',
        currentBalance: '0',
        key: null,
        payloadSig: '',
        inFlight: false,
        needsMirrorRepair: false,
    };
}

async function submitWalletAdjust() {
    if (_walletAdjDraft.inFlight) return;
    if (!_adminHasPerm('wallet.manage')) {
        showAdminToast('دسترسی مدیریت کیف پول ندارید', 'error');
        return;
    }
    const overlay = document.getElementById('adm-wallet-adjust-modal');
    if (!overlay) return;
    const dirEl = overlay.querySelector('#adm-wa-direction');
    const amtEl = overlay.querySelector('#adm-wa-amount');
    const rsnEl = overlay.querySelector('#adm-wa-reason');
    const fbEl = overlay.querySelector('#adm-wa-feedback');
    const submitBtn = overlay.querySelector('#adm-wa-submit');

    const direction = dirEl ? String(dirEl.value || '').trim() : '';
    const amountRaw = amtEl ? String(amtEl.value || '').trim() : '';
    const reason = rsnEl ? String(rsnEl.value || '').trim() : '';

    if (direction !== 'credit' && direction !== 'debit') {
        if (fbEl) fbEl.innerHTML = '<span style="color:#f87171;">نوع عملیات نامعتبر است.</span>';
        return;
    }
    if (!/^\d+$/.test(amountRaw)) {
        if (fbEl) fbEl.innerHTML = '<span style="color:#f87171;">مقدار باید عدد صحیح مثبت باشد.</span>';
        return;
    }
    const amount = Number(amountRaw);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > _ADMIN_WALLET_MAX_AMOUNT) {
        if (fbEl) fbEl.innerHTML = '<span style="color:#f87171;">مقدار باید بین ۱ تا ۱۰۰,۰۰۰ AB باشد.</span>';
        return;
    }
    if (reason.length < _ADMIN_WALLET_MIN_REASON || reason.length > _ADMIN_WALLET_MAX_REASON) {
        if (fbEl) fbEl.innerHTML = '<span style="color:#f87171;">دلیل باید بین ۳ تا ۵۰۰ کاراکتر باشد.</span>';
        return;
    }

    const nextSig = [_walletAdjDraft.userId, direction, String(amount), reason].join('|');
    if (!_walletAdjDraft.key || (_walletAdjDraft.payloadSig && _walletAdjDraft.payloadSig !== nextSig)) {
        _walletAdjDraft.key = _genWalletAdjIdemKey();
    }
    _walletAdjDraft.payloadSig = nextSig;
    const draftKey = _walletAdjDraft.key;

    _walletAdjDraft.inFlight = true;
    if (dirEl) dirEl.disabled = true;
    if (amtEl) amtEl.disabled = true;
    if (rsnEl) rsnEl.disabled = true;
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'در حال ثبت...';
    }
    if (fbEl) fbEl.innerHTML = '';

    try {
        const res = await adminApiFetch('/api/admin/wallet/adjust', {
            method: 'POST',
            headers: { 'X-Idempotency-Key': draftKey },
            body: JSON.stringify({
                user_id: _walletAdjDraft.userId,
                direction,
                amount,
                reason,
                idempotency_key: draftKey,
            }),
        });
        const adj = (res && res.adjustment) ? res.adjustment : {};
        const mirrorStatus = res && res.audit_mirror_status ? String(res.audit_mirror_status) : 'synced';
        const refText = adminEscapeHtml(String(adj.ref_id || ('adm_adj_' + draftKey)));
        const beforeText = adminEscapeHtml(String(adj.before_balance ?? '—'));
        const afterText = adminEscapeHtml(String(adj.after_balance ?? res?.balance ?? '—'));
        const idemBadge = res && res.idempotent ? ' (تکرار امن / Idempotent)' : '';

        if (mirrorStatus === 'pending_repair') {
            _walletAdjDraft.needsMirrorRepair = true;
            if (fbEl) {
                fbEl.innerHTML =
                    '<div style="color:#fbbf24;">تراکنش مالی با موفقیت ثبت شد: ' +
                    beforeText + ' → ' + afterText + ' AB' + idemBadge +
                    '<br>شناسه پیگیری: <code>' + refText + '</code>' +
                    '<br>ثبت آینه ممیزی در admin_logs ناموفق ماند. برای ترمیم بدون تغییر دوباره موجودی، دکمه زیر را بزنید.</div>';
            }
            if (submitBtn) submitBtn.textContent = 'ترمیم ثبت ممیزی (Retry امن)';
            showAdminToast('موجودی ثبت شد؛ ثبت ممیزی نیاز به Retry امن دارد', 'info');
        } else {
            _walletAdjDraft.key = null;
            _walletAdjDraft.payloadSig = '';
            _walletAdjDraft.needsMirrorRepair = false;
            const repairNote = mirrorStatus === 'repaired' ? '<br>آینه ممیزی admin_logs ترمیم شد.' : '';
            if (fbEl) {
                fbEl.innerHTML =
                    '<div style="color:#4ade80;">عملیات با موفقیت انجام شد: ' +
                    beforeText + ' → ' + afterText + ' AB' + idemBadge +
                    '<br>شناسه پیگیری: <code>' + refText + '</code>' + repairNote + '</div>';
            }
            if (submitBtn) submitBtn.textContent = 'ثبت مجدد با کلید جدید';
            showAdminToast('موجودی با موفقیت به‌روزرسانی شد', 'success');
        }
        if (typeof loadAdminUsers === 'function') {
            try { await loadAdminUsers(); } catch (_) {}
        }
    } catch (e) {
        const status = e && e.status ? e.status : 0;
        const msg = (e && e.message) ? e.message : 'خطا در ثبت عملیات';
        if (fbEl) {
            fbEl.innerHTML =
                '<span style="color:#f87171;">خطا' + (status ? ' (' + adminEscapeHtml(String(status)) + ')' : '') + ': ' +
                adminEscapeHtml(msg) + '</span>';
        }
        if (submitBtn) submitBtn.textContent = 'تلاش مجدد امن';
    } finally {
        if (_walletAdjDraft.key && _walletAdjDraft.payloadSig === nextSig) {
            if (dirEl) dirEl.value = direction;
            if (amtEl) amtEl.value = String(amount);
            if (rsnEl) rsnEl.value = reason;
        }
        _walletAdjDraft.inFlight = false;
        if (dirEl) dirEl.disabled = false;
        if (amtEl) amtEl.disabled = false;
        if (rsnEl) rsnEl.disabled = false;
        if (submitBtn) submitBtn.disabled = false;
    }
}

/**
 * PHASE 2: Load user stats cards at top of Users section.
 * Fetches dashboard stats (which include all user metrics) and renders
 * 11 stat cards: Total, New Today/Week/Month, Joined Bot/Channel, Opened
 * Mini App, Join %, Active Today/Week/Month.
 */
async function loadUsersStats() {
    const grid = document.getElementById('admin-users-stats-grid');
    if (!grid) return;
    const token = _adminLoadToken;
    const seq = ++_adminUsersStatsSeq;
    try {
        const data = await adminApiFetch('/api/admin/dashboard');
        if (_isLoadTokenStale(token) || seq !== _adminUsersStatsSeq) return; // Section switched or superseded, discard stale response
        if (!data || !data.stats) {
            // Show retry button instead of empty grid
            grid.innerHTML = '<div class="admin-empty" style="grid-column:1/-1;">' + t('adm_users_stats_error') + ' <button onclick="loadUsersStats()" class="admin-btn" style="padding:4px 12px;font-size:11px;margin-right:8px;">' + t('adm_ads_retry_btn') + '</button></div>';
            return;
        }
        const s = data.stats;
        const fmt = function (v) { return (v == null) ? '--' : adminFormatNumber(v); };
        let html = '';
        html += adminStatCardV2(fmt(s.total_users), t('adm_stat_total_users'), 'users', 'blue');
        html += adminStatCardV2(fmt(s.new_today), t('adm_stat_new_today'), 'new', 'green');
        html += adminStatCardV2(fmt(s.new_this_week), t('adm_stat_new_this_week'), 'week', 'purple');
        html += adminStatCardV2(fmt(s.new_this_month), t('adm_stat_new_this_month'), 'month', 'purple');
        html += adminStatCardV2(fmt(s.joined_bot), t('adm_stat_users_joined_bot'), 'bot', 'blue');
        html += adminStatCardV2(fmt(s.joined_channel), t('adm_stat_joined_channel'), 'channel', 'green');
        html += adminStatCardV2(fmt(s.opened_mini_app), t('adm_stat_users_opened_app'), 'app', 'blue');
        html += adminStatCardV2(fmt(s.join_percentage) + '%', t('adm_stat_users_join_pct'), 'percent', 'orange');
        html += adminStatCardV2(fmt(s.active_today), t('adm_stat_active_today'), 'active-today', 'green');
        html += adminStatCardV2(fmt(s.active_this_week), t('adm_stat_active_this_week'), 'active-week', 'green');
        html += adminStatCardV2(fmt(s.active_this_month), t('adm_stat_active_this_month'), 'active-month', 'green');
        grid.innerHTML = html;
    } catch (e) {
        if (_isLoadTokenStale(token) || seq !== _adminUsersStatsSeq) return; // Section switched or superseded, don't render error
        console.warn('loadUsersStats:', e);
        // Show retry button instead of empty grid
        grid.innerHTML = '<div class="admin-empty" style="grid-column:1/-1;color:#ef4444;">' + t('adm_users_stats_load_error') + ' <button onclick="loadUsersStats()" class="admin-btn" style="padding:4px 12px;font-size:11px;margin-right:8px;">' + t('adm_ads_retry_btn') + '</button></div>';
    }
}

function debounceAdminUserSearch() {
    if (_adminUserSearchTimeout) clearTimeout(_adminUserSearchTimeout);
    _adminUserSearchTimeout = setTimeout(function () {
        loadAdminUsers(1);
    }, 400);
}

// ─── Tickets ────────────────────────────────────────────────

let _adminTicketsExpanded = {}; // ticket IDs that are expanded to show detail + reply form
// BUG 2 FIX: Per-ticket reply request sequence guard. Prevents an older
// fetchTicketReplies() response from overwriting a newer one for the same ticket.
let _repliesFetchSeq = {};

async function loadAdminTickets(page) {
    const container = document.getElementById('admin-tickets-list');
    const paginationEl = document.getElementById('admin-tickets-pagination');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);
    if (paginationEl) paginationEl.innerHTML = '';
    _adminTicketsPage = page || 1;

    const token = _adminLoadToken;
    const seq = ++_adminTicketsSeq;
    try {
        let url = '/api/admin/tickets?page=' + _adminTicketsPage;
        if (_adminTicketsFilter && _adminTicketsFilter !== 'all') {
            url += '&status=' + _adminTicketsFilter;
        }
        const data = await adminApiFetch(url);
        if (_isLoadTokenStale(token) || seq !== _adminTicketsSeq) return;

        if (!data || !Array.isArray(data.tickets) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty(t('adm_tk_no_tickets'));
            return;
        }

        const tickets = Array.isArray(data.tickets) ? data.tickets : (Array.isArray(data) ? data : []);
        const totalPages = data.total_pages || Math.ceil((data.total || tickets.length) / 20) || 1;

        if (tickets.length === 0) {
            container.innerHTML = adminEmpty(t('adm_tk_no_tickets'));
            return;
        }

        let html = '';
        tickets.forEach(function (ticket) {
            const statusInfo = {
                open: { label: t('adm_tk_status_open'), cls: 'tk-status-open', icon: '🔵' },
                answered: { label: t('adm_tk_status_answered'), cls: 'tk-status-answered', icon: '🟡' },
                closed: { label: t('adm_tk_status_closed'), cls: 'tk-status-closed', icon: '⚫' },
            };
            const si = statusInfo[ticket.status] || { label: String(ticket.status || ''), cls: 'tk-status-closed', icon: '⚪' };
            const isExpanded = !!_adminTicketsExpanded[ticket.id];
            const replies = (ticket.replies && ticket.replies.length) ? ticket.replies : [];
            const priorityCls = ticket.priority === 'high' ? 'tk-priority-high' : (ticket.priority === 'medium' ? 'tk-priority-medium' : 'tk-priority-low');

            html += '<div class="tk-card ' + (isExpanded ? 'tk-expanded' : '') + '" id="adm-ticket-' + adminEscapeHtml(String(ticket.id)) + '">' +
                '<div class="tk-card-header" onclick="toggleAdminTicketDetail(\'' + adminEscapeHtml(String(ticket.id)).replace(/'/g, '&#39;') + '\')">' +
                    '<div class="tk-card-header-left">' +
                        '<span class="tk-card-icon ' + si.cls + '">' + si.icon + '</span>' +
                        '<div class="tk-card-header-text">' +
                            '<span class="tk-card-subject">' + adminEscapeHtml(ticket.subject || ticket.title || t('adm_tk_subject_default', { id: (ticket.id || '') })) + '</span>' +
                            '<span class="tk-card-user">' + adminEscapeHtml(ticket.user_name || ticket.username || t('adm_users_default_name')) + ' · ID: ' + adminEscapeHtml(String(ticket.telegram_id || ticket.user_id || '')) + '</span>' +
                        '</div>' +
                    '</div>' +
                    '<div class="tk-card-header-right">' +
                        '<span class="tk-badge ' + si.cls + '">' + si.label + '</span>' +
                        '<span class="tk-card-arrow ' + (isExpanded ? 'tk-arrow-open' : '') + '"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg></span>' +
                    '</div>' +
                '</div>' +
                '<div class="tk-card-preview">' + adminEscapeHtml((ticket.message || ticket.last_message || '').substring(0, 120)) + (ticket.message && ticket.message.length > 120 ? '…' : '') + '</div>' +
                '<div class="tk-card-footer">' +
                    '<span class="tk-card-date">' + adminFormatDate(ticket.created_at || ticket.date) + '</span>' +
                    (ticket.updated_at ? '<span class="tk-card-updated">' + t('adm_tk_updated', { date: adminFormatDate(ticket.updated_at) }) + '</span>' : '') +
                    (replies.length ? '<span class="tk-card-replies">' + t('adm_tk_replies', { n: replies.length }) + '</span>' : '') +
                '</div>';

            // Expanded detail: conversation history + reply form + status controls
            if (isExpanded) {
                html += '<div class="tk-detail">';

                // Conversation thread
                // BUG 3 FIX: Split .tk-thread into original-message (stable, never
                // replaced by fetchTicketReplies) + .tk-replies container (updated
                // by fetchTicketReplies). This prevents the original message from
                // being destroyed and preserves scrollTop on the .tk-thread.
                html += '<div class="tk-thread adm-ticket-thread">';
                // Original message — stays in .tk-thread, never replaced by fetchTicketReplies
                html += '<div class="tk-msg tk-msg-user">' +
                    '<div class="tk-msg-header"><span class="tk-msg-author">' + adminEscapeHtml(ticket.user_name || t('adm_users_default_name')) + '</span><span class="tk-msg-time">' + adminFormatDate(ticket.created_at) + '</span></div>' +
                    '<div class="tk-msg-body">' + adminEscapeHtml(ticket.message || ticket.body || '') + '</div>' +
                    '</div>';
                // Replies container — fetchTicketReplies updates ONLY this element
                html += '<div class="tk-replies" id="adm-ticket-replies-' + adminEscapeHtml(String(ticket.id)) + '"></div>';
                html += '</div>';

                // Reply form
                html += '<div class="tk-reply-form">' +
                    '<textarea id="adm-reply-' + adminEscapeHtml(String(ticket.id)) + '" class="tk-reply-input" placeholder="' + t('adm_tk_reply_ph') + '" rows="3"></textarea>' +
                    '<button class="tk-btn tk-btn-primary" onclick="adminReplyTicket(\'' + adminEscapeJsId(ticket.id) + '\')"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg> ' + t('adm_tk_reply_btn') + '</button>' +
                    '</div>';

                // Status controls
                html += '<div class="tk-actions">';
                if (ticket.status !== 'closed') {
                    html += '<button class="tk-btn tk-btn-ghost" onclick="adminSetTicketStatus(\'' + adminEscapeJsId(ticket.id) + '\',\'closed\')"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 6L6 18M6 6l12 12"/></svg> ' + t('adm_tk_close_btn') + '</button>';
                }
                if (ticket.status !== 'open') {
                    html += '<button class="tk-btn tk-btn-ghost" onclick="adminSetTicketStatus(\'' + adminEscapeJsId(ticket.id) + '\',\'open\')"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> ' + t('adm_tk_open_btn') + '</button>';
                }
                if (ticket.status !== 'answered') {
                    html += '<button class="tk-btn tk-btn-ghost" onclick="adminSetTicketStatus(\'' + adminEscapeJsId(ticket.id) + '\',\'answered\')"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> ' + t('adm_tk_answered_btn') + '</button>';
                }
                html += '<button class="tk-btn tk-btn-danger" onclick="adminDeleteTicket(\'' + adminEscapeJsId(ticket.id) + '\')"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg> ' + t('delete') + '</button>';
                html += '</div>';

                html += '</div>';
            }

            html += '</div>';
        });
        container.innerHTML = html;
        adminPagination('admin-tickets-pagination', _adminTicketsPage, totalPages, 'loadAdminTickets');
    } catch (e) {
        if (_isLoadTokenStale(token) || seq !== _adminTicketsSeq) return;
        container.innerHTML = adminErrorState(t('adm_tk_load_error'), 'loadAdminTickets');
        console.error('loadAdminTickets:', e);
    }
}

function toggleAdminTicketDetail(ticketId) {
    _adminTicketsExpanded[ticketId] = !_adminTicketsExpanded[ticketId];
    loadAdminTickets(_adminTicketsPage);
    // PHASE 3 FIX (Bug 6): Fetch replies when expanding a ticket.
    // Previously replies were expected in the list response but never included
    // → conversation thread was always empty.
    if (_adminTicketsExpanded[ticketId]) {
        fetchTicketReplies(ticketId);
    }
}

/**
 * PHASE 3 FIX (Bug 6): Fetch ticket replies and render them into the
 * expanded ticket detail view. Called when a ticket is expanded.
 */
async function fetchTicketReplies(ticketId) {
    // BUG 2 FIX: Per-ticket sequence guard — prevents an older replies
    // response from overwriting a newer one for the same ticket.
    const seq = (_repliesFetchSeq[ticketId] || 0) + 1;
    _repliesFetchSeq[ticketId] = seq;
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/tickets/' + ticketId + '/replies');
        // BUG 2 FIX: If a newer fetchTicketReplies() was issued while we were
        // waiting, discard this response to avoid overwriting newer state.
        if (seq !== _repliesFetchSeq[ticketId]) return;
        if (_isLoadTokenStale(token)) return;
        if (!data || !data.replies) return;
        // BUG 3 FIX: Update ONLY the .tk-replies container, NOT the entire
        // .tk-thread. The original message stays in .tk-thread (rendered by
        // loadAdminTickets) and is never destroyed. This also preserves scrollTop.
        const repliesEl = document.getElementById('adm-ticket-replies-' + ticketId);
        if (!repliesEl) return; // ticket may have been collapsed
        let html = '';
        data.replies.forEach(function (r) {
            const isAdmin = r.is_admin_reply;
            html += '<div class="tk-msg ' + (isAdmin ? 'tk-msg-admin' : 'tk-msg-user') + '">' +
                '<div class="tk-msg-header"><span class="tk-msg-author">' + (isAdmin ? t('adm_tk_admin_label') : t('adm_users_default_name')) + '</span><span class="tk-msg-time">' + adminFormatDate(r.created_at) + '</span></div>' +
                '<div class="tk-msg-body">' + adminEscapeHtml(r.body || '') + '</div>' +
                '</div>';
        });
        repliesEl.innerHTML = html;
    } catch (e) {
        if (seq !== _repliesFetchSeq[ticketId]) return;
        if (_isLoadTokenStale(token)) return;
        console.warn('fetchTicketReplies:', e);
    }
}
window.fetchTicketReplies = fetchTicketReplies;

var ADMIN_TICKET_REPLY_IDEM_STORAGE_KEY = 'ab_ticket_reply_idem_v1';
var ADMIN_TICKET_REPLY_IDEM_NS_SECRET_KEY = 'ab_ticket_reply_ns_s_v1';
var ADMIN_TICKET_REPLY_IDEM_TTL_MS = 24 * 60 * 60 * 1000;
var _adminTicketReplyIdemSeq = 0;
var _adminTicketReplyOpSeq = 0;
var _adminTicketReplyInMemoryNsSecret = null;
var _adminTicketReplyAccountNsCache = new Map();
var _adminTicketReplyRetryMap = new Map();
var _adminTicketReplyInFlightKeys = new Set();
var _adminTicketReplyInFlightOps = new Map();

function _normalizeAdminTicketDraftText(message) {
    return String(message != null ? message : '').trim();
}

function _computeAdminTicketDraftSig(message) {
    var str = _normalizeAdminTicketDraftText(message);
    var h1 = 0x811c9dc5;
    var h2 = 0x41c6ce57;
    var h3 = 0x9e3779b9;
    for (var i = 0; i < str.length; i++) {
        var c = str.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= c ^ (i & 0xff);
        h2 = Math.imul(h2, 0x1000193b);
        h3 = (Math.imul(h3 ^ (c + i), 0x85ebca6b) >>> 0);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35) >>> 0;
    h3 = Math.imul(h3 ^ (h3 >>> 15), 0x27d4eb2f) >>> 0;
    var edge = str.length > 0
        ? ((str.charCodeAt(0) & 0xffff) * 65537 + (str.charCodeAt(str.length - 1) & 0xffff)).toString(36)
        : '0';
    return 'v2_' + h1.toString(36) + '_' + h2.toString(36) + '_' + h3.toString(36) + '_' + edge + '_' + str.length.toString(36);
}

function _generateAdminRandomOpaqueToken(byteLen) {
    var len = byteLen || 16;
    var rand = '';
    try {
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
            var bytes = new Uint8Array(len);
            crypto.getRandomValues(bytes);
            rand = Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
        } else if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            rand = crypto.randomUUID().replace(/-/g, '');
        }
    } catch (_) {}
    if (!rand) {
        rand = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
    }
    return rand;
}

function _getOrCreateAdminTicketReplyNsSecret() {
    var secret = '';
    try {
        if (typeof sessionStorage !== 'undefined' && sessionStorage) {
            secret = sessionStorage.getItem(ADMIN_TICKET_REPLY_IDEM_NS_SECRET_KEY) || '';
        }
    } catch (_) {}
    if (!secret) {
        try {
            if (typeof localStorage !== 'undefined' && localStorage) {
                secret = localStorage.getItem(ADMIN_TICKET_REPLY_IDEM_NS_SECRET_KEY) || '';
            }
        } catch (_) {}
    }
    if (!secret || !/^[A-Za-z0-9_-]{16,128}$/.test(secret)) {
        secret = _adminTicketReplyInMemoryNsSecret || ('ns_' + _generateAdminRandomOpaqueToken(16));
    }
    _adminTicketReplyInMemoryNsSecret = secret;
    try { if (typeof sessionStorage !== 'undefined' && sessionStorage) sessionStorage.setItem(ADMIN_TICKET_REPLY_IDEM_NS_SECRET_KEY, secret); } catch (_) {}
    try { if (typeof localStorage !== 'undefined' && localStorage) localStorage.setItem(ADMIN_TICKET_REPLY_IDEM_NS_SECRET_KEY, secret); } catch (_) {}
    return secret;
}

function _resolveRawAdminTicketAccountId() {
    try {
        if (typeof getUserId === 'function') {
            var uid = String(getUserId() != null ? getUserId() : '').trim();
            if (uid) return uid;
        }
    } catch (_) {}
    try {
        if (typeof getTelegramUser === 'function') {
            var u = getTelegramUser();
            if (u && u.id != null) return String(u.id).trim();
        }
    } catch (_) {}
    try {
        if (typeof _adminData === 'object' && _adminData && _adminData.telegram_id != null) {
            return String(_adminData.telegram_id).trim();
        }
    } catch (_) {}
    return 'admin';
}

function _resolveAdminTicketAccountNamespace() {
    var rawAccount = _resolveRawAdminTicketAccountId();
    var secret = _getOrCreateAdminTicketReplyNsSecret();
    var cacheKey = secret + '|' + rawAccount;
    if (_adminTicketReplyAccountNsCache.has(cacheKey)) {
        return _adminTicketReplyAccountNsCache.get(cacheKey);
    }
    var mixed = _computeAdminTicketDraftSig('acct_ns_v2|' + secret + '|' + rawAccount + '|' + secret.split('').reverse().join(''));
    var opaqueNs = 'ns_' + mixed.replace(/^v2_/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
    _adminTicketReplyAccountNsCache.set(cacheKey, opaqueNs);
    return opaqueNs;
}

function _buildAdminTicketReplyBaseSlotKey(ticketId) {
    var accountNs = _resolveAdminTicketAccountNamespace();
    var cleanTicketId = String(ticketId != null ? ticketId : '').trim();
    return 'admin_reply:' + accountNs + ':' + cleanTicketId;
}

function _buildAdminTicketReplyOpKey(ticketId, sig) {
    var baseSlot = _buildAdminTicketReplyBaseSlotKey(ticketId);
    var cleanSig = String(sig || '').trim();
    return baseSlot + ':' + cleanSig;
}

function _generateAdminTicketClientMessageId() {
    var seq = (++_adminTicketReplyIdemSeq).toString(36);
    var ts = Date.now().toString(36);
    var rand = _generateAdminRandomOpaqueToken(12);
    return ('tkadm_' + ts + '_' + seq + '_' + rand).slice(0, 120);
}

function _readAdminTicketReplyIdemStorage() {
    var now = Date.now();
    var merged = {};
    var storages = [];
    try { if (typeof sessionStorage !== 'undefined' && sessionStorage) storages.push(sessionStorage); } catch (_) {}
    try { if (typeof localStorage !== 'undefined' && localStorage) storages.push(localStorage); } catch (_) {}
    for (var i = 0; i < storages.length; i++) {
        try {
            var raw = storages[i].getItem(ADMIN_TICKET_REPLY_IDEM_STORAGE_KEY);
            if (!raw) continue;
            var parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') continue;
            var keys = Object.keys(parsed);
            for (var j = 0; j < keys.length; j++) {
                var k = keys[j];
                if (typeof k !== 'string' || !/^(reply|user_msg|admin_reply):ns_[A-Za-z0-9]+:/.test(k)) continue;
                var v = parsed[k];
                if (
                    v &&
                    typeof v === 'object' &&
                    typeof v.key === 'string' &&
                    /^[A-Za-z0-9_.:-]{1,128}$/.test(v.key) &&
                    typeof v.sig === 'string' &&
                    Number.isFinite(Number(v.ts)) &&
                    (now - Number(v.ts)) >= 0 &&
                    (now - Number(v.ts)) < ADMIN_TICKET_REPLY_IDEM_TTL_MS
                ) {
                    if (!merged[k] || Number(v.ts || 0) > Number(merged[k].ts || 0)) {
                        merged[k] = { key: v.key, sig: v.sig, ts: Number(v.ts) };
                    }
                }
            }
        } catch (_) {}
    }
    return merged;
}

function _writeAdminTicketReplyIdemStorage(mapObj) {
    var cleanMap = {};
    var now = Date.now();
    if (mapObj && typeof mapObj === 'object') {
        var keys = Object.keys(mapObj);
        for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            if (typeof k !== 'string' || !/^(reply|user_msg|admin_reply):ns_[A-Za-z0-9]+:/.test(k)) continue;
            var v = mapObj[k];
            if (
                v &&
                typeof v === 'object' &&
                typeof v.key === 'string' &&
                typeof v.sig === 'string' &&
                Number.isFinite(Number(v.ts)) &&
                (now - Number(v.ts)) < ADMIN_TICKET_REPLY_IDEM_TTL_MS
            ) {
                cleanMap[k] = { key: v.key, sig: v.sig, ts: Number(v.ts) };
            }
        }
    }
    var serialized = JSON.stringify(cleanMap);
    try { if (typeof sessionStorage !== 'undefined' && sessionStorage) sessionStorage.setItem(ADMIN_TICKET_REPLY_IDEM_STORAGE_KEY, serialized); } catch (_) {}
    try { if (typeof localStorage !== 'undefined' && localStorage) localStorage.setItem(ADMIN_TICKET_REPLY_IDEM_STORAGE_KEY, serialized); } catch (_) {}
}

function _getValidInMemoryAdminTicketReplyCandidate(lookupKey, now) {
    var tsNow = now != null ? now : Date.now();
    var mem = _adminTicketReplyRetryMap.get(lookupKey);
    if (!mem) return null;
    var ts = Number(mem.ts);
    if (!Number.isFinite(ts) || (tsNow - ts) < 0 || (tsNow - ts) >= ADMIN_TICKET_REPLY_IDEM_TTL_MS) {
        _adminTicketReplyRetryMap.delete(lookupKey);
        return null;
    }
    return mem;
}

function _isAdminTicketReplyCandidateMatch(candidate, normalizedText, sig, baseSlotKey) {
    if (!candidate || typeof candidate !== 'object') return false;
    if (typeof candidate.key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(candidate.key)) return false;
    if (candidate.baseSlotKey && candidate.baseSlotKey !== baseSlotKey) return false;
    if (typeof candidate.text === 'string') {
        return candidate.text === normalizedText && candidate.sig === sig;
    }
    return candidate.sig === sig;
}

function _acquireAdminTicketReplyKey(ticketId, message, textarea) {
    var now = Date.now();
    var normalizedText = _normalizeAdminTicketDraftText(message);
    var sig = _computeAdminTicketDraftSig(normalizedText);
    var baseSlotKey = _buildAdminTicketReplyBaseSlotKey(ticketId);
    var opKey = _buildAdminTicketReplyOpKey(ticketId, sig);
    var persisted = _readAdminTicketReplyIdemStorage();

    var inFlightOp = _adminTicketReplyInFlightOps.get(opKey);
    if (
        inFlightOp &&
        inFlightOp.text === normalizedText &&
        inFlightOp.sig === sig &&
        typeof inFlightOp.key === 'string' &&
        /^[A-Za-z0-9_.:-]{1,128}$/.test(inFlightOp.key)
    ) {
        return inFlightOp.key;
    }

    var candidate = _getValidInMemoryAdminTicketReplyCandidate(opKey, now) || _getValidInMemoryAdminTicketReplyCandidate(baseSlotKey, now);
    if (candidate && !_isAdminTicketReplyCandidateMatch(candidate, normalizedText, sig, baseSlotKey)) {
        candidate = null;
    }
    if (!candidate) {
        var storageCand = persisted[opKey] || persisted[baseSlotKey] || null;
        if (storageCand && _isAdminTicketReplyCandidateMatch(storageCand, normalizedText, sig, baseSlotKey)) {
            candidate = storageCand;
        }
    }
    if (
        !candidate &&
        textarea &&
        typeof textarea._pendingClientMessageId === 'string' &&
        textarea._pendingClientMessageBaseSlot === baseSlotKey &&
        textarea._pendingClientMessageText === normalizedText &&
        textarea._pendingClientMessageSig === sig &&
        Number.isFinite(Number(textarea._pendingClientMessageTs)) &&
        (now - Number(textarea._pendingClientMessageTs)) >= 0 &&
        (now - Number(textarea._pendingClientMessageTs)) < ADMIN_TICKET_REPLY_IDEM_TTL_MS
    ) {
        candidate = {
            key: textarea._pendingClientMessageId,
            sig: textarea._pendingClientMessageSig,
            text: textarea._pendingClientMessageText,
            baseSlotKey: baseSlotKey,
            opKey: opKey,
            ts: Number(textarea._pendingClientMessageTs)
        };
    }

    var key = null;
    var ts = now;
    if (
        candidate &&
        _isAdminTicketReplyCandidateMatch(candidate, normalizedText, sig, baseSlotKey) &&
        !_adminTicketReplyInFlightKeys.has(candidate.key)
    ) {
        key = candidate.key;
        ts = Number.isFinite(Number(candidate.ts)) ? Number(candidate.ts) : now;
    } else {
        key = _generateAdminTicketClientMessageId();
        ts = now;
    }

    var opToken = ++_adminTicketReplyOpSeq;
    var memEntry = { key: key, sig: sig, text: normalizedText, baseSlotKey: baseSlotKey, opKey: opKey, ts: ts, opToken: opToken, state: 'in_flight' };
    var storageEntry = { key: key, sig: sig, ts: ts };
    _adminTicketReplyInFlightKeys.add(key);
    _adminTicketReplyRetryMap.set(opKey, memEntry);
    _adminTicketReplyRetryMap.set(baseSlotKey, memEntry);
    persisted[opKey] = storageEntry;
    persisted[baseSlotKey] = storageEntry;
    _writeAdminTicketReplyIdemStorage(persisted);
    if (textarea) {
        textarea._pendingClientMessageId = key;
        textarea._pendingClientMessageSig = sig;
        textarea._pendingClientMessageText = normalizedText;
        textarea._pendingClientMessageBaseSlot = baseSlotKey;
        textarea._pendingClientMessageSlot = opKey;
        textarea._pendingClientMessageTs = ts;
        textarea._pendingClientMessageOpToken = opToken;
        if (textarea.dataset) {
            textarea.dataset.clientMessageId = key;
        }
    }
    return key;
}

function _isAdminTicketReplyConflictError(err) {
    if (!err || typeof err !== 'object') return false;
    var status = Number(err.status || (err.body && err.body.status) || 0);
    var code = String(err.code || (err.body && err.body.code) || '').trim();
    var msg = String(err.message || (err.body && err.body.message) || '').trim();
    if (code === 'IDEMPOTENCY_KEY_CONFLICT') return true;
    if (status === 409 && /IDEMPOTENCY_KEY_CONFLICT|different message payload/i.test(msg + ' ' + code)) {
        return true;
    }
    if (/IDEMPOTENCY_KEY_CONFLICT/i.test(msg)) return true;
    return false;
}

function _isConfirmedAdminTicketReplySuccess(resp) {
    if (!resp || typeof resp !== 'object' || Array.isArray(resp)) return false;
    if (resp.status === 'error' || resp.ok === false) return false;
    if (resp.status !== 'success' && resp.ok !== true) return false;

    if (resp.reply && typeof resp.reply === 'object' && !Array.isArray(resp.reply)) {
        if (resp.reply.id != null || resp.reply.ticket_id != null || typeof resp.reply.message === 'string') {
            return true;
        }
    }
    if (resp.message && typeof resp.message === 'object' && !Array.isArray(resp.message)) {
        if (resp.message.id != null || resp.message.ticket_id != null || typeof resp.message.message === 'string') {
            return true;
        }
    }
    if (resp.ticket && typeof resp.ticket === 'object' && !Array.isArray(resp.ticket)) {
        if (resp.ticket.id != null || Array.isArray(resp.ticket.replies) || Array.isArray(resp.ticket.messages)) {
            return true;
        }
    }
    if (typeof resp.ticket_id === 'string' && resp.ticket_id.trim() !== '' && (Array.isArray(resp.replies) || Array.isArray(resp.messages))) {
        return true;
    }
    if (resp.status === 'success' && typeof resp.message === 'string' && resp.message.trim().length > 0) {
        return true;
    }
    return false;
}

function _releaseAdminTicketReplyKey(ticketId, key, message, textarea, opToken, err) {
    if (key) _adminTicketReplyInFlightKeys.delete(key);
    if (!key) return;
    if (_isAdminTicketReplyConflictError(err)) {
        _clearAdminTicketReplyKey(ticketId, key, textarea, opToken, message);
        return;
    }
    var normalizedText = _normalizeAdminTicketDraftText(message);
    var sig = _computeAdminTicketDraftSig(normalizedText);
    var baseSlotKey = _buildAdminTicketReplyBaseSlotKey(ticketId);
    var opKey = _buildAdminTicketReplyOpKey(ticketId, sig);

    var currentOpMem = _adminTicketReplyRetryMap.get(opKey);
    var currentBaseMem = _adminTicketReplyRetryMap.get(baseSlotKey);
    var refMem = (currentOpMem && currentOpMem.key === key)
        ? currentOpMem
        : (currentBaseMem && currentBaseMem.key === key ? currentBaseMem : null);
    if (!refMem) {
        return;
    }
    if (opToken != null && refMem.opToken != null && refMem.opToken !== opToken) {
        return;
    }

    var ts = Number.isFinite(Number(refMem.ts)) ? Number(refMem.ts) : Date.now();
    var memEntry = { key: key, sig: sig, text: normalizedText, baseSlotKey: baseSlotKey, opKey: opKey, ts: ts, opToken: refMem.opToken, state: 'retryable' };
    _adminTicketReplyRetryMap.set(opKey, memEntry);
    if (!currentBaseMem || currentBaseMem.key === key || (opToken != null && currentBaseMem.opToken === opToken)) {
        _adminTicketReplyRetryMap.set(baseSlotKey, memEntry);
    }

    var persisted = _readAdminTicketReplyIdemStorage();
    var storageChanged = false;
    if (!persisted[opKey] || persisted[opKey].key === key) {
        persisted[opKey] = { key: key, sig: sig, ts: ts };
        storageChanged = true;
    }
    if (!persisted[baseSlotKey] || persisted[baseSlotKey].key === key) {
        persisted[baseSlotKey] = { key: key, sig: sig, ts: ts };
        storageChanged = true;
    }
    if (storageChanged) {
        _writeAdminTicketReplyIdemStorage(persisted);
    }

    if (
        textarea &&
        (!textarea._pendingClientMessageId || textarea._pendingClientMessageId === key) &&
        (opToken == null || !textarea._pendingClientMessageOpToken || textarea._pendingClientMessageOpToken === opToken)
    ) {
        textarea._pendingClientMessageId = key;
        textarea._pendingClientMessageSig = sig;
        textarea._pendingClientMessageText = normalizedText;
        textarea._pendingClientMessageBaseSlot = baseSlotKey;
        textarea._pendingClientMessageSlot = opKey;
        textarea._pendingClientMessageTs = ts;
        if (textarea.dataset) {
            textarea.dataset.clientMessageId = key;
        }
    }
}

function _clearAdminTicketReplyKey(ticketId, key, textarea, opToken, message) {
    if (key) _adminTicketReplyInFlightKeys.delete(key);
    var baseSlotKey = _buildAdminTicketReplyBaseSlotKey(ticketId);
    var sig = message !== undefined ? _computeAdminTicketDraftSig(message) : null;
    var opKey = sig ? _buildAdminTicketReplyOpKey(ticketId, sig) : null;

    if (opKey) {
        var opMem = _adminTicketReplyRetryMap.get(opKey);
        if (opMem && (!key || opMem.key === key) && (opToken == null || !opMem.opToken || opMem.opToken === opToken)) {
            _adminTicketReplyRetryMap.delete(opKey);
        }
    }
    var memEntries = Array.from(_adminTicketReplyRetryMap.entries());
    for (var i = 0; i < memEntries.length; i++) {
        var mk = memEntries[i][0];
        var mv = memEntries[i][1];
        if (
            (mk === baseSlotKey || mk.indexOf(baseSlotKey + ':') === 0) &&
            mv &&
            (!key || mv.key === key) &&
            (opToken == null || !mv.opToken || mv.opToken === opToken)
        ) {
            _adminTicketReplyRetryMap.delete(mk);
        }
    }

    var persisted = _readAdminTicketReplyIdemStorage();
    var storageChanged = false;
    var pKeys = Object.keys(persisted);
    for (var j = 0; j < pKeys.length; j++) {
        var pk = pKeys[j];
        if ((pk === baseSlotKey || pk.indexOf(baseSlotKey + ':') === 0) && (!key || persisted[pk].key === key)) {
            delete persisted[pk];
            storageChanged = true;
        }
    }
    if (storageChanged) {
        _writeAdminTicketReplyIdemStorage(persisted);
    }

    if (
        textarea &&
        (!key || textarea._pendingClientMessageId === key) &&
        (opToken == null || !textarea._pendingClientMessageOpToken || textarea._pendingClientMessageOpToken === opToken)
    ) {
        delete textarea._pendingClientMessageId;
        delete textarea._pendingClientMessageSig;
        delete textarea._pendingClientMessageText;
        delete textarea._pendingClientMessageBaseSlot;
        delete textarea._pendingClientMessageSlot;
        delete textarea._pendingClientMessageTs;
        delete textarea._pendingClientMessageOpToken;
        if (textarea.dataset) {
            delete textarea.dataset.clientMessageId;
        }
    }
}

var _resolveAdminTicketReplyAccountNs = _resolveAdminTicketAccountNamespace;

async function adminReplyTicket(ticketId) {
    var ta = document.getElementById('adm-reply-' + ticketId);
    if (!ta) return;
    var message = _normalizeAdminTicketDraftText(ta.value);
    if (!message) { showAdminToast(t('adm_tk_reply_empty'), 'error'); return; }
    if (message.length > 1500) { showAdminToast(t('adm_tk_reply_too_long'), 'error'); return; }
    var sig = _computeAdminTicketDraftSig(message);
    var opKey = _buildAdminTicketReplyOpKey(ticketId, sig);
    var inFl = _adminTicketReplyInFlightOps.get(opKey);
    if (inFl && inFl.text === message && inFl.sig === sig) return inFl.promise;
    var key = _acquireAdminTicketReplyKey(ticketId, message, ta);
    var mem = _adminTicketReplyRetryMap.get(opKey);
    var tok = mem ? mem.opToken : null;
    var p = (async () => {
        try {
            var resp = await adminApiFetch('/api/admin/tickets/' + ticketId + '/reply', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Idempotency-Key': key },
                body: JSON.stringify({ message: message, client_message_id: key })
            });
            if (!_isConfirmedAdminTicketReplySuccess(resp)) throw new Error((resp && resp.message) || 'Invalid reply response');
            _clearAdminTicketReplyKey(ticketId, key, ta, tok, message);
            if (ta && _normalizeAdminTicketDraftText(ta.value) === message) ta.value = '';
            showAdminToast(t('adm_tk_reply_sent'), 'success');
            _adminTicketsExpanded[ticketId] = true;
            var el = document.getElementById('adm-ticket-replies-' + ticketId);
            if (el) el.insertAdjacentHTML('beforeend', '<div class="tk-msg tk-msg-admin"><div class="tk-msg-header"><span class="tk-msg-author">' + t('adm_tk_admin_label') + '</span><span class="tk-msg-time">' + adminFormatDate(new Date().toISOString()) + '</span></div><div class="tk-msg-body">' + adminEscapeHtml(message) + '</div></div>');
            await fetchTicketReplies(ticketId);
            return resp;
        } catch (e) {
            _releaseAdminTicketReplyKey(ticketId, key, message, ta, tok, e);
            showAdminToast(t('adm_tk_reply_failed'), 'error');
            console.error('adminReplyTicket:', e);
        } finally {
            var cur = _adminTicketReplyInFlightOps.get(opKey);
            if (cur && cur.opToken === tok) _adminTicketReplyInFlightOps.delete(opKey);
        }
    })();
    _adminTicketReplyInFlightOps.set(opKey, { opToken: tok, key: key, text: message, sig: sig, promise: p });
    return p;
}

async function adminSetTicketStatus(ticketId, status) {
    try {
        await adminApiFetch('/api/admin/tickets/' + ticketId + '/status', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: status })
        });
        showAdminToast(t('adm_tk_status_updated') + ': ' + status, 'success');
        _adminTicketsExpanded[ticketId] = true;
        loadAdminTickets(_adminTicketsPage);
    } catch (e) {
        showAdminToast(t('adm_tk_status_update_failed'), 'error');
        console.error('adminSetTicketStatus:', e);
    }
}

async function adminDeleteTicket(ticketId) {
    // AD-013 fix (UX copy audit): destructive confirm was hardcoded English.
    if (!confirm(t('adm_tk_delete_confirm'))) return;
    try {
        // PHASE 3 FIX (Bug 5): Use admin endpoint, not user endpoint.
        // Previous: /api/tickets/:id (user endpoint, no admin DELETE) → 403
        // Now: /api/admin/tickets/:id (admin DELETE)
        await adminApiFetch('/api/admin/tickets/' + ticketId, { method: 'DELETE' });
        showAdminToast(t('adm_tk_deleted'), 'success');
        delete _adminTicketsExpanded[ticketId];
        loadAdminTickets(_adminTicketsPage);
    } catch (e) {
        showAdminToast(t('adm_tk_delete_failed'), 'error');
        console.error('adminDeleteTicket:', e);
    }
}

function filterAdminTickets(status, btn) {
    _adminTicketsFilter = status;
    // Update active filter button
    // FIX: the HTML uses class "adm-filter-btn" (not "admin-filter-btn").
    // Previously querySelectorAll('.admin-filter-btn') found 0 elements →
    // active was never removed from siblings → ALL tabs appeared selected.
    const parent = btn ? btn.parentElement : null;
    if (parent) {
        parent.querySelectorAll('.adm-filter-btn').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
    }
    loadAdminTickets(1);
}

// ─── Broadcast ──────────────────────────────────────────────

function toggleBroadcastTargetId() {
    const select = document.getElementById('admin-broadcast-target');
    const input = document.getElementById('admin-broadcast-target-id');
    if (!select || !input) return;
    input.style.display = select.value === 'specific' ? 'block' : 'none';
}

async function sendBroadcast() {
    const targetSelect = document.getElementById('admin-broadcast-target');
    const targetIdInput = document.getElementById('admin-broadcast-target-id');
    const contentInput = document.getElementById('admin-broadcast-content');

    if (!contentInput || !contentInput.value.trim()) {
        showAdminToast('پیام را وارد کنید', 'error');
        return;
    }

    // PHASE 3 FIX (Bug 1 — CRITICAL): Backend expects 'target_type' + 'target_value',
    // not 'target' + 'telegram_id'. Previous version sent wrong field names →
    // target_type was always undefined → defaulted to 'all' → ALL broadcasts
    // went to ALL users regardless of the dropdown selection.
    const targetType = targetSelect ? targetSelect.value : 'all';
    const payload = {
        target_type: targetType,
        target_value: null,
        message_type: 'text',
        content: contentInput.value.trim()
    };

    if (targetType === 'specific') {
        if (!targetIdInput || !targetIdInput.value.trim()) {
            showAdminToast('Please enter a Telegram ID', 'error');
            return;
        }
        payload.target_value = targetIdInput.value.trim();
    }

    try {
        await adminApiFetch('/api/admin/broadcasts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        showAdminToast(t('adm_broadcast_sent'), 'success');
        if (contentInput) contentInput.value = '';
        if (targetIdInput) targetIdInput.value = '';
        loadAdminBroadcasts();
    } catch (e) {
        showAdminToast(t('adm_broadcast_send_failed'), 'error');
        console.error('sendBroadcast:', e);
    }
}

async function loadAdminBroadcasts() {
    const container = document.getElementById('admin-broadcasts-list');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);

    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/broadcasts');
        if (_isLoadTokenStale(token)) return;
        if (!data || !Array.isArray(data.broadcasts) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty(t('adm_no_broadcasts'));
            return;
        }

        const broadcasts = Array.isArray(data.broadcasts) ? data.broadcasts : (Array.isArray(data) ? data : []);

        if (broadcasts.length === 0) {
            container.innerHTML = adminEmpty(t('adm_no_broadcasts'));
            return;
        }

        let html = '';
        broadcasts.forEach(function (b) {
            // PHASE 3 FIX (Bug 1): Read correct backend field names.
            // Backend returns: sender_id, sent_count, target_type, content, created_at
            // (was reading sent_by, recipients, target, message → all blank)
            const targetLabel = b.target_type === 'specific' ? ('→ ' + adminEscapeHtml(b.target_value || '')) :
                                b.target_type === 'channel_joined' ? t('adm_bc_target_channel') :
                                b.target_type === 'all' ? t('adm_filter_all') : adminEscapeHtml(b.target_type || 'all');
            html += '<div class="admin-list-item">' +
                '<div class="admin-list-item-header">' +
                '<span class="admin-list-item-title">' + adminEscapeHtml(b.content || b.message || '').substring(0, 60) +
                (String(b.content || b.message || '').length > 60 ? '...' : '') + '</span>' +
                adminBadge(targetLabel, 'blue') +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                t('adm_bc_sent_by', { name: adminEscapeHtml(b.sender_id || b.sent_by || b.admin_name || 'Admin') }) +
                (b.sent_count != null ? t('adm_bc_recipients', { n: adminFormatNumber(b.sent_count) }) : '') +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                adminFormatDate(b.created_at || b.sent_at || b.date) +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
    } catch (e) {
        container.innerHTML = adminErrorState(t('adm_broadcasts_load_error'), 'loadAdminBroadcasts');
        console.error('loadAdminBroadcasts:', e);
    }
}

// ─── Rewards ────────────────────────────────────────────────

async function loadAdminRewards() {
    const container = document.getElementById('admin-rewards-list');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);

    const token = _adminLoadToken;
    try {
        let url = '/api/admin/rewards';
        if (_adminRewardsFilter && _adminRewardsFilter !== 'all') {
            url += '?status=' + _adminRewardsFilter;
        }
        const data = await adminApiFetch(url);
        if (_isLoadTokenStale(token)) return;

        if (!data || !Array.isArray(data.rewards) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty('No rewards found');
            return;
        }

        const rewards = Array.isArray(data.rewards) ? data.rewards : (Array.isArray(data) ? data : []);

        if (rewards.length === 0) {
            container.innerHTML = adminEmpty('No rewards found');
            return;
        }

        let html = '';
        rewards.forEach(function (r) {
            const statusBadge = r.status === 'pending' ? adminBadge(t('adm_refund_pending'), 'orange') :
                r.status === 'approved' ? adminBadge(t('adm_refund_approved'), 'blue') :
                    r.status === 'delivered' ? adminBadge(t('adm_refund_delivered'), 'green') :
                        r.status === 'rejected' ? adminBadge(t('adm_refund_rejected'), 'red') :
                            adminBadge(String(r.status || ''), 'gray');

            html += '<div class="admin-list-item">' +
                '<div class="admin-list-item-header">' +
                '<span class="admin-list-item-title">' + adminEscapeHtml(r.type || r.reward_type || 'Reward') + '</span>' +
                statusBadge +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                'User: ' + adminEscapeHtml(r.user_name || r.username || 'User') +
                ' (ID: ' + adminEscapeHtml(String(r.telegram_id || r.user_id || '')) + ')' +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                'Amount: ' + adminEscapeHtml(String(r.amount || r.tokens || '')) + ' AB' +
                (r.tx_hash ? ' &bull; TX: ' + adminEscapeHtml(String(r.tx_hash).substring(0, 16)) + '...' : '') +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                adminFormatDate(r.created_at || r.date) +
                '</div>' +
                (r.status === 'pending' ?
                    '<div class="admin-list-item-actions" style="margin-top:8px;display:flex;gap:6px;">' +
                        '<button class="admin-btn admin-btn-sm admin-btn-green" onclick="adminApproveReward(\'' + adminEscapeJsId(r.id) + '\')">' + t('mem_approve') + '</button>' +
                        '<button class="admin-btn admin-btn-sm admin-btn-red" onclick="adminRejectReward(\'' + adminEscapeJsId(r.id) + '\')">' + t('mem_reject') + '</button>' +
                    '</div>'
                : '') +
                '</div>';
        });
        container.innerHTML = html;
    } catch (e) {
        container.innerHTML = adminErrorState(t('adm_rw_load_error'), 'loadAdminRewards');
        console.error('loadAdminRewards:', e);
    }
}

function filterAdminRewards(status, btn) {
    _adminRewardsFilter = status;
    const parent = btn ? btn.parentElement : null;
    if (parent) {
        // FIX: same class name mismatch as filterAdminTickets — HTML uses "adm-filter-btn".
        parent.querySelectorAll('.adm-filter-btn').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
    }
    loadAdminRewards();
}

// A-4 Rewards UI: Approve/Reject actions for pending rewards
var _adminRewardActionInProgress = false;

async function adminApproveReward(rewardId) {
    if (_adminRewardActionInProgress) return;
    _adminRewardActionInProgress = true;
    try {
        const data = await adminApiFetch('/api/admin/rewards/' + encodeURIComponent(rewardId) + '/status', {
            method: 'PUT',
            body: JSON.stringify({ status: 'approved' }),
        });
        if (data && data.status === 'success') {
            adminToast(t('adm_rw_approved'), 'success');
            loadAdminRewards();
        } else {
            adminToast(data?.message || t('adm_rw_approve_error'), 'error');
        }
    } catch (e) {
        adminToast(t('adm_rw_server_error'), 'error');
        console.error('adminApproveReward:', e);
    } finally {
        _adminRewardActionInProgress = false;
    }
}

async function adminRejectReward(rewardId) {
    if (_adminRewardActionInProgress) return;
    _adminRewardActionInProgress = true;
    try {
        const data = await adminApiFetch('/api/admin/rewards/' + encodeURIComponent(rewardId) + '/status', {
            method: 'PUT',
            body: JSON.stringify({ status: 'rejected' }),
        });
        if (data && data.status === 'success') {
            adminToast(t('adm_rw_rejected'), 'success');
            loadAdminRewards();
        } else {
            adminToast(data?.message || t('adm_rw_reject_error'), 'error');
        }
    } catch (e) {
        adminToast(t('adm_rw_server_error'), 'error');
        console.error('adminRejectReward:', e);
    } finally {
        _adminRewardActionInProgress = false;
    }
}
window.adminApproveReward = adminApproveReward;
window.adminRejectReward = adminRejectReward;

// ─── Transactions ───────────────────────────────────────────

async function loadAdminTransactions(page) {
    const container = document.getElementById('admin-transactions-list');
    const paginationEl = document.getElementById('admin-transactions-pagination');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);
    if (paginationEl) paginationEl.innerHTML = '';
    _adminTransactionsPage = page || 1;

    const userIdInput = document.getElementById('admin-tx-user-id');
    const typeSelect = document.getElementById('admin-tx-type');
    const userId = userIdInput ? userIdInput.value.trim() : '';
    const txType = typeSelect ? typeSelect.value : '';

    const token = _adminLoadToken;
    try {
        let url = '/api/admin/transactions?page=' + _adminTransactionsPage;
        if (userId) url += '&user_id=' + encodeURIComponent(userId);
        if (txType) url += '&type=' + encodeURIComponent(txType);
        const data = await adminApiFetch(url);
        if (_isLoadTokenStale(token)) return;

        if (!data || !Array.isArray(data.transactions) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty('No transactions found');
            return;
        }

        const txs = Array.isArray(data.transactions) ? data.transactions : (Array.isArray(data) ? data : []);
        const totalPages = data.total_pages || Math.ceil((data.total || txs.length) / 20) || 1;

        if (txs.length === 0) {
            container.innerHTML = adminEmpty('No transactions found');
            return;
        }

        let html = '';
        txs.forEach(function (tx) {
            // PHASE 3 FIX: Backend returns 'tx_type' (not 'type') and 'ref_id' (not 'tx_hash').
            // Map both for compatibility.
            const txType = tx.tx_type || tx.type || '';
            const typeLabel = {
                daily_claim: 'Daily Claim',
                referral: 'Referral',
                referral_reward: 'Referral Reward',
                admin_grant: 'Admin Grant',
                wheel: 'Wheel',
                wheel_reward: 'Wheel Reward',
                deposit: 'Deposit',
                withdrawal: 'Withdrawal',
                mission: 'Mission',
                mission_reward: 'Mission Reward',
            };
            const displayType = typeLabel[txType] || txType || 'Transaction';
            const refId = tx.ref_id || tx.tx_hash || '';
            html += '<div class="admin-list-item">' +
                '<div class="admin-list-item-header">' +
                '<span class="admin-list-item-title">' + adminEscapeHtml(displayType) + '</span>' +
                adminBadge(String(tx.amount || tx.tokens || 0) + ' AB', 'green') +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                t('adm_tx_user_label', { name: adminEscapeHtml(tx.user_name || tx.username || 'User') }) +
                ' (ID: ' + adminEscapeHtml(String(tx.telegram_id || tx.user_id || '')) + ')' +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                adminFormatDate(tx.created_at || tx.date) +
                (refId ? ' &bull; Ref: ' + adminEscapeHtml(String(refId).substring(0, 16)) : '') +
                (tx.description ? ' &bull; ' + adminEscapeHtml(tx.description) : '') +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
        adminPagination('admin-transactions-pagination', _adminTransactionsPage, totalPages, 'loadAdminTransactions');
    } catch (e) {
        container.innerHTML = adminErrorState(t('adm_tx_load_error'), 'loadAdminTransactions');
        console.error('loadAdminTransactions:', e);
    }
}

// ─── Referrals ──────────────────────────────────────────────

async function loadAdminReferrals() {
    const container = document.getElementById('admin-referrals-list');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);

    const searchInput = document.getElementById('admin-referral-search');
    const search = searchInput ? searchInput.value.trim() : '';

    const token = _adminLoadToken;
    try {
        let url = '/api/admin/referrals';
        if (search) url += '?search=' + encodeURIComponent(search);
        const data = await adminApiFetch(url);
        if (_isLoadTokenStale(token)) return;

        if (!data || !Array.isArray(data.referrals) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty('No referral data found');
            return;
        }

        const referrals = Array.isArray(data.referrals) ? data.referrals : (Array.isArray(data) ? data : []);

        if (referrals.length === 0) {
            container.innerHTML = adminEmpty('No referral data found');
            return;
        }

        let html = '';
        referrals.forEach(function (r) {
            html += '<div class="admin-list-item">' +
                '<div class="admin-list-item-header">' +
                '<span class="admin-list-item-title">' + adminEscapeHtml(r.user_name || r.name || 'User') + '</span>' +
                adminBadge(String(r.total_referrals || r.referral_count || 0) + ' refs', 'blue') +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                'ID: ' + adminEscapeHtml(String(r.telegram_id || r.user_id || '')) +
                (r.username ? ' &bull; @' + adminEscapeHtml(r.username) : '') +
                (r.referral_code ? ' &bull; Code: ' + adminEscapeHtml(r.referral_code) : '') +
                '</div>' +
                '<div class="admin-list-item-meta">' +
                'Total: ' + adminFormatNumber(r.total_referrals || r.referral_count || 0) +
                (r.active_referrals != null ? ' &bull; Active: ' + adminFormatNumber(r.active_referrals) : '') +
                (r.earned_tokens != null ? ' &bull; Earned: ' + adminFormatNumber(r.earned_tokens) + ' AB' : '') +
                (r.reward_pending != null ? ' &bull; Pending: ' + adminFormatNumber(r.reward_pending) + ' AB' : '') +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
    } catch (e) {
        container.innerHTML = adminErrorState(t('adm_rf_load_error'), 'loadAdminReferrals');
        console.error('loadAdminReferrals:', e);
    }
}

function debounceAdminReferralSearch() {
    if (_adminReferralSearchTimeout) clearTimeout(_adminReferralSearchTimeout);
    _adminReferralSearchTimeout = setTimeout(function () {
        loadAdminReferrals();
    }, 400);
}

// ─── System Health ──────────────────────────────────────────

async function loadAdminSystemHealth() {
    const grid = document.getElementById('admin-health-grid');
    if (!grid) return;
    grid.innerHTML = '<div class="admin-empty">' + t('adm_health_checking') + '</div>';

    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/system-health');
        if (_isLoadTokenStale(token)) return;
        if (!data) throw new Error('No data');

        let html = '';

        // Summary card at top
        if (data.summary) {
            const sum = data.summary;
            const overallStatus = sum.down > 0 ? '🔴' : (sum.warning > 0 ? '🟡' : '🟢');
            const overallText = sum.down > 0 ? t('adm_health_overall_problem') : (sum.warning > 0 ? t('adm_health_overall_warning') : t('adm_health_overall_healthy'));
            html += '<div class="adm-health-summary" style="grid-column:1/-1;padding:16px;border-radius:12px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);margin-bottom:8px;">' +
                '<div style="font-size:24px;">' + overallStatus + '</div>' +
                '<div style="font-size:18px;font-weight:700;margin-top:4px;">' + overallText + '</div>' +
                '<div style="font-size:13px;color:#a0aec0;margin-top:4px;">' +
                t('adm_health_summary', { healthy: sum.healthy, warning: sum.warning, down: sum.down }) +
                '</div>' +
                '<div style="font-size:11px;color:#718096;margin-top:8px;">' + t('adm_health_last_check', { date: adminFormatDate(data.timestamp) }) + '</div>' +
                '</div>';
        }

        // Service cards
        if (data.services) {
            const labels = {
                database: t('adm_health_db_postgres'),
                telegram: 'Telegram Bot API',
                coinmarketcap: 'CoinMarketCap',
                alternative_me: 'Alternative.me (Fear & Greed)',
                cloudflare_kv: 'Cloudflare KV',
                workers_ai: 'Cloudflare Workers AI',
                cron: 'Cron Scheduler',
                notification_queue: t('adm_health_notif_queue'),
            };
            const statusIcon = { healthy: '🟢', warning: '🟡', down: '🔴' };
            const statusText = { healthy: t('adm_health_status_healthy'), warning: t('adm_health_status_warning'), down: t('adm_health_status_down') };
            const statusColor = { healthy: '#22c55e', warning: '#f59e0b', down: '#ef4444' };

            Object.keys(data.services).forEach(function (key) {
                const svc = data.services[key];
                const icon = statusIcon[svc.status] || '⚪';
                const color = statusColor[svc.status] || '#a0aec0';
                const label = labels[key] || key;
                const latency = svc.latency_ms != null ? svc.latency_ms + 'ms' : '';
                const detail = svc.detail || svc.error || '';

                html += '<div class="adm-health-card" style="padding:12px;border-radius:10px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.06);">' +
                    '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">' +
                        '<span style="font-size:18px;">' + icon + '</span>' +
                        '<span style="font-weight:600;font-size:14px;">' + adminEscapeHtml(label) + '</span>' +
                    '</div>' +
                    '<div style="font-size:12px;color:' + color + ';font-weight:600;">' + (statusText[svc.status] || svc.status) + '</div>' +
                    (latency ? '<div style="font-size:11px;color:#a0aec0;margin-top:4px;">latency: ' + latency + '</div>' : '') +
                    (detail ? '<div style="font-size:11px;color:#718096;margin-top:2px;">' + adminEscapeHtml(detail) + '</div>' : '') +
                    '</div>';
            });
        }

        grid.innerHTML = html || adminEmpty(t('adm_empty'));
    } catch (e) {
        grid.innerHTML = adminEmpty(t('adm_health_load_error'));
        console.error('loadAdminSystemHealth:', e);
    }
}

// ─── Security Logs ──────────────────────────────────────────

async function loadAdminLogs(page) {
    const container = document.getElementById('admin-logs-list');
    const paginationEl = document.getElementById('admin-logs-pagination');
    if (!container) return;
    container.innerHTML = adminSkeletonGrid(4);
    if (paginationEl) paginationEl.innerHTML = '';
    _adminLogsPage = page || 1;

    const token = _adminLoadToken;
    try {
        const url = '/api/admin/logs?page=' + _adminLogsPage;
        const data = await adminApiFetch(url);
        if (_isLoadTokenStale(token)) return;

        if (!data || !Array.isArray(data.logs) && !Array.isArray(data)) {
            container.innerHTML = adminEmpty('No logs found');
            return;
        }

        const logs = Array.isArray(data.logs) ? data.logs : (Array.isArray(data) ? data : []);
        const totalPages = data.total_pages || Math.ceil((data.total || logs.length) / 20) || 1;

        if (logs.length === 0) {
            container.innerHTML = adminEmpty('No logs found');
            return;
        }

        let html = '';
        logs.forEach(function (log) {
            const levelColor = log.level === 'error' ? 'red' :
                log.level === 'warn' || log.level === 'warning' ? 'orange' :
                    log.level === 'info' ? 'blue' : 'green';

            html += '<div class="admin-list-item">' +
                '<div class="admin-list-item-header">' +
                '<span class="admin-list-item-title">' + adminEscapeHtml(log.action || log.event || log.type || 'Log Entry') + '</span>' +
                adminBadge(log.level || 'info', levelColor) +
                '</div>' +
                (log.message || log.description ?
                    '<div class="admin-list-item-meta" style="white-space:pre-wrap;overflow:hidden;max-height:60px;">' +
                    adminEscapeHtml(log.message || log.description) + '</div>' : '') +
                '<div class="admin-list-item-meta">' +
                adminFormatDate(log.created_at || log.timestamp || log.date) +
                (log.ip ? ' &bull; IP: ' + adminEscapeHtml(log.ip) : '') +
                (log.user_id || log.telegram_id ? ' &bull; User: ' + adminEscapeHtml(String(log.user_id || log.telegram_id)) : '') +
                (log.admin_name ? ' &bull; By: ' + adminEscapeHtml(log.admin_name) : '') +
                '</div>' +
                '</div>';
        });
        container.innerHTML = html;
        adminPagination('admin-logs-pagination', _adminLogsPage, totalPages, 'loadAdminLogs');
    } catch (e) {
        container.innerHTML = adminErrorState(t('adm_logs_load_error'), 'loadAdminLogs');
        console.error('loadAdminLogs:', e);
    }
}

// ─── Register all functions on window for inline onclick ────
// PERFORMANCE: Use _realOpenAdminPanel instead of openAdminPanel so that
// app.js's lazy loader (openAdminPanelLazy) can call the real function
// after admin.js is dynamically loaded.
window._realOpenAdminPanel = openAdminPanel;
window.closeAdminPanel = closeAdminPanel;
window.switchAdminSection = switchAdminSection;
window.initAdminPanel = initAdminPanel;
window.toggleAdminSidebar = toggleAdminSidebar;
window.openAdminSidebar = openAdminSidebar;
window.closeAdminSidebar = closeAdminSidebar;
window.openAddAdminForm = openAddAdminForm;
window.closeAddAdminForm = closeAddAdminForm;
window.submitAddAdmin = submitAddAdmin;
window.toggleAdminActive = toggleAdminActive;
window.removeAdmin = removeAdmin;
window.debounceAdminUserSearch = debounceAdminUserSearch;
window.filterAdminTickets = filterAdminTickets;
window.toggleBroadcastTargetId = toggleBroadcastTargetId;
window.sendBroadcast = sendBroadcast;
window.filterAdminRewards = filterAdminRewards;
window.debounceAdminReferralSearch = debounceAdminReferralSearch;
window.loadAdminUsers = loadAdminUsers;
window.openWalletAdjustModal = openWalletAdjustModal;
window.closeWalletAdjustModal = closeWalletAdjustModal;
window.submitWalletAdjust = submitWalletAdjust;
window.loadAdminTickets = loadAdminTickets;
window.loadAdminTransactions = loadAdminTransactions;
window.loadAdminLogs = loadAdminLogs;
// Maintenance Mode
window.loadMaintenanceSettings = loadMaintenanceSettings;
window.onMaintenanceToggleChange = onMaintenanceToggleChange;
window.onMaintenanceProgressChange = onMaintenanceProgressChange;
window.saveMaintenanceSettings = saveMaintenanceSettings;
window.applyMaintenancePreset = applyMaintenancePreset;
// ════════════════════════════════════════════════════════════════════
// REWARD CENTER — Full reward management system
// ════════════════════════════════════════════════════════════════════

let _rcCurrentTab = 'overview';
let _rcWheelConfig = null;
let _rcEmergencyControls = null;

function switchRewardCenterTab(tab, btn) {
    _rcCurrentTab = tab;
    // FIX: scope selector to #rc-tabs container so we don't clear active
    // classes from tabs in other admin sections (Notification Center, Ads).
    var rcTabsContainer = document.getElementById('rc-tabs');
    (rcTabsContainer || document).querySelectorAll('.rc-tab').forEach(function (t) { t.classList.remove('active'); });
    if (btn) btn.classList.add('active');
    else {
        const target = document.querySelector('.rc-tab[data-rc-tab="' + tab + '"]');
        if (target) target.classList.add('active');
    }
    // Update content visibility
    document.querySelectorAll('.rc-tab-content').forEach(function (c) { c.style.display = 'none'; });
    const activeContent = document.getElementById('rc-tab-' + tab);
    if (activeContent) activeContent.style.display = '';
    // Load tab data
    switch (tab) {
        case 'overview': loadRewardCenterOverview(); break;
        case 'wheel': loadRcWheelConfig(); loadRcWheelRewards(); break;
        case 'referral': loadRcReferralTiers(); break;
        case 'mission': loadRcMissionRewards(); break;
        case 'campaigns': loadRcCampaigns(); break;
        case 'library': loadRcLibrary(); break;
        case 'analytics': loadRcAnalytics(); break;
        case 'settings': loadRcSettings(); break;
    }
}
window.switchRewardCenterTab = switchRewardCenterTab;

// ─── Overview ───────────────────────────────────────────────

async function loadRewardCenterOverview() {
    const grid = document.getElementById('rc-overview-grid');
    if (!grid) return;
    grid.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/overview');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.overview) {
            const o = data.overview;
            const statusColor = o.wheel_status === 'active' ? 'green' : (o.wheel_status === 'maintenance' ? 'orange' : 'red');
            const statusText = o.wheel_status === 'active' ? t('adm_status_active') : (o.wheel_status === 'maintenance' ? t('adm_rc_status_maintenance') : t('adm_status_inactive'));
            grid.innerHTML = `
                <div class="rc-stat-card"><div class="rc-stat-icon green">●</div><div class="rc-stat-val">${statusText}</div><div class="rc-stat-lbl">${t('adm_rc_wheel_status_label')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.total_spins_today)}</div><div class="rc-stat-lbl">${t('adm_rc_spins_today')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.rewards_given_today)}</div><div class="rc-stat-lbl">${t('adm_rc_rewards_today')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.total_ab_distributed)} AB</div><div class="rc-stat-lbl">${t('adm_rc_tokens_distributed_today')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.active_campaigns)}</div><div class="rc-stat-lbl">${t('adm_rc_active_campaigns')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.active_wheel_rewards)}</div><div class="rc-stat-lbl">${t('adm_rc_active_wheel_rewards')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.active_referral_tiers)}</div><div class="rc-stat-lbl">${t('adm_rc_active_referral_tiers')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.active_missions)}</div><div class="rc-stat-lbl">${t('adm_rc_active_missions')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.pending_rewards)}</div><div class="rc-stat-lbl">${t('adm_rc_pending_rewards')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${o.most_won_reward ? adminEscapeHtml(o.most_won_reward.label || '') : '--'}</div><div class="rc-stat-lbl">${t('adm_rc_most_frequent_reward')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(o.highest_reward)} AB</div><div class="rc-stat-lbl">${t('adm_rc_highest_reward')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminEscapeHtml(o.wheel_version || '1.0.0')}</div><div class="rc-stat-lbl">${t('adm_rc_wheel_version')}</div></div>
            `;
        } else {
            grid.innerHTML = '<div class="admin-empty">' + t('adm_empty') + '</div>';
        }
    } catch (e) {
        grid.innerHTML = '<div class="admin-empty">' + t('adm_rc_load_error') + '</div>';
        console.error('loadRewardCenterOverview:', e);
    }
}

// ─── Wheel Config ───────────────────────────────────────────

async function loadRcWheelConfig() {
    const section = document.getElementById('rc-wheel-config-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/wheel/config');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.config) {
            _rcWheelConfig = data.config;
            const c = data.config;
            section.innerHTML = `
                <div class="rc-card">
                    <h4 class="rc-card-title">${t('adm_rc_wheel_config_title')}</h4>
                    <div class="rc-form-grid">
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-enabled" ${c.is_enabled ? 'checked' : ''}><span>${t('adm_rc_enable_wheel')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-daily" ${c.daily_spin_enabled ? 'checked' : ''}><span>${t('adm_rc_daily_spin')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-referral" ${c.referral_spin_enabled ? 'checked' : ''}><span>${t('adm_rc_referral_spin')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-mission" ${c.mission_spin_enabled ? 'checked' : ''}><span>${t('adm_rc_mission_spin')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-premium" ${c.premium_spin_enabled ? 'checked' : ''}><span>${t('adm_rc_premium_spin')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-campaign" ${c.campaign_spin_enabled ? 'checked' : ''}><span>${t('adm_rc_campaign_spin')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-wc-maintenance" ${c.maintenance_mode ? 'checked' : ''}><span>${t('adm_rc_maintenance_mode')}</span></label>
                    </div>
                    <div class="rc-form-grid" style="margin-top:12px;">
                        <div class="rc-field"><label>${t('adm_rc_field_segments')}</label><select id="rc-wc-segments"><option value="6" ${c.segment_count==6?'selected':''}>۶</option><option value="8" ${c.segment_count==8?'selected':''}>۸</option><option value="10" ${c.segment_count==10?'selected':''}>۱۰</option><option value="12" ${c.segment_count==12?'selected':''}>۱۲</option><option value="16" ${c.segment_count==16?'selected':''}>۱۶</option></select></div>
                        <div class="rc-field"><label>${t('adm_rc_field_version')}</label><input type="text" id="rc-wc-version" value="${adminEscapeAttr(c.version||'1.0.0')}"></div>
                        <div class="rc-field"><label>${t('adm_rc_field_theme')}</label><input type="text" id="rc-wc-theme" value="${adminEscapeAttr(c.theme||'default')}"></div>
                        <div class="rc-field"><label>${t('adm_rc_field_max_spins_user')}</label><input type="number" id="rc-wc-maxspins" value="${c.max_spins_per_user||1}" min="1"></div>
                        <div class="rc-field"><label>${t('adm_rc_field_cooldown')}</label><select id="rc-wc-cooldown" onchange="document.getElementById('rc-wc-cooldown-custom').style.display = this.value === 'custom' ? '' : 'none'"><option value="0">${t('adm_no_cooldown')}</option><option value="3600">${t('adm_rc_opt_1h')}</option><option value="21600">${t('adm_rc_opt_6h')}</option><option value="43200">${t('adm_rc_opt_12h')}</option><option value="86400">${t('adm_rc_opt_24h')}</option><option value="151200">${t('adm_rc_opt_42h')}</option><option value="259200">${t('adm_rc_opt_72h')}</option><option value="604800">${t('adm_rc_opt_weekly')}</option><option value="custom">${t('adm_rc_opt_custom')}</option></select><input type="number" id="rc-wc-cooldown-custom" style="display:none;" placeholder="${t('adm_rc_ph_seconds')}" min="60"></div>
                        <div class="rc-field"><label>${t('adm_rc_field_max_reward_day')}</label><input type="number" id="rc-wc-maxreward" value="${c.max_reward_per_day||1000}" min="0"></div>
                    </div>
                    <button class="adm-btn adm-btn-primary" onclick="saveRcWheelConfig()" style="margin-top:12px;">${t('adm_save_settings')}</button>
                </div>
            `;
        } else {
            section.innerHTML = '<div class="admin-empty">' + t('adm_rc_load_config_error') + '</div>';
        }
    } catch (e) {
        section.innerHTML = '<div class="admin-empty">' + t('adm_rc_load_error') + '</div>';
        console.error('loadRcWheelConfig:', e);
    }
}
window.loadRcWheelConfig = loadRcWheelConfig;

async function saveRcWheelConfig() {
    const payload = {
        is_enabled: document.getElementById('rc-wc-enabled')?.checked,
        daily_spin_enabled: document.getElementById('rc-wc-daily')?.checked,
        referral_spin_enabled: document.getElementById('rc-wc-referral')?.checked,
        mission_spin_enabled: document.getElementById('rc-wc-mission')?.checked,
        premium_spin_enabled: document.getElementById('rc-wc-premium')?.checked,
        campaign_spin_enabled: document.getElementById('rc-wc-campaign')?.checked,
        maintenance_mode: document.getElementById('rc-wc-maintenance')?.checked,
        segment_count: Number(document.getElementById('rc-wc-segments')?.value || 8),
        version: document.getElementById('rc-wc-version')?.value,
        theme: document.getElementById('rc-wc-theme')?.value,
        max_spins_per_user: Number(document.getElementById('rc-wc-maxspins')?.value || 1),
        cooldown_seconds: (() => {
            const sel = document.getElementById('rc-wc-cooldown')?.value || '0';
            if (sel === 'custom') return Number(document.getElementById('rc-wc-cooldown-custom')?.value || 0);
            return Number(sel);
        })(),
        max_reward_per_day: Number(document.getElementById('rc-wc-maxreward')?.value || 1000),
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/wheel/config', { method: 'PUT', body: JSON.stringify(payload) });
        if (data && data.status === 'success') {
            adminToast(t('adm_rc_saved'), 'success');
        } else {
            adminToast(t('adm_rc_save_error'), 'error');
        }
    } catch (e) { adminToast(t('adm_rc_save_error'), 'error'); console.error(e); }
}
window.saveRcWheelConfig = saveRcWheelConfig;

// ─── Wheel Rewards ──────────────────────────────────────────

async function loadRcWheelRewards() {
    const section = document.getElementById('rc-wheel-rewards-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/wheel/rewards');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.rewards)) {
            let rows = data.rewards.map(function (r) {
                return `<tr>
                    <td>${adminEscapeHtml(r.reward_label || r.reward_type)}</td>
                    <td>${adminEscapeHtml(r.reward_type)}</td>
                    <td>${adminFormatNumber(r.reward_amount)}</td>
                    <td>${adminFormatNumber(r.weight)}</td>
                    <td>${adminEscapeHtml(r.campaign_id || '--')}</td>
                    <td>${r.is_active ? '<span class="admin-badge green">' + t('adm_status_active') + '</span>' : '<span class="admin-badge gray">' + t('adm_status_inactive') + '</span>'}</td>
                    <td>
                        <button class="adm-btn-sm" onclick="toggleRcWheelReward(${adminEscapeHtml(String(r.id))}, ${!r.is_active})">${r.is_active ? t('adm_status_inactive') : t('adm_status_active')}</button>
                        <button class="adm-btn-sm adm-btn-danger" onclick="deleteRcWheelReward(${adminEscapeHtml(String(r.id))})">${t('delete')}</button>
                    </td>
                </tr>`;
            }).join('');
            section.innerHTML = `
                <div class="rc-card">
                    <h4 class="rc-card-title">${t('adm_rc_rewards_title')}</h4>
                    <div class="adm-table-wrap">
                        <table class="adm-table">
                            <thead><tr><th>${t('adm_rc_th_name')}</th><th>${t('adm_rc_th_type')}</th><th>${t('adm_rc_th_amount')}</th><th>${t('adm_rc_th_weight')}</th><th>${t('adm_rc_th_campaign')}</th><th>${t('adm_rc_th_status')}</th><th>${t('adm_rc_th_actions')}</th></tr></thead>
                            <tbody>${rows || '<tr><td colspan="7" class="admin-empty">' + t('adm_rc_no_rewards') + '</td></tr>'}</tbody>
                        </table>
                    </div>
                    <button class="adm-btn adm-btn-primary" onclick="showRcWheelRewardForm()" style="margin-top:12px;">${t('adm_rc_add_reward')}</button>
                    <div id="rc-wheel-reward-form" style="display:none;margin-top:12px;"></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_load_error') + '</div>'; console.error(e); }
}
window.loadRcWheelRewards = loadRcWheelRewards;

function showRcWheelRewardForm() {
    const form = document.getElementById('rc-wheel-reward-form');
    if (!form) return;
    form.style.display = form.style.display === 'none' ? '' : 'none';
    form.innerHTML = `
        <div class="rc-card" style="border-color:rgba(245,166,35,0.3);">
            <h4 class="rc-card-title">${t('adm_rc_new_reward_title')}</h4>
            <div class="rc-form-grid">
                <div class="rc-field"><label>${t('adm_rc_field_reward_name')}</label><input type="text" id="rc-wr-label" placeholder="+5 AB"></div>
                <div class="rc-field"><label>${t('adm_rc_th_type')}</label><select id="rc-wr-type"><option value="token">${t('adm_rc_opt_type_token')}</option><option value="spin">${t('adm_rc_opt_type_spin')}</option><option value="voucher">${t('adm_rc_opt_type_voucher')}</option><option value="nft">NFT</option><option value="premium">${t('adm_rc_opt_type_premium')}</option><option value="coupon">${t('adm_rc_opt_type_coupon')}</option><option value="external">${t('adm_rc_opt_type_external')}</option></select></div>
                <div class="rc-field"><label>${t('adm_rc_field_amount')}</label><input type="number" id="rc-wr-amount" value="1" min="0"></div>
                <div class="rc-field"><label>${t('adm_rc_field_weight')}</label><input type="number" id="rc-wr-weight" value="1" min="1"></div>
                <div class="rc-field"><label>${t('adm_rc_field_campaign_opt')}</label><input type="text" id="rc-wr-campaign" placeholder="camp_id"></div>
                <div class="rc-field"><label>${t('adm_rc_field_active')}</label><select id="rc-wr-active"><option value="true">${t('adm_rc_opt_yes')}</option><option value="false">${t('adm_rc_opt_no')}</option></select></div>
            </div>
            <button class="adm-btn adm-btn-primary" onclick="createRcWheelReward()" style="margin-top:10px;">${t('adm_rc_create_btn')}</button>
        </div>
    `;
}
window.showRcWheelRewardForm = showRcWheelRewardForm;

async function createRcWheelReward() {
    const payload = {
        reward_label: document.getElementById('rc-wr-label')?.value,
        reward_type: document.getElementById('rc-wr-type')?.value,
        reward_amount: Number(document.getElementById('rc-wr-amount')?.value || 0),
        weight: Number(document.getElementById('rc-wr-weight')?.value || 1),
        campaign_id: document.getElementById('rc-wr-campaign')?.value || null,
        is_active: document.getElementById('rc-wr-active')?.value === 'true',
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/wheel/rewards', { method: 'POST', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_created'), 'success'); loadRcWheelRewards(); }
        else { adminToast(t('adm_rc_create_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_create_error'), 'error'); console.error(e); }
}
window.createRcWheelReward = createRcWheelReward;

async function toggleRcWheelReward(id, makeActive) {
    try {
        const data = await adminApiFetch('/api/admin/reward-center/wheel/rewards/' + id, { method: 'PUT', body: JSON.stringify({ is_active: makeActive }) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_status_changed'), 'success'); loadRcWheelRewards(); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.toggleRcWheelReward = toggleRcWheelReward;

async function deleteRcWheelReward(id) {
    if (!confirm(t('adm_rc_delete_confirm'))) return;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/wheel/rewards/' + id, { method: 'DELETE' });
        if (data && data.status === 'success') { adminToast(t('adm_rc_deleted'), 'success'); loadRcWheelRewards(); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.deleteRcWheelReward = deleteRcWheelReward;

// ─── Referral Tiers ─────────────────────────────────────────

async function loadRcReferralTiers() {
    const section = document.getElementById('rc-referral-tiers-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/referral-tiers');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.tiers)) {
            let rows = data.tiers.map(function (tier) {
                return `<tr>
                    <td>${adminFormatNumber(tier.invite_count)}</td>
                    <td>${adminFormatNumber(tier.token_amount)} AB</td>
                    <td>${adminFormatNumber(tier.bonus_spins)}</td>
                    <td>${adminEscapeHtml(tier.campaign_id || '--')}</td>
                    <td>${tier.is_enabled ? '<span class="admin-badge green">' + t('adm_status_active') + '</span>' : '<span class="admin-badge gray">' + t('adm_status_inactive') + '</span>'}</td>
                    <td><button class="adm-btn-sm adm-btn-danger" onclick="deleteRcReferralTier(${adminEscapeHtml(String(tier.id))})">${t('delete')}</button></td>
                </tr>`;
            }).join('');
            section.innerHTML = `
                <div class="rc-card">
                    <h4 class="rc-card-title">${t('adm_rc_referral_tiers_title')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_rc_th_invites')}</th><th>${t('adm_rc_th_tokens')}</th><th>${t('adm_rc_th_free_spins')}</th><th>${t('adm_rc_th_campaign')}</th><th>${t('adm_rc_th_status')}</th><th>${t('adm_rc_th_actions')}</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="admin-empty">' + t('adm_rc_no_tiers') + '</td></tr>'}</tbody></table></div>
                    <button class="adm-btn adm-btn-primary" onclick="showRcReferralTierForm()" style="margin-top:12px;">${t('adm_rc_add_tier')}</button>
                    <div id="rc-referral-tier-form" style="display:none;margin-top:12px;"></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadRcReferralTiers = loadRcReferralTiers;

function showRcReferralTierForm() {
    const form = document.getElementById('rc-referral-tier-form');
    if (!form) return;
    form.style.display = form.style.display === 'none' ? '' : 'none';
    form.innerHTML = `
        <div class="rc-card" style="border-color:rgba(245,166,35,0.3);">
            <h4 class="rc-card-title">${t('adm_rc_new_tier_title')}</h4>
            <div class="rc-form-grid">
                <div class="rc-field"><label>${t('adm_rc_field_invites')}</label><input type="number" id="rc-rt-invites" value="1" min="1"></div>
                <div class="rc-field"><label>${t('adm_rc_field_tokens')}</label><input type="number" id="rc-rt-tokens" value="3" min="0"></div>
                <div class="rc-field"><label>${t('adm_rc_field_free_spins')}</label><input type="number" id="rc-rt-spins" value="0" min="0"></div>
                <div class="rc-field"><label>${t('adm_rc_field_active')}</label><select id="rc-rt-enabled"><option value="true">${t('adm_rc_opt_yes')}</option><option value="false">${t('adm_rc_opt_no')}</option></select></div>
            </div>
            <button class="adm-btn adm-btn-primary" onclick="createRcReferralTier()" style="margin-top:10px;">${t('adm_rc_create_btn')}</button>
        </div>
    `;
}
window.showRcReferralTierForm = showRcReferralTierForm;

async function createRcReferralTier() {
    const payload = {
        invite_count: Number(document.getElementById('rc-rt-invites')?.value || 1),
        token_amount: Number(document.getElementById('rc-rt-tokens')?.value || 0),
        bonus_spins: Number(document.getElementById('rc-rt-spins')?.value || 0),
        is_enabled: document.getElementById('rc-rt-enabled')?.value === 'true',
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/referral-tiers', { method: 'POST', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_created'), 'success'); loadRcReferralTiers(); }
        else { adminToast(t('adm_rc_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.createRcReferralTier = createRcReferralTier;

async function deleteRcReferralTier(id) {
    if (!confirm(t('adm_rc_delete_confirm_short'))) return;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/referral-tiers/' + id, { method: 'DELETE' });
        if (data && data.status === 'success') { adminToast(t('adm_rc_deleted'), 'success'); loadRcReferralTiers(); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.deleteRcReferralTier = deleteRcReferralTier;

// ─── Mission Rewards ────────────────────────────────────────

async function loadRcMissionRewards() {
    const section = document.getElementById('rc-mission-rewards-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/mission-rewards');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.missions)) {
            let rows = data.missions.map(function (m) {
                return `<tr>
                    <td>${adminEscapeHtml(m.mission_name)}</td>
                    <td>${adminFormatNumber(m.token_amount)} AB</td>
                    <td>${adminFormatNumber(m.bonus_spins)}</td>
                    <td>${m.is_enabled ? '<span class="admin-badge green">' + t('adm_status_active') + '</span>' : '<span class="admin-badge gray">' + t('adm_status_inactive') + '</span>'}</td>
                    <td><button class="adm-btn-sm adm-btn-danger" onclick="deleteRcMissionReward(${adminEscapeHtml(String(m.id))})">${t('delete')}</button></td>
                </tr>`;
            }).join('');
            section.innerHTML = `
                <div class="rc-card">
                    <h4 class="rc-card-title">${t('adm_rc_mission_rewards_title')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_rc_th_mission')}</th><th>${t('adm_rc_th_tokens')}</th><th>${t('adm_rc_th_spin')}</th><th>${t('adm_rc_th_status')}</th><th>${t('adm_rc_th_actions')}</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="admin-empty">' + t('adm_rc_no_missions') + '</td></tr>'}</tbody></table></div>
                    <button class="adm-btn adm-btn-primary" onclick="showRcMissionForm()" style="margin-top:12px;">${t('adm_rc_add_mission')}</button>
                    <div id="rc-mission-form" style="display:none;margin-top:12px;"></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadRcMissionRewards = loadRcMissionRewards;

function showRcMissionForm() {
    const form = document.getElementById('rc-mission-form');
    if (!form) return;
    form.style.display = form.style.display === 'none' ? '' : 'none';
    form.innerHTML = `
        <div class="rc-card" style="border-color:rgba(245,166,35,0.3);">
            <h4 class="rc-card-title">${t('adm_rc_new_mission_title')}</h4>
            <div class="rc-form-grid">
                <div class="rc-field"><label>${t('adm_rc_field_mission_id')}</label><input type="text" id="rc-mr-id" placeholder="invite_5"></div>
                <div class="rc-field"><label>${t('adm_rc_field_name')}</label><input type="text" id="rc-mr-name" placeholder="۵ دعوت موفق"></div>
                <div class="rc-field"><label>${t('adm_rc_field_tokens')}</label><input type="number" id="rc-mr-tokens" value="15" min="0"></div>
                <div class="rc-field"><label>${t('adm_rc_field_spin')}</label><input type="number" id="rc-mr-spins" value="0" min="0"></div>
            </div>
            <button class="adm-btn adm-btn-primary" onclick="createRcMissionReward()" style="margin-top:10px;">${t('adm_rc_create_btn')}</button>
        </div>
    `;
}
window.showRcMissionForm = showRcMissionForm;

async function createRcMissionReward() {
    const payload = {
        mission_id: document.getElementById('rc-mr-id')?.value,
        mission_name: document.getElementById('rc-mr-name')?.value,
        token_amount: Number(document.getElementById('rc-mr-tokens')?.value || 0),
        bonus_spins: Number(document.getElementById('rc-mr-spins')?.value || 0),
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/mission-rewards', { method: 'POST', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_created'), 'success'); loadRcMissionRewards(); }
        else { adminToast(t('adm_rc_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.createRcMissionReward = createRcMissionReward;

async function deleteRcMissionReward(id) {
    if (!confirm(t('adm_rc_delete_confirm_short'))) return;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/mission-rewards/' + id, { method: 'DELETE' });
        if (data && data.status === 'success') { adminToast(t('adm_rc_deleted'), 'success'); loadRcMissionRewards(); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.deleteRcMissionReward = deleteRcMissionReward;

// ─── Campaigns ──────────────────────────────────────────────

async function loadRcCampaigns() {
    const section = document.getElementById('rc-campaigns-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/campaigns');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.campaigns)) {
            let rows = data.campaigns.map(function (c) {
                return `<tr>
                    <td>${adminEscapeHtml(c.name)}</td>
                    <td>${c.start_date || '--'}</td>
                    <td>${c.end_date || '--'}</td>
                    <td>${c.status === 'active' ? '<span class="admin-badge green">' + t('adm_status_active') + '</span>' : '<span class="admin-badge gray">' + t('adm_status_inactive') + '</span>'}</td>
                    <td>${adminFormatNumber(c.priority)}</td>
                    <td><button class="adm-btn-sm adm-btn-danger" onclick="deleteRcCampaign('${adminEscapeHtml(c.id)}')">${t('delete')}</button></td>
                </tr>`;
            }).join('');
            section.innerHTML = `
                <div class="rc-card">
                    <h4 class="rc-card-title">${t('adm_rc_campaigns_title')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_rc_th_name')}</th><th>${t('adm_rc_th_start')}</th><th>${t('adm_rc_th_end')}</th><th>${t('adm_rc_th_status')}</th><th>${t('adm_rc_th_priority')}</th><th>${t('adm_rc_th_actions')}</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="admin-empty">' + t('adm_rc_no_campaigns') + '</td></tr>'}</tbody></table></div>
                    <button class="adm-btn adm-btn-primary" onclick="showRcCampaignForm()" style="margin-top:12px;">${t('adm_rc_add_campaign')}</button>
                    <div id="rc-campaign-form" style="display:none;margin-top:12px;"></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadRcCampaigns = loadRcCampaigns;

function showRcCampaignForm() {
    const form = document.getElementById('rc-campaign-form');
    if (!form) return;
    form.style.display = form.style.display === 'none' ? '' : 'none';
    form.innerHTML = `
        <div class="rc-card" style="border-color:rgba(245,166,35,0.3);">
            <h4 class="rc-card-title">${t('adm_rc_new_campaign_title')}</h4>
            <div class="rc-form-grid">
                <div class="rc-field"><label>${t('adm_rc_field_name')}</label><input type="text" id="rc-cm-name" placeholder="تابستان ۲۰۲۶"></div>
                <div class="rc-field"><label>${t('adm_rc_field_start_date')}</label><input type="datetime-local" id="rc-cm-start"></div>
                <div class="rc-field"><label>${t('adm_rc_field_end_date')}</label><input type="datetime-local" id="rc-cm-end"></div>
                <div class="rc-field"><label>${t('adm_rc_field_priority')}</label><input type="number" id="rc-cm-priority" value="0"></div>
            </div>
            <div class="rc-form-grid" style="margin-top:8px;">
                <label class="rc-toggle-row"><input type="checkbox" id="rc-cm-wheel" checked><span>${t('adm_rc_apply_wheel')}</span></label>
                <label class="rc-toggle-row"><input type="checkbox" id="rc-cm-referral"><span>${t('adm_rc_apply_referral')}</span></label>
                <label class="rc-toggle-row"><input type="checkbox" id="rc-cm-mission"><span>${t('adm_rc_apply_mission')}</span></label>
            </div>
            <button class="adm-btn adm-btn-primary" onclick="createRcCampaign()" style="margin-top:10px;">${t('adm_rc_create_btn')}</button>
        </div>
    `;
}
window.showRcCampaignForm = showRcCampaignForm;

async function createRcCampaign() {
    const payload = {
        name: document.getElementById('rc-cm-name')?.value,
        start_date: document.getElementById('rc-cm-start')?.value || null,
        end_date: document.getElementById('rc-cm-end')?.value || null,
        priority: Number(document.getElementById('rc-cm-priority')?.value || 0),
        applies_to_wheel: document.getElementById('rc-cm-wheel')?.checked,
        applies_to_referral: document.getElementById('rc-cm-referral')?.checked,
        applies_to_mission: document.getElementById('rc-cm-mission')?.checked,
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/campaigns', { method: 'POST', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_created'), 'success'); loadRcCampaigns(); }
        else { adminToast(t('adm_rc_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.createRcCampaign = createRcCampaign;

async function deleteRcCampaign(id) {
    if (!confirm(t('adm_rc_delete_confirm_short'))) return;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/campaigns/' + encodeURIComponent(id), { method: 'DELETE' });
        if (data && data.status === 'success') { adminToast(t('adm_rc_deleted'), 'success'); loadRcCampaigns(); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.deleteRcCampaign = deleteRcCampaign;

// ─── Reward Library ─────────────────────────────────────────

async function loadRcLibrary() {
    const section = document.getElementById('rc-library-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/library');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.library)) {
            let rows = data.library.map(function (item) {
                return `<tr>
                    <td>${adminEscapeHtml(item.name)}</td>
                    <td>${adminEscapeHtml(item.reward_type)}</td>
                    <td>${adminFormatNumber(item.amount)}</td>
                    <td>${adminEscapeHtml(item.category)}</td>
                    <td>${item.is_active ? '<span class="admin-badge green">' + t('adm_status_active') + '</span>' : '<span class="admin-badge gray">' + t('adm_status_inactive') + '</span>'}</td>
                    <td><button class="adm-btn-sm adm-btn-danger" onclick="deleteRcLibraryItem(${adminEscapeHtml(String(item.id))})">${t('delete')}</button></td>
                </tr>`;
            }).join('');
            section.innerHTML = `
                <div class="rc-card">
                    <h4 class="rc-card-title">${t('adm_rc_library_title')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_rc_th_name')}</th><th>${t('adm_rc_th_type')}</th><th>${t('adm_rc_th_amount')}</th><th>${t('adm_rc_field_category')}</th><th>${t('adm_rc_th_status')}</th><th>${t('adm_rc_th_actions')}</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="admin-empty">' + t('adm_rc_no_items') + '</td></tr>'}</tbody></table></div>
                    <button class="adm-btn adm-btn-primary" onclick="showRcLibraryForm()" style="margin-top:12px;">${t('adm_rc_add_reward')}</button>
                    <div id="rc-library-form" style="display:none;margin-top:12px;"></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadRcLibrary = loadRcLibrary;

function showRcLibraryForm() {
    const form = document.getElementById('rc-library-form');
    if (!form) return;
    form.style.display = form.style.display === 'none' ? '' : 'none';
    form.innerHTML = `
        <div class="rc-card" style="border-color:rgba(245,166,35,0.3);">
            <h4 class="rc-card-title">${t('adm_rc_new_reward_title')}</h4>
            <div class="rc-form-grid">
                <div class="rc-field"><label>${t('adm_rc_field_name')}</label><input type="text" id="rc-lib-name" placeholder="50 AB Token"></div>
                <div class="rc-field"><label>${t('adm_rc_th_type')}</label><select id="rc-lib-type"><option value="token">${t('adm_rc_opt_type_token')}</option><option value="spin">${t('adm_rc_opt_type_spin')}</option><option value="voucher">${t('adm_rc_opt_type_voucher')}</option><option value="nft">NFT</option><option value="premium">${t('adm_rc_opt_type_premium')}</option><option value="coupon">${t('adm_rc_opt_type_coupon')}</option><option value="avatar">${t('adm_rc_opt_type_avatar')}</option><option value="badge">${t('adm_rc_opt_type_badge')}</option></select></div>
                <div class="rc-field"><label>${t('adm_rc_field_amount')}</label><input type="number" id="rc-lib-amount" value="1" min="0"></div>
                <div class="rc-field"><label>${t('adm_rc_field_category')}</label><input type="text" id="rc-lib-category" value="token"></div>
            </div>
            <button class="adm-btn adm-btn-primary" onclick="createRcLibraryItem()" style="margin-top:10px;">${t('adm_rc_create_btn')}</button>
        </div>
    `;
}
window.showRcLibraryForm = showRcLibraryForm;

async function createRcLibraryItem() {
    const payload = {
        name: document.getElementById('rc-lib-name')?.value,
        reward_type: document.getElementById('rc-lib-type')?.value,
        amount: Number(document.getElementById('rc-lib-amount')?.value || 0),
        category: document.getElementById('rc-lib-category')?.value || 'general',
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/library', { method: 'POST', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_created'), 'success'); loadRcLibrary(); }
        else { adminToast(t('adm_rc_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.createRcLibraryItem = createRcLibraryItem;

async function deleteRcLibraryItem(id) {
    if (!confirm(t('adm_rc_delete_confirm_short'))) return;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/library/' + id, { method: 'DELETE' });
        if (data && data.status === 'success') { adminToast(t('adm_rc_deleted'), 'success'); loadRcLibrary(); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.deleteRcLibraryItem = deleteRcLibraryItem;

// ─── Analytics ──────────────────────────────────────────────

async function loadRcAnalytics() {
    const section = document.getElementById('rc-analytics-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/analytics?range=30d');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.analytics) {
            const a = data.analytics;
            const distRows = (a.reward_distribution || []).map(function (d) {
                return `<tr><td>${adminEscapeHtml(d.label || d.type)}</td><td>${adminFormatNumber(d.count)}</td><td>${adminFormatNumber(d.total)}</td></tr>`;
            }).join('');
            const winnersRows = (a.top_winners || []).map(function (w, i) {
                return `<tr><td>${i + 1}</td><td>${adminEscapeHtml(w.first_name || w.username || w.user_id)}</td><td>${adminFormatNumber(w.spins)}</td><td>${adminFormatNumber(w.total_won)} AB</td></tr>`;
            }).join('');
            section.innerHTML = `
                <div class="rc-overview-grid">
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.today_spins)}</div><div class="rc-stat-lbl">${t('adm_rc_spins_today')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.weekly_spins)}</div><div class="rc-stat-lbl">${t('adm_rc_spins_week')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.monthly_spins)}</div><div class="rc-stat-lbl">${t('adm_rc_spins_month')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${a.average_reward}</div><div class="rc-stat-lbl">${t('adm_rc_analytics_avg_reward')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.highest_reward)} AB</div><div class="rc-stat-lbl">${t('adm_rc_highest_reward')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.total_tokens)} AB</div><div class="rc-stat-lbl">${t('adm_rc_analytics_total_tokens')}</div></div>
                </div>
                <div class="rc-card" style="margin-top:16px;">
                    <h4 class="rc-card-title">${t('adm_rc_analytics_title_distribution')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_rc_analytics_th_reward')}</th><th>${t('adm_rc_analytics_th_count')}</th><th>${t('adm_rc_analytics_th_total')}</th></tr></thead><tbody>${distRows || '<tr><td colspan="3" class="admin-empty">' + t('adm_rc_no_data') + '</td></tr>'}</tbody></table></div>
                </div>
                <div class="rc-card" style="margin-top:16px;">
                    <h4 class="rc-card-title">${t('adm_rc_analytics_top_winners')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>#</th><th>${t('adm_rc_analytics_th_user')}</th><th>${t('adm_rc_th_spin')}</th><th>${t('adm_rc_analytics_th_total_reward')}</th></tr></thead><tbody>${winnersRows || '<tr><td colspan="4" class="admin-empty">' + t('adm_rc_no_data') + '</td></tr>'}</tbody></table></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadRcAnalytics = loadRcAnalytics;

// ─── Settings (Emergency Controls) ──────────────────────────

async function loadRcSettings() {
    const section = document.getElementById('rc-settings-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/reward-center/emergency');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.controls) {
            _rcEmergencyControls = data.controls;
            const c = data.controls;
            section.innerHTML = `
                <div class="rc-card" style="border-color:rgba(255,77,77,0.3);">
                    <h4 class="rc-card-title">${t('adm_rc_emergency_title')}</h4>
                    <p style="font-size:12px;color:var(--admin-text-dim);margin-bottom:12px;">${t('adm_rc_emergency_desc')}</p>
                    <div class="rc-form-grid">
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-em-wheel" ${c.disable_wheel ? 'checked' : ''}><span>${t('adm_rc_disable_wheel')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-em-referral" ${c.disable_referral_rewards ? 'checked' : ''}><span>${t('adm_rc_disable_referral')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-em-mission" ${c.disable_mission_rewards ? 'checked' : ''}><span>${t('adm_rc_disable_mission')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-em-campaign" ${c.disable_campaigns ? 'checked' : ''}><span>${t('adm_rc_disable_campaigns')}</span></label>
                        <label class="rc-toggle-row"><input type="checkbox" id="rc-em-engine" ${c.disable_reward_engine ? 'checked' : ''}><span>${t('adm_rc_disable_engine')}</span></label>
                    </div>
                    <button class="adm-btn adm-btn-primary" onclick="saveRcEmergency()" style="margin-top:12px;">${t('adm_rc_save_btn_short')}</button>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadRcSettings = loadRcSettings;

async function saveRcEmergency() {
    const payload = {
        disable_wheel: document.getElementById('rc-em-wheel')?.checked,
        disable_referral_rewards: document.getElementById('rc-em-referral')?.checked,
        disable_mission_rewards: document.getElementById('rc-em-mission')?.checked,
        disable_campaigns: document.getElementById('rc-em-campaign')?.checked,
        disable_reward_engine: document.getElementById('rc-em-engine')?.checked,
    };
    try {
        const data = await adminApiFetch('/api/admin/reward-center/emergency', { method: 'PUT', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_rc_saved_short'), 'success'); }
        else { adminToast(t('adm_rc_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.saveRcEmergency = saveRcEmergency;

window.loadRewardCenterOverview = loadRewardCenterOverview;

// ════════════════════════════════════════════════════════════════════
// NOTIFICATION PLATFORM — Admin notification management
// ════════════════════════════════════════════════════════════════════

function switchNotificationTab(tab, btn) {
    document.querySelectorAll('#np-tabs .rc-tab').forEach(function (t) { t.classList.remove('active'); });
    if (btn) btn.classList.add('active');
    else { const t = document.querySelector('#np-tabs .rc-tab[data-np-tab="' + tab + '"]'); if (t) t.classList.add('active'); }
    document.querySelectorAll('#admin-section-notification-center .rc-tab-content').forEach(function (c) { c.style.display = 'none'; });
    const active = document.getElementById('np-tab-' + tab);
    if (active) active.style.display = '';
    switch (tab) {
        case 'overview': loadNpOverview(); break;
        case 'broadcast': loadNpBroadcast(); break;
        case 'templates': loadNpTemplates(); break;
        case 'analytics': loadNpAnalytics(); break;
    }
}
window.switchNotificationTab = switchNotificationTab;

async function loadNpOverview() {
    const grid = document.getElementById('np-overview-grid');
    if (!grid) return;
    grid.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/notifications/analytics?range=7d');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.analytics) {
            const a = data.analytics;
            const catRows = (a.by_category || []).map(function (c) { return '<div class="rc-stat-card"><div class="rc-stat-val">' + adminFormatNumber(c.count) + '</div><div class="rc-stat-lbl">' + adminEscapeHtml(c.category) + '</div></div>'; }).join('');
            grid.innerHTML = `
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.total_sent)}</div><div class="rc-stat-lbl">${t('adm_np_total_7d')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.total_unread)}</div><div class="rc-stat-lbl">${t('adm_np_unread')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.today_count)}</div><div class="rc-stat-lbl">${t('adm_np_today')}</div></div>
                ${catRows || '<div class="rc-stat-card"><div class="rc-stat-val">--</div><div class="rc-stat-lbl">' + t('adm_rc_no_data') + '</div></div>'}
            `;
        } else { grid.innerHTML = '<div class="admin-empty">' + t('adm_empty') + '</div>'; }
    } catch (e) { grid.innerHTML = '<div class="admin-empty">' + t('adm_rc_load_error') + '</div>'; console.error(e); }
}
window.loadNpOverview = loadNpOverview;

async function loadNpBroadcast() {
    const section = document.getElementById('np-broadcast-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/notifications/broadcasts?limit=20');
        if (_isLoadTokenStale(token)) return;
        let rows = '';
        if (data && data.status === 'success' && Array.isArray(data.broadcasts)) {
            rows = data.broadcasts.map(function (b) {
                return '<tr><td>' + adminEscapeHtml(b.title) + '</td><td>' + adminEscapeHtml(b.category) + '</td><td>' + adminEscapeHtml(b.priority) + '</td><td>' + adminFormatNumber(b.total_sent) + '</td><td>' + adminEscapeHtml(b.status) + '</td><td>' + (b.status === 'pending' ? '<button class="adm-btn-sm" onclick="sendNpBroadcast(' + b.id + ')">' + t('adm_np_send_btn') + '</button>' : '--') + '</td></tr>';
            }).join('');
        }
        section.innerHTML = `
            <div class="rc-card">
                <h4 class="rc-card-title">${t('adm_np_new_broadcast_title')}</h4>
                <div class="rc-form-grid">
                    <div class="rc-field"><label>${t('adm_np_field_title')}</label><input type="text" id="np-bc-title" placeholder="${t('adm_np_opt_announcement')}"></div>
                    <div class="rc-field"><label>${t('adm_np_field_category')}</label><select id="np-bc-category"><option value="announcement">${t('adm_np_opt_announcement')}</option><option value="system">${t('adm_np_opt_system')}</option><option value="market">${t('adm_np_opt_market')}</option><option value="news">${t('adm_np_opt_news')}</option></select></div>
                    <div class="rc-field"><label>${t('adm_np_field_priority')}</label><select id="np-bc-priority"><option value="low">${t('adm_np_opt_low')}</option><option value="medium" selected>${t('adm_np_opt_medium')}</option><option value="high">${t('adm_np_opt_high')}</option><option value="critical">${t('adm_np_opt_critical')}</option></select></div>
                    <div class="rc-field"><label>${t('adm_np_field_channel')}</label><select id="np-bc-channel"><option value="mini_app">${t('adm_np_opt_mini_app')}</option><option value="telegram">${t('adm_np_opt_telegram')}</option><option value="both">${t('adm_np_opt_both')}</option></select></div>
                    <div class="rc-field"><label>${t('adm_np_field_target')}</label><select id="np-bc-target"><option value="all">${t('adm_filter_all')}</option><option value="active">${t('adm_np_opt_active')}</option></select></div>
                </div>
                <div class="rc-field" style="margin-top:10px;"><label>${t('adm_np_field_message')}</label><textarea id="np-bc-message" rows="3" style="width:100%;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:9px;padding:8px 10px;color:#FFF;font-size:13px;font-family:inherit;" placeholder="${t('adm_np_field_message_ph')}"></textarea></div>
                <button class="adm-btn adm-btn-primary" onclick="createNpBroadcast()" style="margin-top:10px;">${t('adm_np_send_btn')}</button>
            </div>
            <div class="rc-card" style="margin-top:16px;">
                <h4 class="rc-card-title">${t('adm_np_history_title')}</h4>
                <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_np_th_title')}</th><th>${t('adm_np_th_category')}</th><th>${t('adm_np_th_priority')}</th><th>${t('adm_np_th_sent')}</th><th>${t('adm_np_th_status')}</th><th>${t('adm_np_th_actions')}</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="admin-empty">' + t('adm_np_no_records') + '</td></tr>'}</tbody></table></div>
            </div>
        `;
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadNpBroadcast = loadNpBroadcast;

async function createNpBroadcast() {
    const payload = {
        title: document.getElementById('np-bc-title')?.value,
        message: document.getElementById('np-bc-message')?.value,
        category: document.getElementById('np-bc-category')?.value,
        priority: document.getElementById('np-bc-priority')?.value,
        channel: document.getElementById('np-bc-channel')?.value,
        target_type: document.getElementById('np-bc-target')?.value,
    };
    try {
        const data = await adminApiFetch('/api/admin/notifications/broadcasts', { method: 'POST', body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_np_send_count', { n: (data.sent || 0) }), 'success'); loadNpBroadcast(); }
        else { adminToast(t('adm_np_send_error') + (data?.message ? ': ' + data.message : ''), 'error'); }
    } catch (e) { adminToast(t('adm_np_send_error') + (e.message ? ': ' + e.message : ''), 'error'); console.error(e); }
}
window.createNpBroadcast = createNpBroadcast;

async function sendNpBroadcast(id) {
    try {
        const data = await adminApiFetch('/api/admin/notifications/broadcasts/' + id + '/send', { method: 'POST' });
        if (data && data.status === 'success') { adminToast(t('adm_np_send_count', { n: (data.sent || 0) }), 'success'); loadNpBroadcast(); }
        else { adminToast(t('adm_np_send_error') + (data?.message ? ': ' + data.message : ''), 'error'); }
    } catch (e) { adminToast(t('adm_np_send_error') + (e.message ? ': ' + e.message : ''), 'error'); console.error(e); }
}
window.sendNpBroadcast = sendNpBroadcast;

async function loadNpTemplates() {
    const section = document.getElementById('np-templates-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/notifications/templates');
        if (_isLoadTokenStale(token)) return;
        let rows = '';
        if (data && data.status === 'success' && Array.isArray(data.templates)) {
            _npTemplateCache = data.templates;
            rows = data.templates.map(function (template) {
                return '<tr>' +
                    '<td>' + adminEscapeHtml(template.key) + '</td>' +
                    '<td>' + adminEscapeHtml(template.category) + '</td>' +
                    '<td>' + adminEscapeHtml(template.priority) + '</td>' +
                    '<td>' + adminEscapeHtml(template.channel) + '</td>' +
                    '<td>' + (template.is_active ? '<span class="admin-badge green">' + t('adm_status_active') + '</span>' : '<span class="admin-badge gray">' + t('adm_status_inactive') + '</span>') + '</td>' +
                    '<td><button class="adm-btn-sm" onclick="editNpTemplate(\'' + adminEscapeJsId(template.id) + '\')">' + t('adm_ads_edit_btn') + '</button></td>' +
                '</tr>';
            }).join('');
        }
        section.innerHTML = '<div class="rc-card"><h4 class="rc-card-title">' + t('adm_np_templates_title') + '</h4>' +
            '<button class="adm-btn adm-btn-primary" onclick="showNpTemplateForm()" style="margin-bottom:10px;">' + t('adm_np_add_template') + '</button>' +
            '<div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>' + t('adm_np_th_key') + '</th><th>' + t('adm_np_th_category') + '</th><th>' + t('adm_np_th_priority') + '</th><th>' + t('adm_np_field_channel') + '</th><th>' + t('adm_np_th_status') + '</th><th>' + t('adm_np_th_actions') + '</th></tr></thead><tbody>' + (rows || '<tr><td colspan="6" class="admin-empty">' + t('adm_np_no_templates') + '</td></tr>') + '</tbody></table></div></div>';
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadNpTemplates = loadNpTemplates;

// ─── Maintenance Notification Texts (MAINT-NOTIF) ──────────────────────────
// Two editable texts broadcast automatically to users when a maintenance
// period starts / ends. Lives in the SYSTEM-CONTROLS (maintenance) section —
// next to the real Maintenance Mode controls — NOT in the notification
// center or the advertisements section. Persisted server-side in app_content
// (id='maintenance_notif'); empty/invalid ⇒ safe defaults. Editing the texts
// never changes Maintenance Mode, ads, payments or monetization state.

async function loadMaintenanceNotifTexts() {
    const section = document.getElementById('maint-notif-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    let data = null;
    try {
        data = await adminApiFetch('/api/admin/maintenance/notif-texts');
        if (_isLoadTokenStale(token)) return;
    } catch (e) {
        section.innerHTML = '<div class="admin-empty">' + t('adm_maint_notif_load_error') + '</div>';
        console.error('loadMaintenanceNotifTexts:', e);
        return;
    }
    if (!data || data.status !== 'success') {
        section.innerHTML = '<div class="admin-empty">' + t('adm_maint_notif_load_error') + '</div>';
        return;
    }
    const maxLen = Number(data.max_length) || 4000;
    const field = function (kind, labelKey, value, isDefault) {
        return '<div class="adm-form-card">' +
            '<h4 class="adm-card-title">' + t(labelKey) +
            ' <span class="admin-badge ' + (isDefault ? 'admin-badge-gray' : 'admin-badge-green') + '" id="maint-notif-' + kind + '-badge">' + t(isDefault ? 'adm_maint_notif_default_badge' : 'adm_maint_notif_custom_badge') + '</span></h4>' +
            '<div class="adm-form-field">' +
            '<textarea id="maint-notif-' + kind + '-input" class="adm-input adm-textarea" rows="9" maxlength="' + maxLen + '" dir="rtl" oninput="maintNotifPreview(\'' + kind + '\')">' + adminEscapeHtml(value || '') + '</textarea>' +
            '</div>' +
            '<div class="maint-notif-meta">' +
            '<span class="maint-notif-count" id="maint-notif-' + kind + '-count"></span>' +
            '<span class="adm-hint" style="flex:1">' + t('adm_maint_notif_char_hint') + '</span>' +
            '<button class="adm-btn adm-btn-primary" id="maint-notif-' + kind + '-save" onclick="maintNotifSave(\'' + kind + '\')">' + t('adm_maint_notif_save') + '</button>' +
            '</div>' +
            '<div class="maint-notif-preview-lbl">' + t('adm_maint_notif_preview') + '</div>' +
            '<div class="maint-notif-preview" id="maint-notif-' + kind + '-preview"></div>' +
            '</div>';
    };
    section.innerHTML =
        field('start', 'adm_maint_notif_start_label', data.start_message, data.start_is_default) +
        field('end', 'adm_maint_notif_end_label', data.end_message, data.end_is_default);
    maintNotifPreview('start');
    maintNotifPreview('end');
}
window.loadMaintenanceNotifTexts = loadMaintenanceNotifTexts;

// Live preview: exactly what Telegram users will receive (title line + body).
function maintNotifPreview(kind) {
    const input = document.getElementById('maint-notif-' + kind + '-input');
    const preview = document.getElementById('maint-notif-' + kind + '-preview');
    const count = document.getElementById('maint-notif-' + kind + '-count');
    if (input && preview) preview.textContent = input.value; // DOM property — no HTML injection
    if (input && count) count.textContent = String(input.value.length) + ' / ' + input.maxLength;
}
window.maintNotifPreview = maintNotifPreview;

// Save ONE field (start|end). The button locks while in-flight and is always
// restored (success AND error) — never a permanent disable. Only the SAVED
// field's badge is refreshed in place (the other field's unsaved edits are
// preserved).
async function maintNotifSave(kind) {
    const input = document.getElementById('maint-notif-' + kind + '-input');
    const btn = document.getElementById('maint-notif-' + kind + '-save');
    const badge = document.getElementById('maint-notif-' + kind + '-badge');
    if (!input) return;
    const payloadKey = kind === 'start' ? 'start_message' : 'end_message';
    if (btn) { btn.disabled = true; btn.textContent = t('adm_maint_notif_saving'); }
    try {
        const data = await adminApiFetch('/api/admin/maintenance/notif-texts', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ [payloadKey]: input.value })
        });
        if (!data || data.status !== 'success') throw new Error((data && data.message) || 'save failed');
        // Reflect the EFFECTIVE stored value + default/custom badge in place.
        const effective = kind === 'start' ? (data.start_message || '') : (data.end_message || '');
        const isDefault = kind === 'start' ? data.start_is_default : data.end_is_default;
        input.value = effective;
        if (badge) {
            badge.className = 'admin-badge ' + (isDefault ? 'admin-badge-gray' : 'admin-badge-green');
            badge.textContent = t(isDefault ? 'adm_maint_notif_default_badge' : 'adm_maint_notif_custom_badge');
        }
        maintNotifPreview(kind);
        showAdminToast(t('adm_maint_notif_saved'), 'success');
    } catch (e) {
        showAdminToast(t('adm_maint_notif_save_error') + (e.message ? ': ' + e.message : ''), 'error');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = t('adm_maint_notif_save'); }
    }
}
window.maintNotifSave = maintNotifSave;

// Notification Templates UI: Create/Edit form
var _npTemplateCache = [];

function showNpTemplateForm() {
    var section = document.getElementById('np-templates-section');
    if (!section) return;
    section.innerHTML = '<div class="rc-card"><h4 class="rc-card-title">' + t('adm_np_new_template_title') + '</h4>' +
        '<div class="rc-form-grid">' +
        '<div class="rc-field"><label>' + t('adm_np_th_key') + '</label><input type="text" id="np-tpl-key" placeholder="wheel_reward"></div>' +
        '<div class="rc-field"><label>' + t('adm_np_th_category') + '</label><input type="text" id="np-tpl-category" value="system"></div>' +
        '<div class="rc-field"><label>' + t('adm_np_th_priority') + '</label><select id="np-tpl-priority"><option value="low">low</option><option value="medium" selected>medium</option><option value="high">high</option></select></div>' +
        '<div class="rc-field"><label>' + t('adm_np_field_channel') + '</label><select id="np-tpl-channel"><option value="mini_app">mini_app</option><option value="telegram">telegram</option><option value="both" selected>both</option></select></div>' +
        '<div class="rc-field"><label>' + t('adm_np_field_title') + '</label><input type="text" id="np-tpl-title" placeholder="' + t('adm_np_field_title_ph') + '"></div>' +
        '<div class="rc-field"><label>' + t('adm_rc_field_active') + '</label><select id="np-tpl-active"><option value="true">' + t('adm_rc_opt_yes') + '</option><option value="false">' + t('adm_rc_opt_no') + '</option></select></div>' +
        '</div>' +
        '<div class="rc-field" style="margin-top:10px;"><label>' + t('adm_ads_field_body_text') + '</label><textarea id="np-tpl-message" rows="4" placeholder="' + t('adm_np_field_message_ph') + '"></textarea></div>' +
        '<button class="adm-btn adm-btn-primary" onclick="saveNpTemplate(null)" style="margin-top:10px;">' + t('adm_rc_save_btn_short') + '</button> ' +
        '<button class="adm-btn" onclick="loadNpTemplates()">' + t('adm_np_cancel_btn') + '</button>' +
        '</div>';
}

function editNpTemplate(templateId) {
    var tpl = _npTemplateCache.find(function (t) { return String(t.id) === String(templateId); });
    if (!tpl) { adminToast(t('adm_np_template_not_found'), 'error'); return; }
    var section = document.getElementById('np-templates-section');
    if (!section) return;
    section.innerHTML = '<div class="rc-card"><h4 class="rc-card-title">' + t('adm_np_edit_template_title', { key: adminEscapeHtml(tpl.key) }) + '</h4>' +
        '<div class="rc-form-grid">' +
        '<div class="rc-field"><label>' + t('adm_np_th_category') + '</label><input type="text" id="np-tpl-category" value="' + adminEscapeAttr(tpl.category || '') + '"></div>' +
        '<div class="rc-field"><label>' + t('adm_np_th_priority') + '</label><select id="np-tpl-priority"><option value="low"' + (tpl.priority === 'low' ? ' selected' : '') + '>low</option><option value="medium"' + (tpl.priority === 'medium' ? ' selected' : '') + '>medium</option><option value="high"' + (tpl.priority === 'high' ? ' selected' : '') + '>high</option></select></div>' +
        '<div class="rc-field"><label>' + t('adm_np_field_channel') + '</label><select id="np-tpl-channel"><option value="mini_app"' + (tpl.channel === 'mini_app' ? ' selected' : '') + '>mini_app</option><option value="telegram"' + (tpl.channel === 'telegram' ? ' selected' : '') + '>telegram</option><option value="both"' + (tpl.channel === 'both' ? ' selected' : '') + '>both</option></select></div>' +
        '<div class="rc-field"><label>' + t('adm_np_field_title') + '</label><input type="text" id="np-tpl-title" value="' + adminEscapeAttr(tpl.title || '') + '"></div>' +
        '<div class="rc-field"><label>' + t('adm_rc_field_active') + '</label><select id="np-tpl-active"><option value="true"' + (tpl.is_active ? ' selected' : '') + '>' + t('adm_rc_opt_yes') + '</option><option value="false"' + (!tpl.is_active ? ' selected' : '') + '>' + t('adm_rc_opt_no') + '</option></select></div>' +
        '</div>' +
        '<div class="rc-field" style="margin-top:10px;"><label>' + t('adm_ads_field_body_text') + '</label><textarea id="np-tpl-message" rows="4">' + adminEscapeAttr(tpl.message || '') + '</textarea></div>' +
        '<button class="adm-btn adm-btn-primary" onclick="saveNpTemplate(\'' + adminEscapeJsId(templateId) + '\')" style="margin-top:10px;">' + t('adm_update_btn') + '</button> ' +
        '<button class="adm-btn" onclick="loadNpTemplates()">' + t('adm_np_cancel_btn') + '</button> ' +
        '<button class="adm-btn adm-btn-red" onclick="deleteNpTemplate(\'' + adminEscapeJsId(templateId) + '\')">' + t('delete') + '</button>' +
        '</div>';
}

async function saveNpTemplate(templateId) {
    var payload = {
        key: document.getElementById('np-tpl-key') ? document.getElementById('np-tpl-key').value : undefined,
        category: document.getElementById('np-tpl-category') ? document.getElementById('np-tpl-category').value : 'system',
        priority: document.getElementById('np-tpl-priority') ? document.getElementById('np-tpl-priority').value : 'medium',
        channel: document.getElementById('np-tpl-channel') ? document.getElementById('np-tpl-channel').value : 'both',
        title: document.getElementById('np-tpl-title') ? document.getElementById('np-tpl-title').value : '',
        message: document.getElementById('np-tpl-message') ? document.getElementById('np-tpl-message').value : '',
        is_active: document.getElementById('np-tpl-active') ? document.getElementById('np-tpl-active').value === 'true' : true,
    };
    // Remove undefined fields
    Object.keys(payload).forEach(function (k) { if (payload[k] === undefined) delete payload[k]; });
    try {
        var url = '/api/admin/notifications/templates';
        var method = 'POST';
        if (templateId) { url = '/api/admin/notifications/templates/' + encodeURIComponent(templateId); method = 'PUT'; }
        var data = await adminApiFetch(url, { method: method, body: JSON.stringify(payload) });
        if (data && data.status === 'success') { adminToast(t('adm_np_template_saved'), 'success'); loadNpTemplates(); }
        else { adminToast(data?.message || t('adm_ads_save_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error('saveNpTemplate:', e); }
}

async function deleteNpTemplate(templateId) {
    if (!confirm(t('adm_np_delete_confirm'))) return;
    try {
        var data = await adminApiFetch('/api/admin/notifications/templates/' + encodeURIComponent(templateId), { method: 'DELETE' });
        if (data && data.status === 'success') { adminToast(t('adm_np_template_deleted'), 'success'); loadNpTemplates(); }
        else { adminToast(data?.message || t('adm_np_template_delete_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error('deleteNpTemplate:', e); }
}
window.showNpTemplateForm = showNpTemplateForm;
window.editNpTemplate = editNpTemplate;
window.saveNpTemplate = saveNpTemplate;
window.deleteNpTemplate = deleteNpTemplate;

async function loadNpAnalytics() {
    const section = document.getElementById('np-analytics-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/notifications/analytics?range=30d');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.analytics) {
            const a = data.analytics;
            const catRows = (a.by_category || []).map(function (c) { return '<tr><td>' + adminEscapeHtml(c.category) + '</td><td>' + adminFormatNumber(c.count) + '</td></tr>'; }).join('');
            const priRows = (a.by_priority || []).map(function (p) { return '<tr><td>' + adminEscapeHtml(p.priority) + '</td><td>' + adminFormatNumber(p.count) + '</td></tr>'; }).join('');
            section.innerHTML = `
                <div class="rc-overview-grid">
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.total_sent)}</div><div class="rc-stat-lbl">${t('adm_np_analytics_total_30d')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.total_unread)}</div><div class="rc-stat-lbl">${t('adm_np_unread')}</div></div>
                    <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(a.today_count)}</div><div class="rc-stat-lbl">${t('adm_np_today_label')}</div></div>
                </div>
                <div class="rc-card" style="margin-top:16px;">
                    <h4 class="rc-card-title">${t('adm_np_analytics_by_category')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_np_th_category')}</th><th>${t('adm_np_analytics_th_count')}</th></tr></thead><tbody>${catRows || '<tr><td colspan="2" class="admin-empty">' + t('adm_rc_no_data') + '</td></tr>'}</tbody></table></div>
                </div>
                <div class="rc-card" style="margin-top:16px;">
                    <h4 class="rc-card-title">${t('adm_np_analytics_by_priority')}</h4>
                    <div class="adm-table-wrap"><table class="adm-table"><thead><tr><th>${t('adm_np_th_priority')}</th><th>${t('adm_np_analytics_th_count')}</th></tr></thead><tbody>${priRows || '<tr><td colspan="2" class="admin-empty">' + t('adm_rc_no_data') + '</td></tr>'}</tbody></table></div>
                </div>
            `;
        }
    } catch (e) { section.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadNpAnalytics = loadNpAnalytics;

// ════════════════════════════════════════════════════════════════════
// ALERT ECONOMY — Admin alert management (quota, config, dashboard)
// ════════════════════════════════════════════════════════════════════

async function loadAlertEconomyDashboard() {
    const grid = document.getElementById('ae-dashboard-grid');
    if (!grid) return;
    grid.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/alert-economy/dashboard');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && data.dashboard) {
            const d = data.dashboard;
            const svcHtml = (d.services || []).map(function (s) {
                return '<div class="rc-stat-card"><div class="rc-stat-val">' + (s.is_enabled ? t('adm_ae_active_status') : t('adm_ae_inactive_status')) + '</div><div class="rc-stat-lbl">' + t('adm_ae_service_label', { type: adminEscapeHtml(s.alert_type), free: s.free_per_day, cost: s.cost_per_extra }) + '</div></div>';
            }).join('');
            grid.innerHTML = `
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(d.active_alerts)}</div><div class="rc-stat-lbl">${t('adm_ae_active_alerts')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(d.triggered_today)}</div><div class="rc-stat-lbl">${t('adm_ae_triggered_today')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(d.quota_used_today)}</div><div class="rc-stat-lbl">${t('adm_ae_quota_used')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(d.paid_alerts_today)}</div><div class="rc-stat-lbl">${t('adm_ae_paid_alerts')}</div></div>
                <div class="rc-stat-card"><div class="rc-stat-val">${adminFormatNumber(d.ab_spent_today)} AB</div><div class="rc-stat-lbl">${t('adm_ae_ab_spent')}</div></div>
                ${svcHtml}
            `;
        } else { grid.innerHTML = '<div class="admin-empty">' + t('adm_empty') + '</div>'; }
    } catch (e) { grid.innerHTML = '<div class="admin-empty">' + t('adm_rc_error') + '</div>'; console.error(e); }
}
window.loadAlertEconomyDashboard = loadAlertEconomyDashboard;

async function loadAlertEconomyConfigs() {
    const section = document.getElementById('ae-configs-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty">' + t('adm_loading') + '</div>';
    const token = _adminLoadToken;
    try {
        const data = await adminApiFetch('/api/admin/alert-economy/configs');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.configs)) {
            // PHASE 5: Full config UI — each alert type has a card with toggle + inputs
            const labels = {
                price_alert: t('adm_ae_price_alert'),
                calendar_alert: t('adm_ae_calendar_alert'),
                breaking_news: t('adm_ae_breaking_news'),
            };
            const cards = data.configs.map(function (c) {
                const label = labels[c.alert_type] || c.alert_type;
                const enabledChecked = c.is_enabled ? 'checked' : '';
                return '<div class="rc-config-card" style="padding:16px;border-radius:14px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.06);">' +
                    '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">' +
                        '<div style="font-weight:700;font-size:14px;">' + adminEscapeHtml(label) + '</div>' +
                        '<label class="adm-switch" style="position:relative;display:inline-block;width:44px;height:24px;">' +
                            '<input type="checkbox" id="ae-cfg-enabled-' + adminEscapeHtml(c.alert_type) + '" ' + enabledChecked + ' style="opacity:0;width:0;height:0;">' +
                            '<span class="adm-slider" style="position:absolute;cursor:pointer;top:0;left:0;right:0;bottom:0;background:' + (c.is_enabled ? '#22c55e' : '#475569') + ';border-radius:24px;transition:0.3s;">' +
                                '<span style="position:absolute;height:18px;width:18px;left:3px;top:3px;background:white;border-radius:50%;transition:0.3s;' + (c.is_enabled ? 'transform:translateX(20px);' : '') + '"></span>' +
                            '</span>' +
                        '</label>' +
                    '</div>' +
                    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">' +
                        '<div><label style="font-size:12px;color:#94a3b8;display:block;margin-bottom:4px;">' + t('adm_ae_free_per_day') + '</label>' +
                            '<input type="number" id="ae-cfg-free-' + adminEscapeHtml(c.alert_type) + '" value="' + c.free_per_day + '" min="0" class="adm-input" style="padding:8px;border-radius:8px;">' +
                        '</div>' +
                        '<div><label style="font-size:12px;color:#94a3b8;display:block;margin-bottom:4px;">' + t('adm_ae_cost_extra') + '</label>' +
                            '<input type="number" id="ae-cfg-cost-' + adminEscapeHtml(c.alert_type) + '" value="' + c.cost_per_extra + '" min="0" class="adm-input" style="padding:8px;border-radius:8px;">' +
                        '</div>' +
                    '</div>' +
                    '<button class="adm-btn adm-btn-primary" onclick="saveAlertConfig(\'' + adminEscapeHtml(c.alert_type) + '\')" style="margin-top:12px;padding:8px 20px;font-size:12px;">' + t('adm_rc_save_btn_short') + '</button>' +
                '</div>';
            }).join('');
            section.innerHTML = '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px;">' + (cards || '<div class="admin-empty">' + t('adm_rc_no_data') + '</div>') + '</div>';
        }
    } catch (e) { section.innerHTML = adminErrorState(t('adm_rc_load_error'), 'loadAlertEconomyConfigs'); console.error(e); }
}
window.loadAlertEconomyConfigs = loadAlertEconomyConfigs;

async function saveAlertConfig(alertType) {
    const isEnabled = document.getElementById('ae-cfg-enabled-' + alertType)?.checked;
    const freePerDay = Number(document.getElementById('ae-cfg-free-' + alertType)?.value || 0);
    const costPerExtra = Number(document.getElementById('ae-cfg-cost-' + alertType)?.value || 0);
    try {
        const data = await adminApiFetch('/api/admin/alert-economy/configs/' + encodeURIComponent(alertType), {
            method: 'PUT',
            body: JSON.stringify({
                is_enabled: isEnabled,
                free_per_day: freePerDay,
                cost_per_extra: costPerExtra,
            }),
        });
        if (data && data.status === 'success') { adminToast(t('adm_rc_saved'), 'success'); loadAlertEconomyConfigs(); }
        else { adminToast(t('adm_rc_save_error'), 'error'); }
    } catch (e) { adminToast(t('adm_rc_error'), 'error'); console.error(e); }
}
window.saveAlertConfig = saveAlertConfig;

// ── Missing window exports for ticket admin functions ──
window.adminReplyTicket = adminReplyTicket;
window.adminSetTicketStatus = adminSetTicketStatus;
window.adminDeleteTicket = adminDeleteTicket;
window.toggleAdminTicketDetail = toggleAdminTicketDetail;

// ════════════════════════════════════════════════════════════════════
// ADVERTISEMENTS — Admin UI for Channel Join / Popup / Message campaigns
// Backend: src/controllers/advertisements.js + src/repositories/advertisements.js
// Three sub-tabs (channels / popups / messages) follow the reward-center
// and notification-center pattern (.rc-tabs + .rc-tab-content).
// ════════════════════════════════════════════════════════════════════

var _adsCurrentTab = 'channels';
var _adsChannelCache = [];
var _adsPopupCache = [];
var _adsMessageCache = [];
// ISSUE 1 (ad delete delay) FIX: per-entity Sets of recently-deleted IDs. Each
// load function (loadAdChannels/loadAdPopups/loadAdMessages) filters these out
// of the GET response so a stale Hyperdrive-cached SELECT (default 60s TTL,
// binding f4b69c06c1e84d98b7c4b5720efe4b41) cannot re-introduce an item the
// admin just successfully deleted. Mirrors the proven _recentlyDeletedTicketIds
// pattern in app.js. TTL: 90s (>60s cache window). IDs are namespaced per
// entity because ad_channels/ad_popups/ad_messages have separate ID spaces.
var _recentlyDeletedAdChannelIds = new Set();
var _recentlyDeletedAdPopupIds = new Set();
var _recentlyDeletedAdMessageIds = new Set();

// ════════════════════════════════════════════════════════════════════
// PHASE 3 — SVG icon set for Advertisement Admin UI.
// Uses the SAME icon style as the rest of the admin panel:
//   viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
//   stroke-linecap="round" stroke-linejoin="round"
// No icon library added — pure inline SVG, consistent with sidebar nav
// and ticket buttons. Icons sized via CSS (.adm-btn svg, .rc-tab svg).
// ════════════════════════════════════════════════════════════════════
var _ADS_ICONS = {
    megaphone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/><path d="M3 11v3a2 2 0 0 0 2 2h1v-7H5a2 2 0 0 0-2 2z"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    layout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>',
    mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>',
    upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    smartphone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg>',
    alertCircle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
};

// Helper: render an icon by key with optional CSS class.
function _adsIcon(key, className) {
    var svg = _ADS_ICONS[key] || '';
    if (className && svg) {
        return svg.replace('<svg ', '<svg class="' + className + '" ');
    }
    return svg;
}

// Helper: icon + label span (for buttons / tabs).
function _adsIconLabel(iconKey, label) {
    return '<span class="adm-icon-wrap">' + _adsIcon(iconKey, 'adm-btn-icon') + '</span><span>' + adminEscapeHtml(label) + '</span>';
}

// ════════════════════════════════════════════════════════════════════
// PHASE 5 — Premium empty + error states with SVG icons + CTA.
// Replaces the old plain "کانالی موجود نیست" / "خطا در بارگذاری" text.
// ════════════════════════════════════════════════════════════════════
function _adsEmptyState(iconKey, message, ctaFn, ctaLabel) {
    var cta = (ctaFn && ctaLabel)
        ? '<button class="adm-btn adm-btn-primary ads-empty-cta" onclick="' + adminEscapeHtml(ctaFn) + '">' + _adsIcon('plus', 'adm-btn-icon') + adminEscapeHtml(ctaLabel) + '</button>'
        : '';
    return '<div class="ads-empty-state">' +
        '<div class="ads-empty-icon">' + _adsIcon(iconKey || 'inbox', 'ads-empty-svg') + '</div>' +
        '<div class="ads-empty-text">' + adminEscapeHtml(message || t('adm_ads_no_data')) + '</div>' +
        cta +
    '</div>';
}

function _adsErrorState(message, retryFn) {
    return '<div class="ads-error-state">' +
        '<div class="ads-error-icon">' + _adsIcon('alertCircle', 'ads-error-svg') + '</div>' +
        '<div class="ads-error-text">' + adminEscapeHtml(message || t('adm_ads_load_error')) + '</div>' +
        '<button class="adm-btn ads-retry-btn" onclick="' + adminEscapeHtml(retryFn) + '()">' + _adsIcon('refresh', 'adm-btn-icon') + t('adm_ads_retry_btn') + '</button>' +
    '</div>';
}

// ════════════════════════════════════════════════════════════════════
// PHASE 2 UI FIX — Compact card-based layout for advertisement items.
// Replaces the old table layout (status badge in own column, text falling
// below each other, excessive whitespace, no hierarchy).
//
// Card structure:
//   ┌───────────────────────────────────────────────────────┐
//   │ [icon] Title                    [STATUS BADGE]         │  ← header
//   │ @username · destination · cooldown                    │  ← meta
//   │ ───────────────────────────────────────────────────── │  ← divider
//   │ [Edit] [Send] [Status▾] [Delete]                      │  ← actions
//   └───────────────────────────────────────────────────────┘
//
// CSS classes: .ads-item-card, .ads-item-head, .ads-item-title,
// .ads-item-meta, .ads-item-divider, .ads-item-actions
// ════════════════════════════════════════════════════════════════════
function _adsItemCard(opts) {
    // opts: { icon, title, titleIcon, statusBadge, metaParts (array), actions (html), thumbnail }
    var metaHtml = (opts.metaParts && opts.metaParts.filter(Boolean).length > 0)
        ? '<div class="ads-item-meta">' + opts.metaParts.filter(Boolean).join(' <span class="ads-meta-sep">·</span> ') + '</div>'
        : '';
    // SEC-01b FIX (Phase 4): thumbnail is a stored ad image_url rendered in a
    // double-quoted src attribute. adminEscapeHtml (text-node serialization)
    // leaves quotes raw, so a quote-bearing URL that passes isValidImageUrl
    // (quotes are legal URL characters) breaks out of the attribute and
    // injects event handlers. adminEscapeAttr is the attribute-context escaper.
    var thumbHtml = opts.thumbnail
        ? '<img class="ads-item-thumb" src="' + adminEscapeAttr(opts.thumbnail) + '" alt="">'
        : '';
    var iconHtml = opts.titleIcon
        ? '<span class="ads-item-icon">' + _adsIcon(opts.titleIcon, 'ads-item-svg') + '</span>'
        : '';
    return '<div class="ads-item-card">' +
        '<div class="ads-item-head">' +
            '<div class="ads-item-title-wrap">' +
                thumbHtml + iconHtml +
                '<div class="ads-item-title-group">' +
                    '<div class="ads-item-title">' + (opts.title || '—') + '</div>' +
                    (opts.subtitle ? '<div class="ads-item-subtitle">' + opts.subtitle + '</div>' : '') +
                '</div>' +
            '</div>' +
            (opts.statusBadge ? '<div class="ads-item-status">' + opts.statusBadge + '</div>' : '') +
        '</div>' +
        metaHtml +
        (opts.actions ? '<div class="ads-item-divider"></div><div class="ads-item-actions">' + opts.actions + '</div>' : '') +
    '</div>';
}

// Build a compact status dropdown styled as a small pill button (not a raw select)
function _adsStatusPill(setterFnName, id, currentStatus) {
    var meta = _adStatusMeta(currentStatus);
    var opts = [
        { value: 'draft', label: t('adm_status_draft') },
        { value: 'active', label: t('adm_status_active') },
        { value: 'paused', label: t('adm_status_paused') },
        { value: 'archived', label: t('adm_status_archived') },
    ];
    var html = '<select class="ads-status-pill ads-status-' + meta.color + '" onchange="' + adminEscapeHtml(setterFnName) +
        '(\'' + adminEscapeJsId(String(id)) + '\', this.value)" title="' + t('adm_change_status') + '">';
    opts.forEach(function (o) {
        html += '<option value="' + adminEscapeHtml(o.value) + '"' + (currentStatus === o.value ? ' selected' : '') + '>' + adminEscapeHtml(o.label) + '</option>';
    });
    html += '</select>';
    return html;
}

// FIX (audit H3): Submit button loading state to prevent double-clicks.
// Disables the button + shows "..." text during the API call. Re-enables on
// completion (success or error). Used by saveAdChannel/saveAdPopup/saveAdMessage.
function _adsSetBtnLoading(btnSelector, loading, loadingText) {
    var btn = document.querySelector(btnSelector);
    if (!btn) return;
    if (loading) {
        if (!btn.dataset._origText) btn.dataset._origText = btn.textContent;
        btn.disabled = true;
        btn.style.opacity = '0.65';
        btn.style.pointerEvents = 'none';
        btn.textContent = loadingText || '...';
    } else {
        btn.disabled = false;
        btn.style.opacity = '';
        btn.style.pointerEvents = '';
        if (btn.dataset._origText) btn.textContent = btn.dataset._origText;
    }
}

// Persian labels + color classes for campaign statuses
// FIX (audit H2): archived and draft were both 'gray' — visually indistinguishable.
// Now archived uses a distinct dark-gray with strikethrough styling (see CSS).
function _adStatusMeta(status) {
    switch (status) {
        case 'active':   return { label: t('adm_status_active'),    color: 'green' };
        case 'paused':   return { label: t('adm_status_paused'),   color: 'orange' };
        case 'archived': return { label: t('adm_status_archived'), color: 'gray-dark' };
        case 'draft': default: return { label: t('adm_status_draft'), color: 'gray' };
    }
}

function _adStatusBadge(status) {
    var meta = _adStatusMeta(status);
    return '<span class="admin-badge admin-badge-' + meta.color + '">' + adminEscapeHtml(meta.label) + '</span>';
}

// Build a small inline status dropdown for a campaign row
function _adStatusSelect(setterFnName, id, currentStatus) {
    var opts = [
        { value: 'draft', label: t('adm_status_draft') },
        { value: 'active', label: t('adm_status_active') },
        { value: 'paused', label: t('adm_status_paused') },
        { value: 'archived', label: t('adm_status_archived') },
    ];
    var html = '<select class="adm-input adm-input-sm" onchange="' + adminEscapeHtml(setterFnName) +
        '(\'' + adminEscapeJsId(String(id)) + '\', this.value)" style="padding:5px 8px;font-size:11px;min-width:96px;">';
    opts.forEach(function (o) {
        html += '<option value="' + adminEscapeHtml(o.value) + '"' + (currentStatus === o.value ? ' selected' : '') + '>' + adminEscapeHtml(o.label) + '</option>';
    });
    html += '</select>';
    return html;
}

// Persian labels + color classes for destinations (mini_app/telegram/both)
function _adsDestinationMeta(dest) {
    switch (dest) {
        case 'mini_app': return { iconKey: 'smartphone', label: t('adm_channel_mini_app'), color: 'blue' };
        case 'telegram': return { iconKey: 'send', label: t('adm_channel_telegram'), color: 'blue' };
        case 'both': default: return { iconKey: 'both', label: t('adm_channel_both'), color: 'blue' };
    }
}

// Persian labels + color classes for target audience (free/premium/all)
// FIX (audit H1): colors now match spec — free=blue, premium=amber/gold (using
// the existing 'orange' badge which is the amber accent), all=gray.
function _adsAudienceMeta(aud) {
    switch (aud) {
        case 'free':    return { label: t('adm_audience_free'),  color: 'blue' };
        case 'premium': return { label: t('adm_audience_premium'),    color: 'orange' };
        case 'all': default: return { label: t('adm_audience_all'), color: 'gray' };
    }
}

// ─── Tab Switcher ────────────────────────────────────────────

function switchAdsTab(tab, btn) {
    _adsCurrentTab = tab;
    document.querySelectorAll('#ads-tabs .rc-tab').forEach(function (t) { t.classList.remove('active'); });
    if (btn) btn.classList.add('active');
    else {
        var target = document.querySelector('#ads-tabs .rc-tab[data-ads-tab="' + tab + '"]');
        if (target) target.classList.add('active');
    }
    document.querySelectorAll('#admin-section-advertisements .rc-tab-content').forEach(function (c) { c.style.display = 'none'; });
    var active = document.getElementById('ads-tab-' + tab);
    if (active) active.style.display = '';
    switch (tab) {
        case 'channels': loadAdChannels(); break;
        case 'popups':   loadAdPopups();   break;
        case 'messages': loadAdMessages(); break;
    }
}
window.switchAdsTab = switchAdsTab;

// Entry point — called when the parent "advertisements" nav item is clicked.
function loadAdvertisementsOverview() {
    switchAdsTab('channels', null);
}
window.loadAdvertisementsOverview = loadAdvertisementsOverview;

// ─── Shared Image Upload Widget ──────────────────────────────
// Converts a file → base64 data URI via FileReader.readAsDataURL,
// then POSTs to /api/admin/advertisements/upload-image and fills
// the target input with the returned URL. Shows a live preview.

async function uploadAdImage(file, targetInputId, previewImgId) {
    if (!file) return;
    if (file.size > 500 * 1024) {
        adminToast(t('adm_image_size_error'), 'error');
        return;
    }
    var allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];
    if (allowed.indexOf(file.type) === -1) {
        adminToast('فرمت تصویر پشتیبانی نمی‌شود (JPEG/PNG/WEBP/GIF/AVIF)', 'error');
        return;
    }
    var reader = new FileReader();
    reader.onload = async function (e) {
        var dataUri = e.target.result;
        // Show local preview immediately (before upload completes)
        var preview = document.getElementById(previewImgId);
        if (preview) {
            preview.src = dataUri;
            preview.style.display = 'block';
        }
        try {
            adminToast('در حال آپلود تصویر...', 'info');
            var data = await adminApiFetch('/api/admin/advertisements/upload-image', {
                method: 'POST',
                body: JSON.stringify({ data_uri: dataUri, content_type: file.type })
            });
            if (data && data.status === 'success' && data.url) {
                var input = document.getElementById(targetInputId);
                if (input) input.value = data.url;
                adminToast('تصویر آپلود شد', 'success');
            } else {
                adminToast((data && data.message) || 'خطا در آپلود تصویر', 'error');
            }
        } catch (err) {
            console.error('uploadAdImage:', err);
            adminToast('خطا در آپلود: ' + (err.message || ''), 'error');
        }
    };
    reader.onerror = function () {
        adminToast('خطا در خواندن فایل تصویر', 'error');
    };
    reader.readAsDataURL(file);
}
window.uploadAdImage = uploadAdImage;

// ════════════════════════════════════════════════════════════════════
// CHANNELS — /api/admin/advertisements/channels
// ════════════════════════════════════════════════════════════════════

async function loadAdChannels() {
    var section = document.getElementById('ads-channels-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty"><span class="ads-spinner"></span> در حال بارگذاری...</div>';
    var token = _adminLoadToken;
    try {
        var data = await adminApiFetch('/api/admin/advertisements/channels');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.channels)) {
            // ISSUE 1 FIX: filter out recently-deleted IDs so the refetch
            // (which may return stale Hyperdrive-cached data for up to 60s
            // after a DELETE) cannot re-introduce items the admin just
            // successfully deleted. Mirrors _recentlyDeletedTicketIds in app.js.
            var _channelsSrc = (_recentlyDeletedAdChannelIds.size > 0)
                ? data.channels.filter(function(c) { return !_recentlyDeletedAdChannelIds.has(String(c.id)); })
                : data.channels;
            _adsChannelCache = _channelsSrc;
            var cards = _channelsSrc.map(function (c) {
                var username = c.channel_username ? '@' + adminEscapeHtml(c.channel_username) : '—';
                var title = c.channel_title ? adminEscapeHtml(c.channel_title) : '—';
                var status = c.campaign_status || c.status || 'draft';
                var statusBadge = _adStatusBadge(status);
                var isActive = c.is_active ? '<span class="ads-meta-tag">نمایش: بله</span>' : '<span class="ads-meta-tag muted">نمایش: خیر</span>';
                var order = '<span class="ads-meta-tag">ترتیب: ' + adminFormatNumber(c.display_order || 0) + '</span>';
                var joinUrl = c.join_url ? '<span class="ads-meta-tag ltr">' + adminEscapeHtml(c.join_url) + '</span>' : '';
                var statusPill = _adsStatusPill('setAdChannelStatus', c.id, status);
                var actions =
                    '<button class="adm-btn-sm" onclick="showAdChannelForm(\'' + adminEscapeJsId(String(c.id)) + '\')">' + _adsIcon('edit', 'adm-btn-icon') + 'ویرایش</button>' +
                    statusPill +
                    '<button class="adm-btn-sm adm-btn-danger" onclick="deleteAdChannel(\'' + adminEscapeJsId(String(c.id)) + '\')">' + _adsIcon('trash', 'adm-btn-icon') + 'حذف</button>';
                return _adsItemCard({
                    titleIcon: 'link',
                    title: title,
                    subtitle: username,
                    statusBadge: statusBadge,
                    metaParts: [isActive, order, joinUrl],
                    actions: actions
                });
            }).join('');
            section.innerHTML =
                '<div class="ads-help-banner">' +
                    _adsIcon('info', 'ads-help-icon') +
                    '<span>این کانال‌ها به عنوان کانال‌های موردنیاز عضویت تنظیم می‌شوند. کاربر باید عضو همه کانال‌های فعال باشد.</span>' +
                '</div>' +
                '<div class="rc-card">' +
                    '<div class="ads-card-head-row">' +
                        '<h4 class="rc-card-title">' + _adsIcon('link', 'rc-card-icon') + 'کانال‌های عضویت</h4>' +
                        '<button class="adm-btn adm-btn-primary" onclick="showAdChannelForm(null)">' + _adsIcon('plus', 'adm-btn-icon') + 'افزودن کانال</button>' +
                    '</div>' +
                    '<div id="ads-channel-form" style="display:none;margin-bottom:14px;"></div>' +
                    '<div class="ads-item-list">' +
                        (cards || _adsEmptyState('link', 'هنوز کانالی اضافه نشده است', 'showAdChannelForm(null)', 'افزودن اولین کانال')) +
                    '</div>' +
                '</div>';
        } else {
            _adsChannelCache = [];
            section.innerHTML = _adsEmptyState('link', 'داده‌ای دریافت نشد', 'loadAdChannels', 'تلاش مجدد');
        }
    } catch (e) {
        _adsChannelCache = [];
        section.innerHTML = _adsErrorState('بارگذاری کانال‌ها انجام نشد', 'loadAdChannels');
        console.error('loadAdChannels:', e);
    }
}
window.loadAdChannels = loadAdChannels;

function showAdChannelForm(channelId) {
    var form = document.getElementById('ads-channel-form');
    if (!form) return;
    // Create mode (channelId is null/undefined)
    if (channelId === null || channelId === undefined) {
        form.style.display = form.style.display === 'none' ? '' : 'none';
        if (form.style.display === 'none') return;
        form.innerHTML =
            '<div class="rc-card" style="border-color:rgba(245,166,35,0.3);">' +
                '<h4 class="rc-card-title">' + _adsIcon('plus', 'rc-card-icon') + 'کانال جدید</h4>' +
                '<div class="rc-form-grid">' +
                    '<div class="rc-field"><label>یوزرنیم کانال (بدون @)</label><input type="text" id="ads-ch-username" placeholder="amirbtc"></div>' +
                    '<div class="rc-field"><label>عنوان کانال</label><input type="text" id="ads-ch-title" placeholder="کانال امیر بیت‌کوین"></div>' +
                    '<div class="rc-field"><label>لینک عضویت</label><input type="text" id="ads-ch-joinurl" placeholder="https://t.me/amirbtc" dir="ltr"></div>' +
                    '<div class="rc-field"><label>ترتیب نمایش</label><input type="number" id="ads-ch-order" value="0" min="0"></div>' +
                    '<div class="rc-field"><label>وضعیت کمپین</label><select id="ads-ch-status"><option value="draft">پیش‌نویس</option><option value="active" selected>فعال</option><option value="paused">متوقف</option><option value="archived">بایگانی</option></select></div>' +
                    '<div class="rc-field"><label>نمایش</label><label class="rc-toggle-row"><input type="checkbox" id="ads-ch-active" checked><span>فعال برای نمایش</span></label></div>' +
                '</div>' +
                '<button class="adm-btn adm-btn-primary" onclick="saveAdChannel(null)" style="margin-top:10px;">ایجاد کانال</button> ' +
                '<button class="adm-btn" onclick="document.getElementById(\'ads-channel-form\').style.display=\'none\'" style="margin-top:10px;">انصراف</button>' +
            '</div>';
        return;
    }
    // Edit mode — find in cache
    var ch = _adsChannelCache.find(function (c) { return String(c.id) === String(channelId); });
    if (!ch) { adminToast('کانال یافت نشد', 'error'); return; }
    var currentStatus = ch.campaign_status || ch.status || 'draft';
    form.style.display = '';
    form.innerHTML =
        '<div class="rc-card" style="border-color:rgba(245,166,35,0.3);">' +
            '<h4 class="rc-card-title">' + _adsIcon('pencil', 'rc-card-icon') + 'ویرایش کانال: @' + adminEscapeHtml(ch.channel_username || '') + '</h4>' +
            '<div class="rc-form-grid">' +
                '<div class="rc-field"><label>یوزرنیم کانال (بدون @)</label><input type="text" id="ads-ch-username" value="' + adminEscapeAttr(ch.channel_username || '') + '"></div>' +
                '<div class="rc-field"><label>عنوان کانال</label><input type="text" id="ads-ch-title" value="' + adminEscapeAttr(ch.channel_title || '') + '"></div>' +
                '<div class="rc-field"><label>لینک عضویت</label><input type="text" id="ads-ch-joinurl" value="' + adminEscapeAttr(ch.join_url || '') + '" dir="ltr"></div>' +
                '<div class="rc-field"><label>ترتیب نمایش</label><input type="number" id="ads-ch-order" value="' + adminFormatNumber(ch.display_order || 0) + '" min="0"></div>' +
                '<div class="rc-field"><label>وضعیت کمپین</label><select id="ads-ch-status">' +
                    '<option value="draft"' + (currentStatus === 'draft' ? ' selected' : '') + '>پیش‌نویس</option>' +
                    '<option value="active"' + (currentStatus === 'active' ? ' selected' : '') + '>فعال</option>' +
                    '<option value="paused"' + (currentStatus === 'paused' ? ' selected' : '') + '>متوقف</option>' +
                    '<option value="archived"' + (currentStatus === 'archived' ? ' selected' : '') + '>بایگانی</option>' +
                '</select></div>' +
                '<div class="rc-field"><label>نمایش</label><label class="rc-toggle-row"><input type="checkbox" id="ads-ch-active" ' + (ch.is_active ? 'checked' : '') + '><span>فعال برای نمایش</span></label></div>' +
            '</div>' +
            '<button class="adm-btn adm-btn-primary" onclick="saveAdChannel(\'' + adminEscapeJsId(String(channelId)) + '\')" style="margin-top:10px;">به‌روزرسانی</button> ' +
            '<button class="adm-btn" onclick="document.getElementById(\'ads-channel-form\').style.display=\'none\'" style="margin-top:10px;">انصراف</button>' +
        '</div>';
}
window.showAdChannelForm = showAdChannelForm;

async function saveAdChannel(channelId) {
    var joinUrl = (document.getElementById('ads-ch-joinurl') ? document.getElementById('ads-ch-joinurl').value : '').trim();
    if (joinUrl.indexOf('https://t.me/') !== 0) {
        adminToast('لینک عضویت باید با https://t.me/ شروع شود', 'error');
        return;
    }
    var payload = {
        channel_username: (document.getElementById('ads-ch-username') ? document.getElementById('ads-ch-username').value : '').trim().replace(/^@/, ''),
        channel_title:    (document.getElementById('ads-ch-title') ? document.getElementById('ads-ch-title').value : '').trim(),
        join_url:         joinUrl,
        display_order:    Number(document.getElementById('ads-ch-order') ? document.getElementById('ads-ch-order').value : 0) || 0,
        is_active:        document.getElementById('ads-ch-active') ? document.getElementById('ads-ch-active').checked : false,
        status:           document.getElementById('ads-ch-status') ? document.getElementById('ads-ch-status').value : 'draft',
    };
    // FIX (audit H3): Disable submit button during API call to prevent double-clicks
    _adsSetBtnLoading('#ads-channel-form .adm-btn-primary', true, 'در حال ذخیره...');
    try {
        var url = channelId
            ? '/api/admin/advertisements/channels/' + encodeURIComponent(channelId)
            : '/api/admin/advertisements/channels';
        var method = channelId ? 'PUT' : 'POST';
        var data = await adminApiFetch(url, { method: method, body: JSON.stringify(payload) });
        if (data && data.status === 'success') {
            adminToast(channelId ? 'کانال به‌روزرسانی شد' : 'کانال ایجاد شد', 'success');
            var form = document.getElementById('ads-channel-form');
            if (form) form.style.display = 'none';
            loadAdChannels();
        } else {
            adminToast((data && data.message) || 'خطا در ذخیره', 'error');
        }
    } catch (e) {
        console.error('saveAdChannel:', e);
        adminToast('خطا در ذخیره: ' + (e.message || ''), 'error');
    } finally {
        _adsSetBtnLoading('#ads-channel-form .adm-btn-primary', false);
    }
}
window.saveAdChannel = saveAdChannel;

async function deleteAdChannel(channelId) {
    if (!confirm('از حذف این کانال مطمئن هستید؟')) return;
    var delBtn = document.querySelector('button[onclick*="deleteAdChannel(\'' + channelId + '\')"]');
    var cardEl = delBtn ? delBtn.closest('.ads-item-card') : null;
    if (delBtn) { delBtn.disabled = true; }
    try {
        var data = await adminApiFetch('/api/admin/advertisements/channels/' + encodeURIComponent(channelId), { method: 'DELETE' });
        if (data && data.status === 'success') {
            adminToast('کانال حذف شد', 'success');
            if (cardEl && cardEl.parentNode) { cardEl.parentNode.removeChild(cardEl); }
            if (typeof _adsChannelCache !== 'undefined' && Array.isArray(_adsChannelCache)) {
                _adsChannelCache = _adsChannelCache.filter(function(c) { return String(c.id) !== String(channelId); });
            }
            // Track the deleted ID so the loadAdChannels() refetch filters it
            // out from stale Hyperdrive-cached SELECT results (60s TTL).
            var _delChId = String(channelId);
            _recentlyDeletedAdChannelIds.add(_delChId);
            setTimeout(function() { _recentlyDeletedAdChannelIds.delete(_delChId); }, 90000);
            loadAdChannels().catch(function() {});
        } else {
            adminToast((data && data.message) || 'خطا در حذف', 'error');
            if (delBtn) { delBtn.disabled = false; }
        }
    } catch (e) {
        console.error('deleteAdChannel:', e);
        adminToast('خطا در حذف', 'error');
        if (delBtn) { delBtn.disabled = false; }
    }
}
window.deleteAdChannel = deleteAdChannel;

async function setAdChannelStatus(channelId, status) {
    try {
        var data = await adminApiFetch('/api/admin/advertisements/channels/' + encodeURIComponent(channelId) + '/status', {
            method: 'POST',
            body: JSON.stringify({ status: status })
        });
        if (data && data.status === 'success') {
            adminToast('وضعیت تغییر کرد', 'success');
            loadAdChannels();
        } else {
            adminToast((data && data.message) || 'خطا در تغییر وضعیت', 'error');
        }
    } catch (e) {
        console.error('setAdChannelStatus:', e);
        adminToast('خطا در تغییر وضعیت', 'error');
    }
}
window.setAdChannelStatus = setAdChannelStatus;

// ════════════════════════════════════════════════════════════════════
// POPUPS — /api/admin/advertisements/popups
// ════════════════════════════════════════════════════════════════════

async function loadAdPopups() {
    var section = document.getElementById('ads-popups-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty"><span class="ads-spinner"></span> در حال بارگذاری...</div>';
    var token = _adminLoadToken;
    try {
        var data = await adminApiFetch('/api/admin/advertisements/popups');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.popups)) {
            // ISSUE 1 FIX: filter out recently-deleted popup IDs so the
            // refetch cannot re-introduce them from stale Hyperdrive cache.
            var _popupsSrc = (_recentlyDeletedAdPopupIds.size > 0)
                ? data.popups.filter(function(p) { return !_recentlyDeletedAdPopupIds.has(String(p.id)); })
                : data.popups;
            _adsPopupCache = _popupsSrc;
            var cards = _popupsSrc.map(function (p) {
                var title = p.title ? adminEscapeHtml(p.title) : '—';
                var status = p.campaign_status || p.status || 'draft';
                var statusBadge = _adStatusBadge(status);
                var cooldown = p.cooldown_seconds ? _formatCooldownHuman(p.cooldown_seconds) : '—';
                var updated = p.updated_at ? adminFormatDate(p.updated_at) : '—';
                var statusPill = _adsStatusPill('setAdPopupStatus', p.id, status);
                var cooldownTag = '<span class="ads-meta-tag">کوئل‌داون: ' + adminEscapeHtml(cooldown) + '</span>';
                var updatedTag = '<span class="ads-meta-tag muted">آخرین تغییر: ' + adminEscapeHtml(updated) + '</span>';
                var idTag = '<span class="ads-meta-tag muted ltr">#' + adminEscapeHtml(p.id) + '</span>';
                var actions =
                    '<button class="adm-btn-sm" onclick="showAdPopupForm(\'' + adminEscapeJsId(String(p.id)) + '\')">' + _adsIcon('edit', 'adm-btn-icon') + 'ویرایش</button>' +
                    statusPill +
                    '<button class="adm-btn-sm adm-btn-danger" onclick="deleteAdPopup(\'' + adminEscapeJsId(String(p.id)) + '\')">' + _adsIcon('trash', 'adm-btn-icon') + 'حذف</button>';
                return _adsItemCard({
                    titleIcon: 'layout',
                    title: title,
                    subtitle: idTag,
                    statusBadge: statusBadge,
                    thumbnail: p.image_url || null,
                    metaParts: [cooldownTag, updatedTag],
                    actions: actions
                });
            }).join('');
            section.innerHTML =
                '<div class="ads-help-banner">' +
                    _adsIcon('info', 'ads-help-icon') +
                    '<span>قالب پاپ‌آپ ثابت است: تصویر ← عنوان ← متن ← دکمه. فقط محتوا قابل تغییر است. کوئل‌داون به معنای مدت زمانی است که پس از نمایش پاپ‌آپ به یک کاربر، تا آن مدت دوباره نمایش داده نمی‌شود.</span>' +
                '</div>' +
                '<div class="rc-card">' +
                    '<div class="ads-card-head-row">' +
                        '<h4 class="rc-card-title">' + _adsIcon('layout', 'rc-card-icon') + 'پاپ‌آپ مینی‌اپ</h4>' +
                        '<button class="adm-btn adm-btn-primary" onclick="showAdPopupForm(null)">' + _adsIcon('plus', 'adm-btn-icon') + 'افزودن پاپ‌آپ</button>' +
                    '</div>' +
                    '<div id="ads-popup-form" style="display:none;margin-bottom:14px;"></div>' +
                    '<div class="ads-item-list">' +
                        (cards || _adsEmptyState('layout', 'هنوز پاپ‌آپی ساخته نشده است', 'showAdPopupForm(null)', 'افزودن اولین پاپ‌آپ')) +
                    '</div>' +
                '</div>';
        } else {
            _adsPopupCache = [];
            section.innerHTML = _adsEmptyState('layout', 'داده‌ای دریافت نشد', 'loadAdPopups', 'تلاش مجدد');
        }
    } catch (e) {
        _adsPopupCache = [];
        section.innerHTML = _adsErrorState('بارگذاری پاپ‌آپ‌ها انجام نشد', 'loadAdPopups');
        console.error('loadAdPopups:', e);
    }
}
window.loadAdPopups = loadAdPopups;

function _adsPopupFormHtml(p) {
    // p === null → create mode; otherwise edit existing popup
    var isEdit = (p !== null && p !== undefined);
    var currentStatus = isEdit ? (p.campaign_status || p.status || 'draft') : 'active';
    var headTitle = isEdit ? ('ویرایش پاپ‌آپ: ' + adminEscapeHtml(p.title || '')) : 'پاپ‌آپ جدید';
    var saveArg = isEdit ? ('\'' + adminEscapeJsId(String(p.id)) + '\'') : 'null';
    var saveLabel = isEdit ? 'به‌روزرسانی' : 'ایجاد پاپ‌آپ';
    // SEC-01 FIX: attribute-context escaper — these values feed double-quoted
    // value="…" / src="…" attributes (and textarea bodies) below.
    var titleVal   = isEdit ? adminEscapeAttr(p.title || '') : '';
    var bodyVal    = isEdit ? adminEscapeAttr(p.body_text || '') : '';
    var btnLabel   = isEdit ? adminEscapeAttr(p.button_label || '') : '';
    var btnUrl     = isEdit ? adminEscapeAttr(p.button_url || '') : '';
    var orderVal   = isEdit ? adminFormatNumber(p.display_order || 0) : '0';
    var cooldown   = isEdit ? (p.cooldown_seconds || 86400) : 86400;
    var cooldownOpts = '<option value="3600">۱ ساعت</option><option value="21600">۶ ساعت</option><option value="43200">۱۲ ساعت</option><option value="86400">۲۴ ساعت</option><option value="151200">۴۲ ساعت</option><option value="259200">۷۲ ساعت</option><option value="604800">هفتگی</option><option value="custom">سفارشی</option>';
    var cooldownMatch = false;
    var cooldownOptsHtml = cooldownOpts.replace(/value="(\d+)"/g, function(m, val) {
        if (Number(val) === Number(cooldown)) { cooldownMatch = true; return m + ' selected'; }
        return m;
    });
    if (!cooldownMatch && cooldown > 0) {
        cooldownOptsHtml = '<option value="' + cooldown + '" selected>' + _formatCooldownHuman(cooldown) + '</option>' + cooldownOptsHtml;
    }
    var activeChk  = isEdit ? (p.is_active ? 'checked' : '') : 'checked';
    var imgUrl     = isEdit ? (p.image_url || '') : '';
    // Image preview — show if URL exists
    var previewInit = imgUrl
        ? '<img id="ads-pp-preview" class="ads-img-preview" src="' + adminEscapeAttr(imgUrl) + '" alt="preview">'
        : '<img id="ads-pp-preview" class="ads-img-preview" style="display:none;" alt="preview">';
    return '<div class="rc-card" style="border-color:rgba(245,166,35,0.3);">' +
        '<h4 class="rc-card-title">' + headTitle + '</h4>' +
        '<div class="rc-form-grid">' +
            '<div class="rc-field" style="grid-column:1/-1;"><label>عنوان</label><input type="text" id="ads-pp-title" value="' + titleVal + '" placeholder="عنوان پاپ‌آپ"></div>' +
            '<div class="rc-field" style="grid-column:1/-1;"><label>متن پیام</label><textarea id="ads-pp-body" rows="4" placeholder="متن پیام پاپ‌آپ...">' + bodyVal + '</textarea></div>' +
            '<div class="rc-field"><label>متن دکمه</label><input type="text" id="ads-pp-btnlabel" value="' + btnLabel + '" placeholder="مشاهده"></div>' +
            '<div class="rc-field"><label>لینک دکمه</label><input type="text" id="ads-pp-btnurl" value="' + btnUrl + '" placeholder="https://..." dir="ltr"></div>' +
            '<div class="rc-field"><label>ترتیب نمایش</label><input type="number" id="ads-pp-order" value="' + orderVal + '" min="0"></div>' +
            '<div class="rc-field"><label>کوئل‌داون</label><select id="ads-pp-cooldown" onchange="document.getElementById(\'ads-pp-cooldown-custom\').style.display = this.value === \'custom\' ? \'\' : \'none\'">' + cooldownOptsHtml + '</select><input type="number" id="ads-pp-cooldown-custom" style="display:none;" placeholder="ثانیه" min="60"></div>' +
            '<div class="rc-field"><label>وضعیت کمپین</label><select id="ads-pp-status">' +
                '<option value="draft"' + (currentStatus === 'draft' ? ' selected' : '') + '>پیش‌نویس</option>' +
                '<option value="active"' + (currentStatus === 'active' ? ' selected' : '') + '>فعال</option>' +
                '<option value="paused"' + (currentStatus === 'paused' ? ' selected' : '') + '>متوقف</option>' +
                '<option value="archived"' + (currentStatus === 'archived' ? ' selected' : '') + '>بایگانی</option>' +
            '</select></div>' +
            '<div class="rc-field"><label>نمایش</label><label class="rc-toggle-row"><input type="checkbox" id="ads-pp-active" ' + activeChk + '><span>فعال برای نمایش</span></label></div>' +
            '<div class="rc-field" style="grid-column:1/-1;"><label>تصویر</label>' +
                '<input type="text" id="ads-pp-imgurl" value="' + adminEscapeAttr(imgUrl) + '" placeholder="https://..." dir="ltr" style="margin-bottom:8px;">' +
                '<label class="ads-img-upload-btn"><input type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" ' +
                    'onchange="uploadAdImage(this.files[0], \'ads-pp-imgurl\', \'ads-pp-preview\')" style="display:none;"><span>' + _adsIcon('upload', 'adm-btn-icon') + 'انتخاب تصویر</span></label> ' +
                previewInit +
                '<div class="ads-img-hint">می‌توانید یک URL تصویر https وارد کنید یا تصویر را آپلود کنید (حداکثر ۵۰۰KB).</div>' +
            '</div>' +
        '</div>' +
        '<button class="adm-btn adm-btn-primary" onclick="saveAdPopup(' + saveArg + ')" style="margin-top:10px;">' + saveLabel + '</button> ' +
        '<button class="adm-btn" onclick="document.getElementById(\'ads-popup-form\').style.display=\'none\'" style="margin-top:10px;">انصراف</button>' +
    '</div>';
}

function showAdPopupForm(popupId) {
    var form = document.getElementById('ads-popup-form');
    if (!form) return;
    if (popupId === null || popupId === undefined) {
        form.style.display = form.style.display === 'none' ? '' : 'none';
        if (form.style.display === 'none') return;
        form.innerHTML = _adsPopupFormHtml(null);
        return;
    }
    var pp = _adsPopupCache.find(function (c) { return String(c.id) === String(popupId); });
    if (!pp) { adminToast('پاپ‌آپ یافت نشد', 'error'); return; }
    form.style.display = '';
    form.innerHTML = _adsPopupFormHtml(pp);
}
window.showAdPopupForm = showAdPopupForm;

async function saveAdPopup(popupId) {
    var payload = {
        title:            (document.getElementById('ads-pp-title') ? document.getElementById('ads-pp-title').value : '').trim(),
        body_text:        (document.getElementById('ads-pp-body') ? document.getElementById('ads-pp-body').value : '').trim(),
        button_label:     (document.getElementById('ads-pp-btnlabel') ? document.getElementById('ads-pp-btnlabel').value : '').trim(),
        button_url:       (document.getElementById('ads-pp-btnurl') ? document.getElementById('ads-pp-btnurl').value : '').trim(),
        image_url:        (document.getElementById('ads-pp-imgurl') ? document.getElementById('ads-pp-imgurl').value : '').trim(),
        display_order:    Number(document.getElementById('ads-pp-order') ? document.getElementById('ads-pp-order').value : 0) || 0,
        cooldown_seconds: (() => {
            const sel = document.getElementById('ads-pp-cooldown')?.value || '86400';
            if (sel === 'custom') return Number(document.getElementById('ads-pp-cooldown-custom')?.value || 86400);
            return Number(sel);
        })(),
        is_active:        document.getElementById('ads-pp-active') ? document.getElementById('ads-pp-active').checked : false,
        status:           document.getElementById('ads-pp-status') ? document.getElementById('ads-pp-status').value : 'draft',
    };
    if (!payload.title) { adminToast('عنوان پاپ‌آپ الزامی است', 'error'); return; }
    _adsSetBtnLoading('#ads-popup-form .adm-btn-primary', true, 'در حال ذخیره...');
    try {
        var url = popupId
            ? '/api/admin/advertisements/popups/' + encodeURIComponent(popupId)
            : '/api/admin/advertisements/popups';
        var method = popupId ? 'PUT' : 'POST';
        var data = await adminApiFetch(url, { method: method, body: JSON.stringify(payload) });
        if (data && data.status === 'success') {
            adminToast(popupId ? 'پاپ‌آپ به‌روزرسانی شد' : 'پاپ‌آپ ایجاد شد', 'success');
            var form = document.getElementById('ads-popup-form');
            if (form) form.style.display = 'none';
            loadAdPopups();
        } else {
            adminToast((data && data.message) || 'خطا در ذخیره', 'error');
        }
    } catch (e) {
        console.error('saveAdPopup:', e);
        adminToast('خطا در ذخیره: ' + (e.message || ''), 'error');
    } finally {
        _adsSetBtnLoading('#ads-popup-form .adm-btn-primary', false);
    }
}
window.saveAdPopup = saveAdPopup;

async function deleteAdPopup(popupId) {
    if (!confirm('از حذف این پاپ‌آپ مطمئن هستید؟')) return;
    // Find the card element to remove optimistically after API success
    var delBtn = document.querySelector('button[onclick*="deleteAdPopup(\'' + popupId + '\')"]');
    var cardEl = delBtn ? delBtn.closest('.ads-item-card') : null;
    if (delBtn) { delBtn.disabled = true; }
    try {
        var data = await adminApiFetch('/api/admin/advertisements/popups/' + encodeURIComponent(popupId), { method: 'DELETE' });
        if (data && data.status === 'success') {
            adminToast('پاپ‌آپ حذف شد', 'success');
            // Optimistic removal: remove the card from DOM immediately
            if (cardEl && cardEl.parentNode) { cardEl.parentNode.removeChild(cardEl); }
            // Also remove from in-memory cache
            if (typeof _adsPopupCache !== 'undefined' && Array.isArray(_adsPopupCache)) {
                _adsPopupCache = _adsPopupCache.filter(function(p) { return String(p.id) !== String(popupId); });
            }
            // Track the deleted ID so the loadAdPopups() refetch filters it out
            // from stale Hyperdrive-cached SELECT results (60s TTL).
            var _delPopId = String(popupId);
            _recentlyDeletedAdPopupIds.add(_delPopId);
            setTimeout(function() { _recentlyDeletedAdPopupIds.delete(_delPopId); }, 90000);
            // Background refresh for synchronization (non-blocking)
            loadAdPopups().catch(function() {});
        } else {
            adminToast((data && data.message) || 'خطا در حذف', 'error');
            if (delBtn) { delBtn.disabled = false; }
        }
    } catch (e) {
        console.error('deleteAdPopup:', e);
        adminToast('خطا در حذف', 'error');
        if (delBtn) { delBtn.disabled = false; }
    }
}
window.deleteAdPopup = deleteAdPopup;

async function setAdPopupStatus(popupId, status) {
    try {
        var data = await adminApiFetch('/api/admin/advertisements/popups/' + encodeURIComponent(popupId) + '/status', {
            method: 'POST',
            body: JSON.stringify({ status: status })
        });
        if (data && data.status === 'success') {
            adminToast('وضعیت تغییر کرد', 'success');
            loadAdPopups();
        } else {
            adminToast((data && data.message) || 'خطا در تغییر وضعیت', 'error');
        }
    } catch (e) {
        console.error('setAdPopupStatus:', e);
        adminToast('خطا در تغییر وضعیت', 'error');
    }
}
window.setAdPopupStatus = setAdPopupStatus;

// ════════════════════════════════════════════════════════════════════
// MESSAGES — /api/admin/advertisements/messages
// ════════════════════════════════════════════════════════════════════

function _adsDestinationBadge(dest) {
    var meta = _adsDestinationMeta(dest);
    var iconHtml = '';
    if (meta.iconKey === 'both') {
        iconHtml = _adsIcon('smartphone', 'ads-badge-icon') + _adsIcon('send', 'ads-badge-icon');
    } else if (meta.iconKey) {
        iconHtml = _adsIcon(meta.iconKey, 'ads-badge-icon');
    }
    return '<span class="admin-badge admin-badge-' + meta.color + '">' + iconHtml + adminEscapeHtml(meta.label) + '</span>';
}

function _adsAudienceBadge(aud) {
    var meta = _adsAudienceMeta(aud);
    return '<span class="admin-badge admin-badge-' + meta.color + '">' + adminEscapeHtml(meta.label) + '</span>';
}

async function loadAdMessages() {
    var section = document.getElementById('ads-messages-section');
    if (!section) return;
    section.innerHTML = '<div class="admin-empty"><span class="ads-spinner"></span> در حال بارگذاری...</div>';
    var token = _adminLoadToken;
    try {
        var data = await adminApiFetch('/api/admin/advertisements/messages');
        if (_isLoadTokenStale(token)) return;
        if (data && data.status === 'success' && Array.isArray(data.messages)) {
            // ISSUE 1 FIX: filter out recently-deleted message IDs so the
            // refetch cannot re-introduce them from stale Hyperdrive cache.
            var _messagesSrc = (_recentlyDeletedAdMessageIds.size > 0)
                ? data.messages.filter(function(m) { return !_recentlyDeletedAdMessageIds.has(String(m.id)); })
                : data.messages;
            _adsMessageCache = _messagesSrc;
            var cards = _messagesSrc.map(function (m) {
                var title = m.title ? adminEscapeHtml(m.title) : '—';
                var status = m.campaign_status || m.status || 'draft';
                var destBadge = _adsDestinationBadge(m.destinations);
                var audBadge = _adsAudienceBadge(m.target_audience);
                var statusBadge = _adStatusBadge(status);
                var createdAt = m.created_at ? adminFormatDate(m.created_at) : '—';
                var statusPill = _adsStatusPill('setAdMessageStatus', m.id, status);
                var sendBtn = (status === 'active')
                    ? '<button class="adm-btn-sm adm-btn-primary" onclick="sendAdMessage(\'' + adminEscapeJsId(String(m.id)) + '\')">' + _adsIcon('send', 'adm-btn-icon') + 'ارسال</button>'
                    : '';
                var destTag = '<span class="ads-meta-tag">' + destBadge + '</span>';
                var audTag = '<span class="ads-meta-tag">' + audBadge + '</span>';
                var dateTag = '<span class="ads-meta-tag muted">' + adminEscapeHtml(createdAt) + '</span>';
                var idTag = '<span class="ads-meta-tag muted ltr">#' + adminEscapeHtml(m.id) + '</span>';
                var actions =
                    sendBtn +
                    '<button class="adm-btn-sm" onclick="showAdMessageForm(\'' + adminEscapeJsId(String(m.id)) + '\')">' + _adsIcon('edit', 'adm-btn-icon') + 'ویرایش</button>' +
                    statusPill +
                    '<button class="adm-btn-sm adm-btn-danger" onclick="deleteAdMessage(\'' + adminEscapeJsId(String(m.id)) + '\')">' + _adsIcon('trash', 'adm-btn-icon') + 'حذف</button>';
                return _adsItemCard({
                    titleIcon: 'mail',
                    title: title,
                    subtitle: idTag,
                    statusBadge: statusBadge,
                    thumbnail: m.image_url || null,
                    metaParts: [destTag, audTag, dateTag],
                    actions: actions
                });
            }).join('');
            section.innerHTML =
                '<div class="ads-help-banner">' +
                    _adsIcon('info', 'ads-help-icon') +
                    '<span>فقط کمپین‌های فعال ارسال می‌شوند. پیش‌نویس/متوقف/بایگانی ارسال نمی‌شوند. دکمه «ارسال» پیام را به مخاطبان هدف (بر اساس کانال و مخاطب انتخابی) تحویل می‌دهد. کاربران رایگان فقط در صورت انتخاب «همه» یا «رایگان» پیام را دریافت می‌کنند.</span>' +
                '</div>' +
                '<div class="rc-card">' +
                    '<div class="ads-card-head-row">' +
                        '<h4 class="rc-card-title">' + _adsIcon('mail', 'rc-card-icon') + 'پیام‌های تبلیغاتی</h4>' +
                        '<button class="adm-btn adm-btn-primary" onclick="showAdMessageForm(null)">' + _adsIcon('plus', 'adm-btn-icon') + 'افزودن پیام</button>' +
                    '</div>' +
                    '<div id="ads-message-form" style="display:none;margin-bottom:14px;"></div>' +
                    '<div class="ads-item-list">' +
                        (cards || _adsEmptyState('mail', 'هنوز پیامی ساخته نشده است', 'showAdMessageForm(null)', 'افزودن اولین پیام')) +
                    '</div>' +
                '</div>';
        } else {
            _adsMessageCache = [];
            section.innerHTML = _adsEmptyState('mail', 'داده‌ای دریافت نشد', 'loadAdMessages', 'تلاش مجدد');
        }
    } catch (e) {
        _adsMessageCache = [];
        section.innerHTML = _adsErrorState('بارگذاری پیام‌ها انجام نشد', 'loadAdMessages');
        console.error('loadAdMessages:', e);
    }
}
window.loadAdMessages = loadAdMessages;

function _adsMessageFormHtml(m) {
    var isEdit = (m !== null && m !== undefined);
    var currentStatus = isEdit ? (m.campaign_status || m.status || 'draft') : 'active';
    var currentDest = isEdit ? (m.destinations || 'both') : 'both';
    var currentAud = isEdit ? (m.target_audience || 'all') : 'all';
    var headTitle = isEdit ? ('ویرایش پیام: ' + adminEscapeHtml(m.title || '')) : 'پیام جدید';
    var saveArg = isEdit ? ('\'' + adminEscapeJsId(String(m.id)) + '\'') : 'null';
    var saveLabel = isEdit ? 'به‌روزرسانی' : 'ایجاد پیام';
    // SEC-01 FIX: attribute-context escaper — these values feed double-quoted
    // value="…" / src="…" attributes (and textarea bodies) below.
    var titleVal   = isEdit ? adminEscapeAttr(m.title || '') : '';
    var bodyVal    = isEdit ? adminEscapeAttr(m.body_text || '') : '';
    var btnLabel   = isEdit ? adminEscapeAttr(m.button_label || '') : '';
    var btnUrl     = isEdit ? adminEscapeAttr(m.button_url || '') : '';
    var activeChk  = isEdit ? (m.is_active ? 'checked' : '') : 'checked';
    var imgUrl     = isEdit ? (m.image_url || '') : '';
    var previewInit = imgUrl
        ? '<img id="ads-msg-preview" class="ads-img-preview" src="' + adminEscapeAttr(imgUrl) + '" alt="preview">'
        : '<img id="ads-msg-preview" class="ads-img-preview" style="display:none;" alt="preview">';
    function radioChecked(val, current) { return val === current ? 'checked' : ''; }
    return '<div class="rc-card" style="border-color:rgba(245,166,35,0.3);">' +
        '<h4 class="rc-card-title">' + headTitle + '</h4>' +
        '<div class="rc-form-grid">' +
            '<div class="rc-field" style="grid-column:1/-1;"><label>عنوان</label><input type="text" id="ads-msg-title" value="' + titleVal + '" placeholder="عنوان پیام"></div>' +
            '<div class="rc-field" style="grid-column:1/-1;"><label>متن پیام</label><textarea id="ads-msg-body" rows="6" placeholder="متن پیام...">' + bodyVal + '</textarea></div>' +
            '<div class="rc-field"><label>متن دکمه</label><input type="text" id="ads-msg-btnlabel" value="' + btnLabel + '" placeholder="مشاهده"></div>' +
            '<div class="rc-field"><label>لینک دکمه</label><input type="text" id="ads-msg-btnurl" value="' + btnUrl + '" placeholder="https://..." dir="ltr"></div>' +
            '<div class="rc-field"><label>مقصد ارسال</label>' +
                '<label class="rc-toggle-row"><input type="radio" name="ads-msg-dest" value="mini_app" ' + radioChecked('mini_app', currentDest) + '><span>' + _adsIcon('smartphone', 'rc-radio-icon') + 'مینی‌اپ</span></label>' +
                '<label class="rc-toggle-row"><input type="radio" name="ads-msg-dest" value="telegram" ' + radioChecked('telegram', currentDest) + '><span>' + _adsIcon('send', 'rc-radio-icon') + 'تلگرام</span></label>' +
                '<label class="rc-toggle-row"><input type="radio" name="ads-msg-dest" value="both" ' + radioChecked('both', currentDest) + '><span>' + _adsIcon('smartphone', 'rc-radio-icon') + _adsIcon('send', 'rc-radio-icon') + 'هر دو</span></label>' +
            '</div>' +
            '<div class="rc-field"><label>مخاطب هدف</label>' +
                '<label class="rc-toggle-row"><input type="radio" name="ads-msg-aud" value="free" ' + radioChecked('free', currentAud) + '><span>کاربران رایگان</span></label>' +
                '<label class="rc-toggle-row"><input type="radio" name="ads-msg-aud" value="premium" ' + radioChecked('premium', currentAud) + '><span>کاربران ویژه</span></label>' +
                '<label class="rc-toggle-row"><input type="radio" name="ads-msg-aud" value="all" ' + radioChecked('all', currentAud) + '><span>همه کاربران (رایگان + Premium با تبلیغات فعال)</span></label>' +
            '</div>' +
            '<div class="rc-field"><label>وضعیت کمپین</label><select id="ads-msg-status">' +
                '<option value="draft"' + (currentStatus === 'draft' ? ' selected' : '') + '>پیش‌نویس</option>' +
                '<option value="active"' + (currentStatus === 'active' ? ' selected' : '') + '>فعال</option>' +
                '<option value="paused"' + (currentStatus === 'paused' ? ' selected' : '') + '>متوقف</option>' +
                '<option value="archived"' + (currentStatus === 'archived' ? ' selected' : '') + '>بایگانی</option>' +
            '</select></div>' +
            '<div class="rc-field"><label>نمایش</label><label class="rc-toggle-row"><input type="checkbox" id="ads-msg-active" ' + activeChk + '><span>فعال</span></label></div>' +
            '<div class="rc-field" style="grid-column:1/-1;"><label>تصویر (اختیاری)</label>' +
                '<input type="text" id="ads-msg-imgurl" value="' + adminEscapeAttr(imgUrl) + '" placeholder="https://..." dir="ltr" style="margin-bottom:8px;">' +
                '<label class="ads-img-upload-btn"><input type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" ' +
                    'onchange="uploadAdImage(this.files[0], \'ads-msg-imgurl\', \'ads-msg-preview\')" style="display:none;"><span>' + _adsIcon('upload', 'adm-btn-icon') + 'انتخاب تصویر</span></label> ' +
                previewInit +
                '<div class="ads-img-hint">می‌توانید یک URL تصویر https وارد کنید یا تصویر را آپلود کنید (حداکثر ۵۰۰KB).</div>' +
            '</div>' +
        '</div>' +
        '<button class="adm-btn adm-btn-primary" onclick="saveAdMessage(' + saveArg + ')" style="margin-top:10px;">' + saveLabel + '</button> ' +
        '<button class="adm-btn" onclick="document.getElementById(\'ads-message-form\').style.display=\'none\'" style="margin-top:10px;">انصراف</button>' +
    '</div>';
}

function showAdMessageForm(messageId) {
    var form = document.getElementById('ads-message-form');
    if (!form) return;
    if (messageId === null || messageId === undefined) {
        form.style.display = form.style.display === 'none' ? '' : 'none';
        if (form.style.display === 'none') return;
        form.innerHTML = _adsMessageFormHtml(null);
        return;
    }
    var msg = _adsMessageCache.find(function (c) { return String(c.id) === String(messageId); });
    if (!msg) { adminToast('پیام یافت نشد', 'error'); return; }
    form.style.display = '';
    form.innerHTML = _adsMessageFormHtml(msg);
}
window.showAdMessageForm = showAdMessageForm;

async function saveAdMessage(messageId) {
    var destEl = document.querySelector('input[name="ads-msg-dest"]:checked');
    var audEl = document.querySelector('input[name="ads-msg-aud"]:checked');
    var payload = {
        title:          (document.getElementById('ads-msg-title') ? document.getElementById('ads-msg-title').value : '').trim(),
        body_text:      (document.getElementById('ads-msg-body') ? document.getElementById('ads-msg-body').value : '').trim(),
        button_label:   (document.getElementById('ads-msg-btnlabel') ? document.getElementById('ads-msg-btnlabel').value : '').trim(),
        button_url:     (document.getElementById('ads-msg-btnurl') ? document.getElementById('ads-msg-btnurl').value : '').trim(),
        image_url:      (document.getElementById('ads-msg-imgurl') ? document.getElementById('ads-msg-imgurl').value : '').trim(),
        destinations:   destEl ? destEl.value : 'both',
        target_audience: audEl ? audEl.value : 'all',
        is_active:      document.getElementById('ads-msg-active') ? document.getElementById('ads-msg-active').checked : false,
        status:         document.getElementById('ads-msg-status') ? document.getElementById('ads-msg-status').value : 'draft',
    };
    if (!payload.title) { adminToast('عنوان پیام الزامی است', 'error'); return; }
    if (!payload.body_text) { adminToast('متن پیام الزامی است', 'error'); return; }
    _adsSetBtnLoading('#ads-message-form .adm-btn-primary', true, 'در حال ذخیره...');
    try {
        var url = messageId
            ? '/api/admin/advertisements/messages/' + encodeURIComponent(messageId)
            : '/api/admin/advertisements/messages';
        var method = messageId ? 'PUT' : 'POST';
        var data = await adminApiFetch(url, { method: method, body: JSON.stringify(payload) });
        if (data && data.status === 'success') {
            adminToast(messageId ? 'پیام به‌روزرسانی شد' : 'پیام ایجاد شد', 'success');
            var form = document.getElementById('ads-message-form');
            if (form) form.style.display = 'none';
            loadAdMessages();
        } else {
            adminToast((data && data.message) || 'خطا در ذخیره', 'error');
        }
    } catch (e) {
        console.error('saveAdMessage:', e);
        adminToast('خطا در ذخیره: ' + (e.message || ''), 'error');
    } finally {
        _adsSetBtnLoading('#ads-message-form .adm-btn-primary', false);
    }
}
window.saveAdMessage = saveAdMessage;

async function deleteAdMessage(messageId) {
    if (!confirm('از حذف این پیام مطمئن هستید؟')) return;
    var delBtn = document.querySelector('button[onclick*="deleteAdMessage(\'' + messageId + '\')"]');
    var cardEl = delBtn ? delBtn.closest('.ads-item-card') : null;
    if (delBtn) { delBtn.disabled = true; }
    try {
        var data = await adminApiFetch('/api/admin/advertisements/messages/' + encodeURIComponent(messageId), { method: 'DELETE' });
        if (data && data.status === 'success') {
            adminToast('پیام حذف شد', 'success');
            if (cardEl && cardEl.parentNode) { cardEl.parentNode.removeChild(cardEl); }
            if (typeof _adsMessageCache !== 'undefined' && Array.isArray(_adsMessageCache)) {
                _adsMessageCache = _adsMessageCache.filter(function(m) { return String(m.id) !== String(messageId); });
            }
            // Track the deleted ID so the loadAdMessages() refetch filters it
            // out from stale Hyperdrive-cached SELECT results (60s TTL).
            var _delMsgId = String(messageId);
            _recentlyDeletedAdMessageIds.add(_delMsgId);
            setTimeout(function() { _recentlyDeletedAdMessageIds.delete(_delMsgId); }, 90000);
            loadAdMessages().catch(function() {});
        } else {
            adminToast((data && data.message) || 'خطا در حذف', 'error');
            if (delBtn) { delBtn.disabled = false; }
        }
    } catch (e) {
        console.error('deleteAdMessage:', e);
        adminToast('خطا در حذف', 'error');
        if (delBtn) { delBtn.disabled = false; }
    }
}
window.deleteAdMessage = deleteAdMessage;

async function setAdMessageStatus(messageId, status) {
    try {
        var data = await adminApiFetch('/api/admin/advertisements/messages/' + encodeURIComponent(messageId) + '/status', {
            method: 'POST',
            body: JSON.stringify({ status: status })
        });
        if (data && data.status === 'success') {
            adminToast('وضعیت تغییر کرد', 'success');
            loadAdMessages();
        } else {
            adminToast((data && data.message) || 'خطا در تغییر وضعیت', 'error');
        }
    } catch (e) {
        console.error('setAdMessageStatus:', e);
        adminToast('خطا در تغییر وضعیت', 'error');
    }
}
window.setAdMessageStatus = setAdMessageStatus;

async function sendAdMessage(messageId) {
    if (!confirm('ارسال این پیام به مخاطبان هدف؟ این عملیات ممکن است چند ثانیه طول بکشد.')) return;
    // PHASE 6: Disable the send button during API call to prevent double-clicks.
    // CAS protection (claimMessageForDelivery, 5-min cooldown) also exists backend-side.
    var sendBtn = document.querySelector('button[onclick*="sendAdMessage(\'' + adminEscapeJsId(String(messageId)) + '\')"]');
    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.style.opacity = '0.65';
        sendBtn.style.pointerEvents = 'none';
        if (!sendBtn.dataset._origText) sendBtn.dataset._origText = sendBtn.innerHTML;
        sendBtn.innerHTML = _adsIcon('refresh', 'adm-btn-icon') + 'در حال ارسال...';
    }
    try {
        var data = await adminApiFetch('/api/admin/advertisements/messages/' + encodeURIComponent(messageId) + '/send', {
            method: 'POST',
            body: JSON.stringify({})
        });
        if (data && data.status === 'success') {
            var delivered = adminFormatNumber(data.delivered || 0);
            var skipped = adminFormatNumber(data.skipped || 0);
            if (Number(delivered) === 0) {
                // UX FIX: Show specific skip reasons instead of vague "settings" message
                var notPremium = adminFormatNumber(data.skipped_not_premium || 0);
                var promNone = adminFormatNumber(data.skipped_promotions_none || 0);
                var noChannel = adminFormatNumber(data.skipped_no_channel || 0);
                var detail = 'تحویل: 0 | بررسی‌شده: ' + skipped;
                if (Number(notPremium) > 0) detail += ' | غیر Premium: ' + notPremium;
                if (Number(promNone) > 0) detail += ' | تبلیغات خاموش: ' + promNone;
                if (Number(noChannel) > 0) detail += ' | بدون کانال: ' + noChannel;
                adminToast('هیچ کاربری واجد شرایط دریافت نبود. ' + detail + ' | پیام‌های تبلیغاتی فقط برای کاربران Premium با تبلیغات فعال ارسال می‌شوند.', 'error');
            } else {
                adminToast('ارسال شد — تحویل: ' + delivered + ' / رد شده: ' + skipped, 'success');
            }
            loadAdMessages();
        } else {
            adminToast((data && data.message) || 'خطا در ارسال', 'error');
        }
    } catch (e) {
        console.error('sendAdMessage:', e);
        // Read retry_after from 409 error body if available
        var retryAfter = e.body && e.body.retry_after_seconds ? e.body.retry_after_seconds : null;
        var errorCode = e.body && e.body.code ? e.body.code : null;
        if (errorCode === 'CAMPAIGN_RECENTLY_SENT' && retryAfter) {
            adminToast('این کمپین اخیراً ارسال شده. ' + retryAfter + ' ثانیه صبر کنید.', 'error');
        } else if (e.status === 409 && retryAfter) {
            adminToast('عملیات تکراری. ' + retryAfter + ' ثانیه صبر کنید.', 'error');
        } else {
            adminToast('خطا در ارسال: ' + (e.message || ''), 'error');
        }
    } finally {
        // Re-enable the send button (only if campaign is still active — loadAdMessages may re-render)
        if (sendBtn && sendBtn.dataset._origText) {
            sendBtn.disabled = false;
            sendBtn.style.opacity = '';
            sendBtn.style.pointerEvents = '';
            sendBtn.innerHTML = sendBtn.dataset._origText;
        }
    }
}
window.sendAdMessage = sendAdMessage;

// ════════════════════════════════════════════════════════════════════
async function loadAdminMembership() {
    if (window.MembershipAdmin && typeof window.MembershipAdmin.load === 'function') {
        await window.MembershipAdmin.load();
    } else {
        const container = document.getElementById('admin-membership-list');
        if (container) container.innerHTML = '<div class="admin-empty">در حال بارگذاری ماژول عضویت...</div>';
    }
}

// ═══════════════════════════════════════════════════════════════════════
// EXCHANGE CAMPAIGNS (promo campaigns) — Admin Section
// Contract (src/controllers/campaigns_admin.js):
//   GET    /api/admin/campaigns?page&limit&status&search → { items, total, page, limit, totalPages, status:'success' }
//   POST   /api/admin/campaigns                         → create (title_fa/en*, starts_at* ISO-8601+tz, status DRAFT|PUBLISHED)
//   PUT    /api/admin/campaigns/:id                     → partial update (status NOT updatable here)
//   PUT    /api/admin/campaigns/:id/status               → { status: PUBLISHED|STOPPED } (publish/stop/resume)
//   DELETE /api/admin/campaigns/:id                     → soft delete (DELETED terminal)
//   GET    /api/admin/campaigns/:id/registrations        → { items, total, page, ... }
//   GET    /api/admin/campaigns/:id/registrations/export → CSV (blob download)
//   POST   /api/admin/campaigns/upload-image             → WebP-only upload → { url }
// Permissions: reads = campaigns.view, writes = campaigns.manage.
// ═══════════════════════════════════════════════════════════════════════

// [CMP-PURE-START] browser-free pure helpers (unit-tested in
// tests/campaigns-admin-panel-test.cjs — extracted between these markers)

// Admin registration-URL validation (P0 fix) — client-side mirror of the
// SERVER validator in src/controllers/campaigns_admin.js: http(s) ONLY
// (javascript:, data:, … rejected structurally by the protocol allowlist),
// no embedded credentials, no localhost / IP-literal hosts, length-bounded.
function _cmpIsValidRegUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s || s.length > 2048) return false;
    var u = null;
    try { u = new URL(s); } catch (e) { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    var host = String(u.hostname || '').toLowerCase();
    if (!host) return false;
    if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
    if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') return false; // IPv6 literal
    return true;
}

function _cmpImageUploadPlan(file, opts) {
    var o = opts || {};
    var maxStore = o.maxStoreBytes || 512000;      // KV storage cap (500KB)
    var maxInput = o.maxInputBytes || 15728640;    // 15MB raw input cap
    if (!file) return { ok: false, code: 'NO_FILE' };
    if (file.size > maxInput) return { ok: false, code: 'TOO_LARGE_INPUT' };
    var type = String(file.type || '').toLowerCase();
    if (type === 'image/webp') {
        // Valid WebP within the cap passes through untouched (no needless
        // re-encode → no avoidable quality loss); oversized WebP is converted.
        return { ok: true, mode: file.size <= maxStore ? 'passthrough' : 'convert' };
    }
    if (type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png') {
        return { ok: true, mode: 'convert' };
    }
    // SVG (and everything else) is explicitly rejected — no server-side
    // conversion exists and SVG is not a rasterizable upload target here.
    return { ok: false, code: 'UNSUPPORTED_TYPE', type: type };
}

// Quality ladder for canvas WebP encoding: starts visually-safe, one
// cautious step down, hard floor 0.65 (below this is destructive). Dimensions
// are NEVER changed — only quality is adjusted to fit the storage cap.
var CMP_WEBP_QUALITIES = [0.85, 0.75, 0.65];

// Status → allowed admin actions (mirrors controller ALLOWED_TRANSITIONS:
// DRAFT→PUBLISHED/DELETED, PUBLISHED→STOPPED/DELETED, STOPPED→PUBLISHED/DELETED).
function _cmpAllowedActions(status) {
    switch (status) {
        case 'DRAFT': return ['publish', 'delete'];
        case 'PUBLISHED': return ['stop', 'delete'];
        case 'STOPPED': return ['publish', 'delete'];
        default: return []; // DELETED is terminal
    }
}

// Explicit status→i18n-key map (static, greppable — no dynamic key
// concatenation, so the p0 i18n class-guard can verify every literal).
var CMP_STATUS_KEYS = {
    DRAFT: 'adm_camp_status_DRAFT',
    PUBLISHED: 'adm_camp_status_PUBLISHED',
    STOPPED: 'adm_camp_status_STOPPED',
    DELETED: 'adm_camp_status_DELETED',
};

// datetime-local input value ("YYYY-MM-DDTHH:mm") → strict ISO 8601 with
// timezone ("...:ss.mmmZ") — exactly what the controller's ISO_8601_RE expects.
function _cmpFromLocalInput(value) {
    if (!value) return '';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '';
    return d.toISOString();
}

// ISO 8601 (UTC) → datetime-local input value (browser-local timezone).
function _cmpToLocalInput(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
        'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// Compact display date for tables (locale-aware, no seconds).
function _cmpFmtDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    try { return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
    catch (e) { return iso.slice(0, 10); }
}

// Dominant language of the single-field campaign text: Persian
// (Arabic-script) letter ratio >= 0.30 -> 'fa', otherwise 'en'. Empty text
// defaults to 'fa' (the app's primary language).
function _cmpDetectLang(text) {
    var s = String(text || '');
    if (!s.trim()) return 'fa'; // empty input — the app's primary language
    var persian = (s.match(/[\u0600-\u06FF]/g) || []).length;
    if (!persian) return 'en';
    var letters = (s.match(/[\u0600-\u06FFA-Za-z]/g) || []).length;
    if (!letters) return 'fa';
    return persian / letters >= 0.30 ? 'fa' : 'en';
}

// Current admin-panel language ('fa' default) — decides which stored
// language the main form field prefills from.
function _cmpPanelLang() {
    try {
        var l = (typeof window !== 'undefined' && typeof window.currentLang === 'string' && window.currentLang)
            ? window.currentLang
            : (typeof currentLang === 'string' && currentLang ? currentLang : '');
        return l === 'en' ? 'en' : 'fa';
    } catch (e) { return 'fa'; }
}

// Resolve internal /api/... image URLs against the API base (the admin
// panel is served from a different origin than the API worker, so a
// relative <img src> would 404). External http(s) URLs pass through
// unchanged. Stored values are never rewritten — display-time only.
function _cmpAdminImgUrl(u) {
    if (!u) return u;
    if (/^https?:\/\//i.test(u)) return u;
    if (u.charAt(0) === '/') {
        var base = '';
        try { base = (typeof window !== 'undefined' && window.API_BASE) ? window.API_BASE : ''; } catch (e) { base = ''; }
        return base ? String(base).replace(/\/$/, '') + u : u;
    }
    return u;
}

// Build the bilingual content payload from the SINGLE-FIELD form: the main
// text is stored in the language it is written in (auto-detected); the
// optional manual translation — when provided — fills the OTHER language
// columns. When absent, the other-language title copies the original (title
// columns are NOT NULL) and summary/body stay empty so the display fallback
// shows the ORIGINAL text (never a fake or partial translation).
function _cmpBuildContentPayload(title, summary, body, trTitle, trSummary, trBody) {
    var lang = _cmpDetectLang(title);
    var other = lang === 'fa' ? 'en' : 'fa';
    var payload = {
        title_fa: '',
        title_en: '',
        summary_fa: null,
        summary_en: null,
        body_fa: '',
        body_en: '',
    };
    payload['title_' + lang] = title;
    payload['title_' + other] = trTitle || title; // NOT NULL columns — original shown for both
    payload['body_' + lang] = body;
    payload['body_' + other] = trBody || '';      // '' -> display falls back to the original
    payload['summary_' + lang] = summary || null;
    payload['summary_' + other] = trSummary || null;
    return payload;
}
// [CMP-PURE-END]

var _cmpListState = { page: 1, limit: 10, status: '', search: '', total: 0, totalPages: 1, token: 0 };
var _cmpEditingId = null;

function _cmpStatusBadge(status) {
    // Uses the panel's shared badge system (adminBadge) for visual consistency.
    var color = { DRAFT: 'gray', PUBLISHED: 'green', STOPPED: 'orange', DELETED: 'red' }[status] || 'gray';
    return adminBadge(t(CMP_STATUS_KEYS[status] || CMP_STATUS_KEYS.DRAFT), color);
}

async function loadAdminCampaigns(page) {
    var box = document.getElementById('cmp-admin-section');
    if (!box) return;
    var token = ++_cmpListState.token;
    if (page) _cmpListState.page = page;
    // Loading state (distinguishable from empty/error)
    box.innerHTML = '<div class="adm-loading">' + adminEscapeHtml(t('adm_camp_loading')) + '</div>';
    var canManage = _adminHasPerm('campaigns.manage');
    var params = '?page=' + _cmpListState.page + '&limit=' + _cmpListState.limit;
    if (_cmpListState.status) params += '&status=' + encodeURIComponent(_cmpListState.status);
    if (_cmpListState.search) params += '&search=' + encodeURIComponent(_cmpListState.search);
    try {
        var data = await adminApiFetch('/api/admin/campaigns' + params);
        if (token !== _cmpListState.token) return; // stale response — a newer section load won
        if (!data || data.status !== 'success' || !Array.isArray(data.items)) {
            throw new Error((data && data.message) || 'bad response');
        }
        _cmpListState.total = data.total || 0;
        _cmpListState.totalPages = data.totalPages || 1;
        renderCampaignsToolbar(box, canManage, _cmpListState.total);
        renderCampaignsList(box, data.items, canManage);
    } catch (e) {
        if (token !== _cmpListState.token) return;
        // Error state (distinguishable, with retry)
        box.innerHTML =
            '<div class="rc-card"><div class="admin-empty">' +
            '<div style="margin-bottom:8px">' + adminEscapeHtml(t('adm_camp_load_error')) + '</div>' +
            '<div style="opacity:.7;font-size:12px;margin-bottom:12px">' + adminEscapeHtml(e.message || String(e)) + '</div>' +
            '<button class="adm-btn adm-btn-primary" onclick="loadAdminCampaigns()">' + adminEscapeHtml(t('adm_camp_retry')) + '</button>' +
            '</div></div>';
    }
}

/* Toolbar icons (search / clear) — inline, admin panel svg style. */
var CMP_TOOLBAR_ICONS = {
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    clear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    reset: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>'
};

// Redesigned campaigns toolbar (P1): search + status filter chips + REAL
// result count + explicit reset. Same /api/admin/campaigns?status=&search=&
// page=&limit= contract as before — this is a pure UI layer change. Mobile-
// safe by construction: every row wraps (flex-wrap) and the search input
// shrinks (min-width:0), so nothing overflows horizontally on narrow panels.
function renderCampaignsToolbar(box, canManage, total) {
    var el = document.getElementById('cmp-toolbar');
    if (!el) {
        el = document.createElement('div');
        el.id = 'cmp-toolbar';
        box.appendChild(el);
    }
    var statuses = ['', 'DRAFT', 'PUBLISHED', 'STOPPED', 'DELETED'];
    var chips = statuses.map(function (s) {
        var active = _cmpListState.status === s;
        return '<button type="button" class="adm-filter-btn cmp-adm-chip' + (active ? ' active' : '') +
            '" onclick="cmpFilterApply(\'' + adminEscapeHtml(s) + '\')"' +
            (active ? ' aria-pressed="true"' : ' aria-pressed="false"') + '>' +
            adminEscapeHtml(s ? t(CMP_STATUS_KEYS[s]) : t('adm_camp_filter_all')) + '</button>';
    }).join('');
    var hasQuery = !!(_cmpListState.search || _cmpListState.status);
    var countBadge = (typeof total === 'number' && isFinite(total))
        ? '<span class="cmp-adm-count">' + adminEscapeHtml(t('adm_camp_results_count').replace('{n}', String(total))) + '</span>'
        : '';
    el.innerHTML =
        '<div class="cmp-adm-toolbar">' +
        '<div class="cmp-adm-toolbar-row">' +
        '<div class="cmp-adm-search">' +
        '<span class="cmp-adm-search-icon" aria-hidden="true">' + CMP_TOOLBAR_ICONS.search + '</span>' +
        '<input type="text" id="cmp-search" class="adm-input cmp-adm-search-input" placeholder="' + adminEscapeHtml(t('adm_camp_search_ph')) + '" value="' + adminEscapeHtml(_cmpListState.search) + '" onkeydown="if(event.key===\'Enter\'){cmpSearchApply()}" aria-label="' + adminEscapeHtml(t('adm_camp_search_ph')) + '">' +
        '<button type="button" class="cmp-adm-search-clear' + (_cmpListState.search ? '' : ' is-hidden') + '" onclick="cmpSearchClear()" aria-label="' + adminEscapeHtml(t('adm_camp_search_clear')) + '" title="' + adminEscapeHtml(t('adm_camp_search_clear')) + '">' + CMP_TOOLBAR_ICONS.clear + '</button>' +
        '</div>' +
        (canManage ? '<button class="adm-btn adm-btn-primary cmp-adm-new-btn" onclick="campaignFormOpen(null)">' + adminEscapeHtml(t('adm_camp_new')) + '</button>' : '') +
        '</div>' +
        '<div class="cmp-adm-toolbar-row cmp-adm-filters-row">' +
        '<div class="cmp-adm-chips" role="group" aria-label="' + adminEscapeHtml(t('adm_camp_filters_label')) + '">' + chips + '</div>' +
        '<div class="cmp-adm-meta">' +
        countBadge +
        (hasQuery ? '<button type="button" class="cmp-adm-reset" onclick="cmpFiltersReset()">' + CMP_TOOLBAR_ICONS.reset + '<span>' + adminEscapeHtml(t('adm_camp_filter_reset')) + '</span></button>' : '') +
        '</div>' +
        '</div>' +
        '</div>' +
        '<div id="cmp-form-card"></div>';
}

function cmpSearchApply() {
    var el = document.getElementById('cmp-search');
    _cmpListState.search = (el && el.value || '').trim().slice(0, 100);
    _cmpListState.page = 1;
    loadAdminCampaigns();
}

// Clear the search term and reload (× button / reset affordance).
function cmpSearchClear() {
    var el = document.getElementById('cmp-search');
    if (el) el.value = '';
    if (!_cmpListState.search) return; // nothing to clear — no needless reload
    _cmpListState.search = '';
    _cmpListState.page = 1;
    loadAdminCampaigns();
}

// Status filter — chips pass the status directly ('' = «همه» / All).
function cmpFilterApply(status) {
    var next = (status === undefined || status === null) ? '' : String(status);
    if (next === _cmpListState.status) return; // same chip — no needless reload
    _cmpListState.status = next;
    _cmpListState.page = 1;
    loadAdminCampaigns();
}

// One-tap return to the unfiltered list («همه» + empty search).
function cmpFiltersReset() {
    if (!_cmpListState.status && !_cmpListState.search) return;
    _cmpListState.status = '';
    _cmpListState.search = '';
    _cmpListState.page = 1;
    loadAdminCampaigns();
}

function renderCampaignsList(box, items, canManage) {
    var el = document.getElementById('cmp-list');
    if (!el) {
        el = document.createElement('div');
        el.id = 'cmp-list';
        box.appendChild(el);
    }
    // Empty state (distinguishable)
    if (!items.length) {
        el.innerHTML = '<div class="rc-card"><div class="admin-empty">' +
            '<div style="margin-bottom:4px">' + adminEscapeHtml(t('adm_camp_empty')) + '</div>' +
            '<div style="opacity:.7;font-size:12px">' + adminEscapeHtml(t('adm_camp_empty_desc')) + '</div></div></div>';
        return;
    }
    var rows = items.map(function (c) {
        var actions = [];
        var allowed = _cmpAllowedActions(c.status);
        if (canManage && allowed.indexOf('publish') !== -1) {
            actions.push('<button class="adm-btn-sm adm-btn-primary" onclick="campaignSetStatus(\'' + adminEscapeHtml(c.id) + '\',\'PUBLISHED\')">' +
                adminEscapeHtml(c.status === 'STOPPED' ? t('adm_camp_resume') : t('adm_camp_publish')) + '</button>');
        }
        if (canManage && allowed.indexOf('stop') !== -1) {
            actions.push('<button class="adm-btn-sm adm-btn-ghost" onclick="campaignSetStatus(\'' + adminEscapeHtml(c.id) + '\',\'STOPPED\')">' + adminEscapeHtml(t('adm_camp_stop')) + '</button>');
        }
        if (canManage && allowed.indexOf('delete') !== -1) {
            actions.push('<button class="adm-btn-sm adm-btn-danger" onclick="campaignDelete(\'' + adminEscapeHtml(c.id) + '\')">' + adminEscapeHtml(t('adm_camp_delete')) + '</button>');
        }
        if (canManage && c.status !== 'DELETED') {
            actions.push('<button class="adm-btn-sm adm-btn-ghost" onclick="campaignFormOpen(\'' + adminEscapeHtml(c.id) + '\')">' + adminEscapeHtml(t('adm_camp_edit')) + '</button>');
        }
        actions.push('<button class="adm-btn-sm adm-btn-ghost" onclick="campaignShowRegistrations(\'' + adminEscapeHtml(c.id) + '\')">' + adminEscapeHtml(t('adm_camp_regs')) + '</button>');
        return '<tr>' +
            '<td><div style="font-weight:600">' + adminEscapeHtml(c.title_fa || '') + '</div>' +
            '<div style="opacity:.6;font-size:12px">' + adminEscapeHtml(c.title_en || '') + '</div></td>' +
            '<td>' + _cmpStatusBadge(c.status) + '</td>' +
            '<td style="white-space:nowrap">' + adminEscapeHtml(_cmpFmtDate(c.starts_at)) + '<br><span style="opacity:.6">→ ' + adminEscapeHtml(_cmpFmtDate(c.ends_at)) + '</span></td>' +
            '<td style="text-align:center">' + Number(c.registration_count || 0) + '</td>' +
            '<td style="white-space:nowrap">' + adminEscapeHtml(_cmpFmtDate(c.created_at)) + '</td>' +
            '<td style="white-space:nowrap">' + actions.join(' ') + '</td>' +
            '</tr>';
    }).join('');
    var pageControls = _cmpPageControls();
    el.innerHTML = '<div class="adm-table-wrap"><table class="adm-table"><thead><tr>' +
        '<th>' + adminEscapeHtml(t('adm_camp_th_title')) + '</th>' +
        '<th>' + adminEscapeHtml(t('adm_camp_th_status')) + '</th>' +
        '<th>' + adminEscapeHtml(t('adm_camp_th_window')) + '</th>' +
        '<th>' + adminEscapeHtml(t('adm_camp_th_regs')) + '</th>' +
        '<th>' + adminEscapeHtml(t('adm_camp_th_created')) + '</th>' +
        '<th>' + adminEscapeHtml(t('adm_camp_th_actions')) + '</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' + pageControls;
}

function _cmpPageControls() {
    if (_cmpListState.totalPages <= 1) return '';
    var cur = _cmpListState.page, total = _cmpListState.totalPages;
    return '<div style="display:flex;gap:8px;align-items:center;justify-content:center;margin-top:12px">' +
        '<button class="adm-btn-sm adm-btn-ghost" ' + (cur <= 1 ? 'disabled' : '') + ' onclick="loadAdminCampaigns(' + (cur - 1) + ')">' + adminEscapeHtml(t('adm_camp_prev')) + '</button>' +
        '<span style="opacity:.7;font-size:12px">' + adminEscapeHtml(t('adm_camp_page_of').replace('{page}', String(cur)).replace('{total}', String(total))) + '</span>' +
        '<button class="adm-btn-sm adm-btn-ghost" ' + (cur >= total ? 'disabled' : '') + ' onclick="loadAdminCampaigns(' + (cur + 1) + ')">' + adminEscapeHtml(t('adm_camp_next')) + '</button>' +
        '</div>';
}

function campaignFormOpen(id) {
    if (!_adminHasPerm('campaigns.manage')) { showAdminToast(t('adm_no_access'), 'error'); return; }
    var box = document.getElementById('cmp-form-card');
    if (!box) return;
    _cmpEditingId = id || null;
    box.style.display = '';
    if (id) {
        // Editing: fetch the authoritative row from the detail endpoint.
        campaignFormLoad(id);
    } else {
        _cmpRenderForm(box, null);
    }
}

async function campaignFormLoad(id) {
    var box = document.getElementById('cmp-form-card');
    if (!box) return;
    box.innerHTML = '<div class="adm-loading">' + adminEscapeHtml(t('adm_camp_loading')) + '</div>';
    try {
        var data = await adminApiFetch('/api/admin/campaigns/' + encodeURIComponent(id));
        if (!data || data.status !== 'success' || !data.campaign) throw new Error((data && data.message) || 'not found');
        _cmpRenderForm(document.getElementById('cmp-form-card'), data.campaign);
    } catch (e) {
        showAdminToast(t('adm_camp_load_error') + ': ' + (e.message || e), 'error');
        box.innerHTML = '';
        box.style.display = 'none';
    }
}

// Compact inline icons for the form group titles (admin panel svg style).
var CMP_ICONS = {
    basic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
    schedule: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    publish: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>'
};

// Required-field validation: highlight + focus, cleared on first input.
function _cmpMarkInvalid(id) {
    var el = document.getElementById(id);
    if (!el) return;
    el.classList.add('cmp-adm-invalid');
    try { el.focus(); } catch (e) { /* non-fatal */ }
    el.oninput = function () {
        el.classList.remove('cmp-adm-invalid');
        el.oninput = null;
    };
}

function _cmpRenderForm(box, c) {
    var isEdit = !!c;
    // SEC-01 FIX: attribute-context escaper — every f() call below feeds a
    // double-quoted value="…" / src="…" attribute (or a textarea body).
    // adminEscapeHtml (text-node serialization) leaves quotes raw → stored
    // payloads could break out of the attribute and inject handlers/markup.
    var f = function (v) { return v != null ? adminEscapeAttr(String(v)) : ''; };

    // Language-aware prefill (single-field form, Problem C): the main field
    // shows the ADMIN PANEL's current language text (falling back to the
    // other language when missing); the optional manual-translation section
    // carries the other language's text — auto-expanded when it already holds
    // a DIFFERENT text, so legacy bilingual campaigns keep both versions
    // editable and nothing is silently overwritten.
    var lang = _cmpPanelLang();
    var other = lang === 'fa' ? 'en' : 'fa';
    var mainTitle = isEdit ? (c['title_' + lang] || c['title_' + other] || '') : '';
    var mainSummary = isEdit ? (c['summary_' + lang] || c['summary_' + other] || '') : '';
    var mainBody = isEdit ? (c['body_' + lang] || c['body_' + other] || '') : '';
    var trTitle = isEdit && c['title_' + other] && c['title_' + other] !== c['title_' + lang] ? c['title_' + other] : '';
    var trSummary = isEdit && c['summary_' + other] && c['summary_' + other] !== c['summary_' + lang] ? c['summary_' + other] : '';
    var trBody = isEdit && c['body_' + other] && c['body_' + other] !== c['body_' + lang] ? c['body_' + other] : '';
    var hasTr = !!(trTitle || trSummary || trBody);

    box.innerHTML =
        '<div class="adm-form-card cmp-adm-form">' +
        '<h4 class="rc-card-title">' + adminEscapeHtml(t(isEdit ? 'adm_camp_form_edit' : 'adm_camp_form_new')) + '</h4>' +

        // Group 1 — basic info (single set of fields)
        '<fieldset class="cmp-adm-group">' +
        '<legend class="cmp-adm-group-title">' + CMP_ICONS.basic + adminEscapeHtml(t('adm_camp_g_basic')) + '</legend>' +
        '<div class="cmp-adm-row2">' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_title')) + ' *</label>' +
        '<input type="text" id="cmp-f-title" class="adm-input" maxlength="200" value="' + f(mainTitle) + '"></div>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_summary')) + '</label>' +
        '<input type="text" id="cmp-f-summary" class="adm-input" maxlength="500" value="' + f(mainSummary) + '"></div>' +
        '</div>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_body')) + '</label>' +
        '<textarea id="cmp-f-body" class="adm-input adm-textarea" rows="4" maxlength="5000">' + f(mainBody) + '</textarea></div>' +
        '</fieldset>' +

        // Group 2 — scheduling
        '<fieldset class="cmp-adm-group">' +
        '<legend class="cmp-adm-group-title">' + CMP_ICONS.schedule + adminEscapeHtml(t('adm_camp_g_schedule')) + '</legend>' +
        '<div class="cmp-adm-row2">' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_starts')) + ' *</label>' +
        '<input type="datetime-local" id="cmp-f-starts" class="adm-input" value="' + f(isEdit ? _cmpToLocalInput(c.starts_at) : '') + '"></div>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_ends')) + '</label>' +
        '<input type="datetime-local" id="cmp-f-ends" class="adm-input" value="' + f(isEdit && c.ends_at ? _cmpToLocalInput(c.ends_at) : '') + '"></div>' +
        '</div>' +
        '<div class="cmp-adm-hint">' + adminEscapeHtml(t('adm_camp_tz_hint')) + '</div>' +
        '</fieldset>' +

        // Group 3 — image (WebP upload + optional advanced URL)
        '<fieldset class="cmp-adm-group">' +
        '<legend class="cmp-adm-group-title">' + CMP_ICONS.image + adminEscapeHtml(t('adm_camp_g_image')) + '</legend>' +
        '<div class="cmp-adm-image-row">' +
        '<label class="adm-btn adm-btn-ghost" style="cursor:pointer">' + adminEscapeHtml(t('adm_camp_field_image_pick')) +
        '<input type="file" id="cmp-f-image-file" accept="image/jpeg,image/png,image/webp" style="display:none" onchange="campaignImageFileSelected(this)"></label>' +
        '<span id="cmp-f-image-status" class="cmp-adm-hint">' + adminEscapeHtml(t('adm_camp_field_image_hint')) + '</span>' +
        '</div>' +
        '<img id="cmp-f-image-preview" alt="" class="cmp-adm-preview"' + (isEdit && c.image_url ? '' : ' style="display:none;"') +
        ' src="' + (isEdit && c.image_url ? f(_cmpAdminImgUrl(c.image_url)) : '') + '">' +
        '<details class="cmp-adm-advanced"' + (isEdit && c.image_url ? ' open' : '') + '>' +
        '<summary>' + adminEscapeHtml(t('adm_camp_advanced_url')) + '</summary>' +
        '<div class="adm-form-field"><input type="text" id="cmp-f-image-url" class="adm-input" placeholder="https://…" value="' + f(isEdit ? c.image_url : '') + '"></div>' +
        '</details>' +
        '</fieldset>' +

        // Group 4 — registration link (optional external destination, P0 fix).
        // Present in BOTH create and edit; edit prefills the stored value so
        // it survives reopening the form (it is re-fetched from the detail
        // endpoint, never from stale client state).
        '<fieldset class="cmp-adm-group">' +
        '<legend class="cmp-adm-group-title">' + CMP_ICONS.link + adminEscapeHtml(t('adm_camp_g_registration')) + '</legend>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_reg_url')) + '</label>' +
        '<input type="text" id="cmp-f-reg-url" class="adm-input" maxlength="2048" placeholder="https://…" dir="ltr" value="' + f(isEdit ? (c.registration_url || '') : '') + '"></div>' +
        '<div class="cmp-adm-hint">' + adminEscapeHtml(t('adm_camp_field_reg_url_hint')) + '</div>' +
        '</fieldset>' +

        // Group 5 — publish settings (create only; status changes have
        // dedicated actions in the list per the controller state machine)
        (!isEdit ?
        '<fieldset class="cmp-adm-group">' +
        '<legend class="cmp-adm-group-title">' + CMP_ICONS.publish + adminEscapeHtml(t('adm_camp_g_publish')) + '</legend>' +
        '<div class="adm-form-field" style="max-width:240px"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_status')) + '</label>' +
        '<select id="cmp-f-status" class="adm-input">' +
        '<option value="DRAFT" selected>DRAFT</option><option value="PUBLISHED">PUBLISHED</option></select></div>' +
        '</fieldset>' : '') +

        // Group 5 — optional manual translation (collapsible)
        '<details class="cmp-adm-advanced" id="cmp-f-translation"' + (hasTr ? ' open' : '') + '>' +
        '<summary>' + adminEscapeHtml(t('adm_camp_g_translation')) + '</summary>' +
        '<div class="cmp-adm-hint">' + adminEscapeHtml(t('adm_camp_tr_hint')) + '</div>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_title')) + ' (' + (other === 'en' ? 'English' : 'فارسی') + ')</label>' +
        '<input type="text" id="cmp-f-tr-title" class="adm-input" maxlength="200" value="' + f(trTitle) + '"></div>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_summary')) + '</label>' +
        '<input type="text" id="cmp-f-tr-summary" class="adm-input" maxlength="500" value="' + f(trSummary) + '"></div>' +
        '<div class="adm-form-field"><label class="adm-form-label">' + adminEscapeHtml(t('adm_camp_field_body')) + '</label>' +
        '<textarea id="cmp-f-tr-body" class="adm-input adm-textarea" rows="3" maxlength="5000">' + f(trBody) + '</textarea></div>' +
        '</details>' +

        '<div class="adm-form-actions">' +
        '<button class="adm-btn adm-btn-primary" id="cmp-f-save" onclick="campaignFormSubmit()">' + adminEscapeHtml(t('adm_camp_save')) + '</button>' +
        '<button class="adm-btn adm-btn-ghost" onclick="campaignFormClose()">' + adminEscapeHtml(t('adm_camp_cancel')) + '</button>' +
        '</div>' +
        '</div>';
}

function campaignFormClose() {
    var box = document.getElementById('cmp-form-card');
    if (box) { box.innerHTML = ''; box.style.display = 'none'; }
    _cmpEditingId = null;
}

async function campaignFormSubmit() {
    if (!_adminHasPerm('campaigns.manage')) { showAdminToast(t('adm_no_access'), 'error'); return; }
    var g = function (id) { var el = document.getElementById(id); return el ? el.value : ''; };

    // Required-field validation with a visible invalid state (cleared on input).
    var title = g('cmp-f-title').trim();
    if (!title) {
        _cmpMarkInvalid('cmp-f-title');
        showAdminToast(t('adm_camp_field_title'), 'error');
        return;
    }
    var startsIso = _cmpFromLocalInput(g('cmp-f-starts'));
    if (!startsIso) {
        _cmpMarkInvalid('cmp-f-starts');
        showAdminToast(t('adm_camp_field_starts'), 'error');
        return;
    }

    // Registration URL (P0 fix): client-side validation mirrors the server
    // validator (http/https only, no javascript:/data:, no credentials or
    // IP/localhost hosts). Empty clears the link (back to in-app one-tap).
    var regUrl = g('cmp-f-reg-url').trim();
    if (regUrl && !_cmpIsValidRegUrl(regUrl)) {
        _cmpMarkInvalid('cmp-f-reg-url');
        showAdminToast(t('adm_camp_field_reg_url_invalid'), 'error');
        return;
    }

    // Single-field content + optional manual translation (Problem C): the
    // main text is stored in the language it is written in (detected); the
    // optional translation fills the other language columns. Without a
    // translation the ORIGINAL text is what the other-language users see
    // (display fallback) — never a fake or partial translation.
    var payload = _cmpBuildContentPayload(
        title,
        g('cmp-f-summary').trim(),
        g('cmp-f-body'),
        g('cmp-f-tr-title').trim(),
        g('cmp-f-tr-summary').trim(),
        g('cmp-f-tr-body')
    );
    // registration_url MUST be set AFTER the payload object exists — the
    // previous use-before-declaration (PR #88) threw a TypeError on every
    // submit, making the Save button appear dead (no request, no toast).
    payload.registration_url = regUrl || null;
    payload.image_url = g('cmp-f-image-url').trim() || null;
    payload.starts_at = startsIso;
    var endsRaw = g('cmp-f-ends');
    payload.ends_at = endsRaw ? _cmpFromLocalInput(endsRaw) : null;
    if (payload.ends_at && Date.parse(payload.ends_at) <= Date.parse(payload.starts_at)) {
        _cmpMarkInvalid('cmp-f-ends');
        showAdminToast(t('adm_camp_field_ends'), 'error');
        return;
    }
    if (!_cmpEditingId) {
        var st = g('cmp-f-status') || 'DRAFT';
        payload.status = st; // DRAFT | PUBLISHED only (select options)
    }

    // Save state: the button is disabled + relabeled while the request is
    // in-flight (no double submit, clear feedback).
    var saveBtn = document.getElementById('cmp-f-save');
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = t('adm_camp_saving'); }
    try {
        var data = _cmpEditingId
            ? await adminApiFetch('/api/admin/campaigns/' + encodeURIComponent(_cmpEditingId), { method: 'PUT', body: JSON.stringify(payload) })
            : await adminApiFetch('/api/admin/campaigns', { method: 'POST', body: JSON.stringify(payload) });
        if (!data || data.status !== 'success') throw new Error((data && data.message) || 'save failed');
        showAdminToast(t(_cmpEditingId ? 'adm_camp_updated' : 'adm_camp_created'), 'success');
        campaignFormClose();
        loadAdminCampaigns(_cmpEditingId ? _cmpListState.page : 1);
    } catch (e) {
        var msg = (e && e.body && e.body.errors && e.body.errors.length) ? e.body.errors.map(function (x) { return x.field + ': ' + x.message; }).join(' | ') : (e.message || String(e));
        showAdminToast(msg, 'error');
    } finally {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = t('adm_camp_save'); }
    }
}

async function campaignSetStatus(id, target) {
    if (!_adminHasPerm('campaigns.manage')) { showAdminToast(t('adm_no_access'), 'error'); return; }
    try {
        var data = await adminApiFetch('/api/admin/campaigns/' + encodeURIComponent(id) + '/status', { method: 'PUT', body: JSON.stringify({ status: target }) });
        if (!data || data.status !== 'success') throw new Error((data && data.message) || 'failed');
        showAdminToast(t(target === 'PUBLISHED' ? (data.campaign && data.campaign.status === 'PUBLISHED' ? 'adm_camp_published' : 'adm_camp_resumed') : 'adm_camp_stopped'), 'success');
        loadAdminCampaigns();
    } catch (e) {
        showAdminToast(e.message || String(e), 'error');
    }
}

async function campaignDelete(id) {
    if (!_adminHasPerm('campaigns.manage')) { showAdminToast(t('adm_no_access'), 'error'); return; }
    if (!confirm(t('adm_camp_confirm_delete'))) return;
    try {
        var data = await adminApiFetch('/api/admin/campaigns/' + encodeURIComponent(id), { method: 'DELETE' });
        if (!data || data.status !== 'success') throw new Error((data && data.message) || 'failed');
        showAdminToast(t('adm_camp_deleted'), 'success');
        loadAdminCampaigns();
    } catch (e) {
        showAdminToast(e.message || String(e), 'error');
    }
}

async function campaignShowRegistrations(id, page) {
    var box = document.getElementById('cmp-admin-section');
    if (!box) return;
    page = page || 1;
    var panel = document.getElementById('cmp-regs-panel');
    if (!panel) {
        panel = document.createElement('div');
        panel.id = 'cmp-regs-panel';
        box.appendChild(panel);
    }
    panel.innerHTML = '<div class="adm-loading">' + adminEscapeHtml(t('adm_camp_loading')) + '</div>';
    try {
        var data = await adminApiFetch('/api/admin/campaigns/' + encodeURIComponent(id) + '/registrations?page=' + page + '&limit=20');
        if (!data || data.status !== 'success' || !Array.isArray(data.items)) throw new Error((data && data.message) || 'bad response');
        var rows = data.items.map(function (r) {
            var who = [r.first_name, r.last_name].filter(Boolean).join(' ') || (r.username ? '@' + r.username : r.telegram_id);
            return '<tr><td>' + adminEscapeHtml(String(r.id)) + '</td>' +
                '<td>' + adminEscapeHtml(String(r.telegram_id)) + '</td>' +
                '<td>' + adminEscapeHtml(who) + '</td>' +
                '<td>' + adminEscapeHtml(_cmpFmtDate(r.registered_at)) + '</td></tr>';
        }).join('');
        var pager = (data.totalPages && data.totalPages > 1)
            ? '<div style="display:flex;gap:8px;align-items:center;justify-content:center;margin-top:12px">' +
              '<button class="adm-btn-sm adm-btn-ghost" ' + (data.page <= 1 ? 'disabled' : '') + ' onclick="campaignShowRegistrations(\'' + adminEscapeHtml(id) + '\',' + (data.page - 1) + ')">' + adminEscapeHtml(t('adm_camp_prev')) + '</button>' +
              '<span style="opacity:.7;font-size:12px">' + adminEscapeHtml(t('adm_camp_page_of').replace('{page}', String(data.page)).replace('{total}', String(data.totalPages))) + '</span>' +
              '<button class="adm-btn-sm adm-btn-ghost" ' + (data.page >= data.totalPages ? 'disabled' : '') + ' onclick="campaignShowRegistrations(\'' + adminEscapeHtml(id) + '\',' + (data.page + 1) + ')">' + adminEscapeHtml(t('adm_camp_next')) + '</button></div>'
            : '';
        panel.innerHTML = '<div class="rc-card" style="margin-top:16px">' +
            '<h4 class="rc-card-title">' + adminEscapeHtml(t('adm_camp_regs')) + '</h4>' +
            '<div style="font-size:13px;opacity:.8;margin-bottom:10px">' + adminEscapeHtml(t('adm_camp_reg_count')) + ' <b>' + Number(data.registration_count || 0) + '</b></div>' +
            (rows
                ? '<div class="adm-table-wrap"><table class="adm-table"><thead><tr>' +
                  '<th>' + adminEscapeHtml(t('adm_camp_reg_th_id')) + '</th><th>Telegram ID</th>' +
                  '<th>' + adminEscapeHtml(t('adm_camp_reg_th_user')) + '</th>' +
                  '<th>' + adminEscapeHtml(t('adm_camp_reg_th_date')) + '</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
                : '<div class="admin-empty">' + adminEscapeHtml(t('adm_camp_reg_empty')) + '</div>') +
            pager +
            '<div style="display:flex;gap:8px;margin-top:12px">' +
            '<button class="adm-btn adm-btn-ghost" onclick="campaignExportCsv(\'' + adminEscapeHtml(id) + '\')">' + adminEscapeHtml(t('adm_camp_export_csv')) + '</button>' +
            '<button class="adm-btn adm-btn-ghost" onclick="document.getElementById(\'cmp-regs-panel\').remove()">' + adminEscapeHtml(t('adm_camp_close')) + '</button>' +
            '</div></div>';
    } catch (e) {
        panel.innerHTML = '<div class="rc-card"><div class="admin-empty">' + adminEscapeHtml(t('adm_camp_load_error')) +
            '<div style="opacity:.7;font-size:12px;margin-top:6px">' + adminEscapeHtml(e.message || String(e)) + '</div></div></div>';
    }
}

async function campaignExportCsv(id) {
    try {
        if ((typeof getTelegramInitData !== 'function' || !getTelegramInitData()) && typeof ensureTelegramAuthReady === 'function') {
            await ensureTelegramAuthReady(2500).catch(() => false);
        }
        var initData = (typeof getTelegramInitData === 'function') ? getTelegramInitData() : '';
        var res = await fetch((window.API_BASE || '') + '/api/admin/campaigns/' + encodeURIComponent(id) + '/registrations/export', {
            headers: initData ? { 'X-Telegram-Init-Data': initData } : {},
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var blob = await res.blob();
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'campaign-registrations-' + id + '.csv';
        a.click();
        URL.revokeObjectURL(url);
    } catch (e) {
        showAdminToast(t('adm_camp_load_error') + ': ' + (e.message || e), 'error');
    }
}

// ── Campaign image → WebP conversion + upload ──────────────────────────────────
async function campaignImageFileSelected(input) {
    var file = input && input.files && input.files[0];
    var statusEl = document.getElementById('cmp-f-image-status');
    var preview = document.getElementById('cmp-f-image-preview');
    var urlField = document.getElementById('cmp-f-image-url');
    var plan = _cmpImageUploadPlan(file);
    if (!plan.ok) {
        if (plan.code === 'UNSUPPORTED_TYPE' && /svg/i.test(plan.type || '')) {
            showAdminToast(t('adm_camp_img_err_svg'), 'error');
        } else if (plan.code === 'TOO_LARGE_INPUT') {
            showAdminToast(t('adm_camp_img_err_big'), 'error');
        } else {
            showAdminToast(t('adm_camp_img_err_type'), 'error');
        }
        input.value = '';
        return;
    }
    if (statusEl) statusEl.textContent = t(plan.mode === 'passthrough' ? 'adm_camp_field_image_hint' : 'adm_camp_field_image_converting');
    try {
        var blob = file; // passthrough: already a small valid WebP
        if (plan.mode === 'convert') {
            blob = await _cmpConvertToWebpBlob(file);
            if (!blob || blob.type !== 'image/webp') throw { code: 'WEBP_UNSUPPORTED' };
            if (blob.size > 512000) throw { code: 'TOO_LARGE_OUTPUT' };
        }
        var dataUri = await new Promise(function (resolve, reject) {
            var fr = new FileReader();
            fr.onload = function () { resolve(String(fr.result)); };
            fr.onerror = function () { reject(new Error('read failed')); };
            fr.readAsDataURL(blob);
        });
        var resp = await adminApiFetch('/api/admin/campaigns/upload-image', {
            method: 'POST',
            body: JSON.stringify({ data_uri: dataUri }),
        });
        if (!resp || resp.status !== 'success' || !resp.url) throw { code: 'UPLOAD_FAILED', message: (resp && resp.message) || '' };
        // Only the WebP URL is stored as the campaign image — the original
        // JPG/PNG never leaves the browser and is never uploaded.
        if (urlField) urlField.value = resp.url;
        if (preview) { preview.src = _cmpAdminImgUrl(resp.url); preview.style.display = ''; }
        if (statusEl) statusEl.textContent = t('adm_camp_img_converted');
        showAdminToast(t('adm_camp_img_converted'), 'success');
    } catch (e) {
        var code = (e && e.code) || '';
        var key = code === 'WEBP_UNSUPPORTED' ? 'adm_camp_img_err_convert'
            : code === 'TOO_LARGE_OUTPUT' ? 'adm_camp_img_err_size'
            : 'adm_camp_img_err_upload';
        showAdminToast(t(key) + (e && e.message && code === 'UPLOAD_FAILED' ? ': ' + e.message : ''), 'error');
        if (statusEl) statusEl.textContent = t('adm_camp_field_image_hint');
        input.value = '';
    }
}

async function _cmpConvertToWebpBlob(file) {
    var bitmap = await createImageBitmap(file);
    var canvas = document.createElement('canvas');
    canvas.width = bitmap.width;   // dimensions preserved — never resized
    canvas.height = bitmap.height;
    var ctx = canvas.getContext('2d');
    // No background fill: PNG alpha channel is preserved as WebP alpha.
    ctx.drawImage(bitmap, 0, 0);
    if (bitmap.close) bitmap.close();
    var blob = null;
    for (var i = 0; i < CMP_WEBP_QUALITIES.length; i++) {
        var b = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/webp', CMP_WEBP_QUALITIES[i]); });
        if (!b) continue;
        if (b.type !== 'image/webp') throw { code: 'WEBP_UNSUPPORTED' }; // browser fell back to PNG
        blob = b;
        if (b.size <= 512000) break; // fits the storage cap — stop early (best quality)
    }
    return blob; // may still be > cap at floor quality → caller rejects (no destructive resize)
}

// ── Exports (onclick handlers) ────────────────────────────────────────────
window.loadAdminCampaigns = loadAdminCampaigns;
window.cmpSearchApply = cmpSearchApply;
window.cmpSearchClear = cmpSearchClear;
window.cmpFilterApply = cmpFilterApply;
window.cmpFiltersReset = cmpFiltersReset;
window.campaignFormOpen = campaignFormOpen;
window.campaignFormClose = campaignFormClose;
window.campaignFormSubmit = campaignFormSubmit;
window.campaignSetStatus = campaignSetStatus;
window.campaignDelete = campaignDelete;
window.campaignShowRegistrations = campaignShowRegistrations;
window.campaignExportCsv = campaignExportCsv;
window.campaignImageFileSelected = campaignImageFileSelected;

// ═══════════════════════════════════════════════════════════════════════
// PHASE 8: VPN Reward Purchases — Admin Queue
// ═══════════════════════════════════════════════════════════════════════

var _vpnPurchasesFilter = 'pending';
var _vpnPurchasesSeq = 0;

async function loadVpnPurchases() {
    const tbody = document.getElementById('vpn-purchases-body');
    if (!tbody) return;
    const token = _adminLoadToken;
    const seq = ++_vpnPurchasesSeq;
    const activeFilter = _vpnPurchasesFilter;
    tbody.innerHTML = '<tr><td colspan="8" class="adm-loading">' + adminEscapeHtml(t('adm_loading')) + '</td></tr>';
    try {
        const url = activeFilter && activeFilter !== 'all'
            ? '/api/admin/reward-purchases?status=' + encodeURIComponent(activeFilter)
            : '/api/admin/reward-purchases';
        const resp = await adminApiFetch(url);
        if (_isLoadTokenStale(token) || seq !== _vpnPurchasesSeq) return;
        if (resp?.status === 'success' && Array.isArray(resp.purchases)) {
            renderVpnPurchases(resp.purchases);
        } else {
            tbody.innerHTML = '<tr><td colspan="8" class="adm-loading">' + adminErrorState(t('adm_rc_load_error'), 'loadVpnPurchases') + '</td></tr>';
        }
    } catch (e) {
        if (_isLoadTokenStale(token) || seq !== _vpnPurchasesSeq) return;
        tbody.innerHTML = '<tr><td colspan="8" class="adm-loading">' + adminErrorState(t('adm_rc_load_error'), 'loadVpnPurchases') + '</td></tr>';
        console.error('loadVpnPurchases:', e);
    }
}

// SVG icon helpers for admin VPN panel (no emoji)
var VPN_ICONS = {
  user: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  box: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>',
  cost: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v12M15 9.5a3 3 0 0 0-3-1.5 3 3 0 0 0 0 6 3 3 0 0 0 3-1.5"/></svg>',
  clock: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  tracking: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  calendar: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
  send: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>',
  shield: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
};

// SECURITY (F-01): user display names come from attacker-controlled Telegram
// profile fields. They must never enter JS-string / attribute / markup
// contexts — only textContent.
function vpnUserDisplay(p) {
    return p.username ? '@' + p.username : (p.display_name || p.user_id);
}

var _vpnPurchaseRowMap = {};

function renderVpnPurchases(purchases) {
    const tbody = document.getElementById('vpn-purchases-body');
    if (!tbody) return;
    if (!purchases.length) {
        tbody.innerHTML = '<tr><td colspan="8" class="adm-loading">موردی یافت نشد</td></tr>';
        return;
    }
    var statusConfig = {
        pending:   { label: 'در انتظار ارسال', cls: 'vpn-st-pending' },
        fulfilled: { label: 'ارسال شده',      cls: 'vpn-st-fulfilled' },
        cancelled: { label: 'لغو شده',        cls: 'vpn-st-cancelled' },
        failed:    { label: 'خطا / Retry',   cls: 'vpn-st-failed' },
    };
    var rowMap = {};
    tbody.innerHTML = purchases.map(function (p) {
        var userDisplay = vpnUserDisplay(p);
        var dateStr = p.created_at ? adminFormatDate(p.created_at) : '—';
        var durationLabel = p.duration_days >= 30 ? '۱ ماه' : '۷ روز';
        var st = statusConfig[p.status] || { label: p.status, cls: '' };
        var statusHtml = '<span class="vpn-status-pill ' + st.cls + '">' + st.label + '</span>';
        var actionHtml = '';
        if (p.status === 'pending') {
            rowMap[String(p.id)] = p;
            // SECURITY (F-01): no inline onclick — the button addresses its
            // purchase by numeric id only; the delegated listener below passes
            // the purchase OBJECT to openVpnSendModal, so user data never
            // enters a JS-string or attribute context.
            actionHtml = '<button class="adm-action-btn adm-action-fulfill" data-vpn-purchase-id="' + Number(p.id) + '">' + VPN_ICONS.send + ' ارسال لینک</button>';
        } else if (p.status === 'fulfilled') {
            actionHtml = '<span class="vpn-status-pill vpn-st-fulfilled">' + VPN_ICONS.check + ' ارسال شد</span>';
        }
        return '<tr>' +
            '<td><span class="adm-cell-icon">' + VPN_ICONS.user + '</span> ' + escapeHtmlAdmin(userDisplay) + '</td>' +
            '<td><span class="adm-cell-icon">' + VPN_ICONS.shield + '</span> ' + escapeHtmlAdmin(p.plan_name || ('VPN ' + (p.vpn_gb || '?') + 'GB')) + '</td>' +
            '<td><span class="adm-cell-icon">' + VPN_ICONS.cost + '</span> ' + (p.cost_ab || '?') + ' AB</td>' +
            '<td><span class="adm-cell-icon">' + VPN_ICONS.clock + '</span> ' + durationLabel + '</td>' +
            '<td><span class="adm-cell-icon">' + VPN_ICONS.tracking + '</span> <code class="adm-tracking">' + escapeHtmlAdmin(p.tracking_id || '—') + '</code></td>' +
            '<td><span class="adm-cell-icon">' + VPN_ICONS.calendar + '</span> ' + dateStr + '</td>' +
            '<td>' + statusHtml + '</td>' +
            '<td>' + actionHtml + '</td>' +
            '</tr>';
    }).join('');
    _vpnPurchaseRowMap = rowMap;
    // SECURITY (F-01): one delegated click listener per tbody (guarded against
    // duplicate binding on re-renders). Handlers are bound with addEventListener —
    // never through inline onclick attributes.
    if (!tbody.__vpnClickDelegated) {
        tbody.__vpnClickDelegated = true;
        tbody.addEventListener('click', function (ev) {
            var btn = ev.target && ev.target.closest ? ev.target.closest('button[data-vpn-purchase-id]') : null;
            if (!btn) return;
            var id = btn.getAttribute('data-vpn-purchase-id');
            var p = _vpnPurchaseRowMap && _vpnPurchaseRowMap[String(id)];
            if (p && p.status === 'pending') openVpnSendModal(p);
        });
    }
}

// ── VPN Send Link Modal ──
var _vpnModalPurchaseId = null;

// SECURITY (F-01, stored XSS fix): the modal is built exclusively with
// document.createElement; EVERY user-derived value (display name, plan name,
// tracking id, cost, duration) is rendered via textContent; all handlers are
// bound with addEventListener. User data never enters innerHTML, JS strings
// or inline handlers. innerHTML is used only for the static, developer-authored
// VPN_ICONS svg constants and the static close-button svg.
function openVpnSendModal(purchase) {
    if (!purchase) return;
    _vpnModalPurchaseId = purchase.id;
    var existing = document.getElementById('vpn-send-modal');
    if (existing) existing.remove();

    var userDisplay = vpnUserDisplay(purchase);
    var planName = String(purchase.plan_name || '');
    var trackingId = String(purchase.tracking_id || '');
    var costAb = purchase.cost_ab || 0;
    var durationLabel = purchase.duration_days >= 30 ? '۱ ماه' : '۷ روز';

    function el(tag, className) {
        var e = document.createElement(tag);
        if (className) e.className = className;
        return e;
    }
    // <span> label containing only the static icon constant + static Persian text
    function iconLabel(iconKey, text) {
        var s = el('span');
        s.innerHTML = VPN_ICONS[iconKey] + ' ' + text; // static trusted constants only
        return s;
    }

    var modal = el('div');
    modal.id = 'vpn-send-modal';
    modal.className = 'daily-checkin-modal';
    modal.setAttribute('dir', 'rtl');

    var overlay = el('div', 'dcm-overlay');
    overlay.addEventListener('click', closeVpnSendModal);

    var sheet = el('div', 'dcm-sheet vpn-confirm-sheet');

    var header = el('div', 'dcm-header');
    var title = el('h3');
    title.textContent = 'ارسال VPN';
    header.appendChild(title);
    var closeBtn = el('button', 'dcm-close');
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    closeBtn.addEventListener('click', closeVpnSendModal);
    header.appendChild(closeBtn);

    var bodyWrap = el('div', 'vpn-confirm-body');
    function fieldRow(iconKey, labelText) {
        var r = el('div', 'vpn-confirm-row');
        r.appendChild(iconLabel(iconKey, labelText + ':'));
        var v = el('strong');
        r.appendChild(v);
        bodyWrap.appendChild(r);
        return v;
    }
    var userValue = fieldRow('user', 'کاربر');
    var planValue = fieldRow('shield', 'بسته');
    var costValue = fieldRow('cost', 'هزینه');
    var durationValue = fieldRow('clock', 'اعتبار');
    var trackingValue = fieldRow('tracking', 'کد رهگیری');
    userValue.textContent = String(userDisplay);
    planValue.textContent = planName;
    costValue.textContent = costAb + ' AB';
    durationValue.textContent = durationLabel;
    trackingValue.textContent = trackingId;

    var linkWrap = el('div');
    linkWrap.setAttribute('style', 'margin-top:12px;width:100%;');
    var linkLabel = el('label');
    linkLabel.setAttribute('style', 'font-size:12px;color:rgba(255,255,255,0.5);display:block;margin-bottom:6px;');
    linkLabel.innerHTML = VPN_ICONS.send + ' لینک VPN:'; // static constant
    var linkInput = el('input');
    linkInput.setAttribute('type', 'text');
    linkInput.id = 'vpn-link-input';
    linkInput.setAttribute('placeholder', 'https://...');
    linkInput.setAttribute('style', 'width:100%;padding:10px 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.15);background:rgba(255,255,255,0.05);color:#fff;font-size:14px;box-sizing:border-box;');
    linkWrap.appendChild(linkLabel);
    linkWrap.appendChild(linkInput);
    bodyWrap.appendChild(linkWrap);

    var actions = el('div', 'vpn-confirm-actions');
    var cancelBtn = el('button', 'vpn-cancel-btn');
    cancelBtn.textContent = 'انصراف';
    cancelBtn.addEventListener('click', closeVpnSendModal);
    var sendBtn = el('button', 'vpn-confirm-btn');
    sendBtn.innerHTML = VPN_ICONS.send + ' ارسال برای کاربر'; // static constant
    sendBtn.addEventListener('click', sendVpnLink);
    actions.appendChild(cancelBtn);
    actions.appendChild(sendBtn);

    sheet.appendChild(header);
    sheet.appendChild(bodyWrap);
    sheet.appendChild(actions);
    modal.appendChild(overlay);
    modal.appendChild(sheet);
    document.body.appendChild(modal);
    requestAnimationFrame(function() { modal.classList.add('visible'); });
}

function closeVpnSendModal() {
    var modal = document.getElementById('vpn-send-modal');
    if (!modal) return;
    modal.classList.remove('visible');
    setTimeout(function() { modal.remove(); }, 250);
}

var _vpnSendInFlight = false;
async function sendVpnLink() {
    if (_vpnSendInFlight) return;
    var linkInput = document.getElementById('vpn-link-input');
    var vpnLink = linkInput ? linkInput.value.trim() : '';
    if (!vpnLink || vpnLink.length < 10) {
        alert('لطفاً لینک VPN معتبر وارد کنید (حداقل ۱۰ کاراکتر).');
        return;
    }
    if (!confirm('ارسال لینک برای کاربر تأیید می‌شود؟')) return;
    _vpnSendInFlight = true;
    try {
        var resp = await adminApiFetch('/api/admin/reward-purchases/' + _vpnModalPurchaseId + '/fulfill', {
            method: 'POST',
            body: JSON.stringify({ vpn_link: vpnLink })
        });
        if (resp && resp.status === 'success') {
            closeVpnSendModal();
            loadVpnPurchases();
        } else {
            alert('خطا: ' + (resp && resp.message ? resp.message : 'ارسال ناموفق بود') + (resp && resp.code === 'TELEGRAM_SEND_FAILED' ? '\n\nPurchase در وضعیت pending باقی مانده. می‌توانید دوباره تلاش کنید.' : ''));
        }
    } catch (e) {
        alert('خطا در برقراری ارتباط: ' + (e.message || e));
    } finally {
        _vpnSendInFlight = false;
    }
}

function filterVpnPurchases(status, btn) {
    _vpnPurchasesFilter = status;
    document.querySelectorAll('#vpn-purchases-filter .adm-filter-btn').forEach(function (b) {
        b.classList.remove('active');
    });
    if (btn) btn.classList.add('active');
    loadVpnPurchases();
}

function escapeHtmlAdmin(s) {
    if (!s) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Hook into admin section switcher
(function () {
    const orig = window.switchAdminSection;
    if (typeof orig === 'function') {
        window.switchAdminSection = function (section, btn) {
            orig(section, btn);
            if (section === 'vpn-purchases') loadVpnPurchases();
        };
    }
})();
