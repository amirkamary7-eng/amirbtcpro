// tgcloud/lib/cascades.js
// Software Foreign Key Enforcement & Resumable, Idempotent Cascade Operations
// for AmirBTC on Telegram Serverless SQLite.

import { getParentConstraintsForChild } from "./fk-registry.js";
import { buildRefundMatchPredicate, validateRefundTxRecord } from "./wallet-ledger.js";

/**
 * Computes SHA-256 hex digest using standard WebCrypto (supported in Telegram Serverless & Node.js).
 */
export async function computeSha256Hex(inputStr) {
  const enc = new TextEncoder();
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(String(inputStr)));
  const bytes = new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Validates that all parent rows exist before inserting/updating a child row.
 * Throws a deterministic FOREIGN_KEY_VIOLATION error if any required parent is missing.
 */
export async function assertParentExists(db, childTable, rowData, options = {}) {
  const p = options.prefix || "";
  const rules = getParentConstraintsForChild(childTable);

  for (const rule of rules) {
    const val = rowData[rule.childColumn];
    if (val === undefined || val === null) {
      if (!rule.nullable) {
        throw new Error(
          `FOREIGN_KEY_VIOLATION [${rule.name}]: Non-nullable column ${childTable}.${rule.childColumn} cannot be NULL`
        );
      }
      continue;
    }

    const parentRow = await db.get(
      `SELECT 1 AS ok FROM ${p}${rule.parentTable} WHERE ${rule.parentColumn} = :val LIMIT 1`,
      { ":val": val }
    );

    if (!parentRow) {
      throw new Error(
        `FOREIGN_KEY_VIOLATION [${rule.name}]: Parent row ${rule.parentTable}.${rule.parentColumn}=${val} does not exist for ${childTable}.${rule.childColumn}`
      );
    }
  }
  return true;
}

export async function cascadeDeleteTicket(db, ticketId, options = {}) {
  const p = options.prefix || "";
  const id = String(ticketId);

  const replies = await db.run(
    `DELETE FROM ${p}ticket_replies WHERE ticket_id = :id`,
    { ":id": id }
  );
  const ticket = await db.run(
    `DELETE FROM ${p}tickets WHERE id = :id`,
    { ":id": id }
  );

  return {
    deletedTickets: ticket.rowsAffected || 0,
    deletedReplies: replies.rowsAffected || 0,
  };
}

export async function cascadeDeleteAdCampaign(db, campaignId, options = {}) {
  const p = options.prefix || "";
  const id = String(campaignId);

  const ch = await db.run(`DELETE FROM ${p}ad_channels WHERE campaign_id = :id`, { ":id": id });
  const msg = await db.run(`DELETE FROM ${p}ad_messages WHERE campaign_id = :id`, { ":id": id });
  const pop = await db.run(`DELETE FROM ${p}ad_popups WHERE campaign_id = :id`, { ":id": id });
  const camp = await db.run(`DELETE FROM ${p}ad_campaigns WHERE id = :id`, { ":id": id });

  return {
    deletedCampaigns: camp.rowsAffected || 0,
    deletedChannels: ch.rowsAffected || 0,
    deletedMessages: msg.rowsAffected || 0,
    deletedPopups: pop.rowsAffected || 0,
  };
}

export async function cascadeDeletePromoCampaign(db, campaignId, options = {}) {
  const p = options.prefix || "";
  const id = String(campaignId);

  const regs = await db.run(
    `DELETE FROM ${p}promo_campaign_registrations WHERE campaign_id = :id`,
    { ":id": id }
  );
  const camp = await db.run(
    `DELETE FROM ${p}promo_campaigns WHERE id = :id`,
    { ":id": id }
  );

  return {
    deletedCampaigns: camp.rowsAffected || 0,
    deletedRegistrations: regs.rowsAffected || 0,
  };
}

export async function cascadeDeleteRewardLibraryItem(db, rewardId, options = {}) {
  const p = options.prefix || "";
  const id = Number(rewardId);

  const nulledTiers = await db.run(
    `UPDATE ${p}referral_reward_tiers SET reward_library_id = NULL, updated_at = unixepoch() WHERE reward_library_id = :id`,
    { ":id": id }
  );
  const nulledMissions = await db.run(
    `UPDATE ${p}mission_rewards SET reward_library_id = NULL, updated_at = unixepoch() WHERE reward_library_id = :id`,
    { ":id": id }
  );
  const del = await db.run(
    `DELETE FROM ${p}reward_library WHERE id = :id`,
    { ":id": id }
  );

  return {
    deletedRewards: del.rowsAffected || 0,
    nulledTiers: nulledTiers.rowsAffected || 0,
    nulledMissions: nulledMissions.rowsAffected || 0,
  };
}

export async function cascadeDeleteProfileCosmetic(db, cosmeticId, options = {}) {
  const p = options.prefix || "";
  const id = String(cosmeticId);

  const owners = await db.get(
    `SELECT COUNT(*) AS cnt FROM ${p}user_cosmetic_ownership WHERE cosmetic_id = :id`,
    { ":id": id }
  );
  if (owners && Number(owners.cnt) > 0 && !options.forceCascade) {
    throw new Error(
      `FOREIGN_KEY_RESTRICT [fk_user_cosmetic_ownership_cosmetic]: Cannot delete profile_cosmetics.id=${id} while ${owners.cnt} ownership record(s) exist`
    );
  }

  let deletedOwnerships = 0;
  if (options.forceCascade) {
    const r = await db.run(
      `DELETE FROM ${p}user_cosmetic_ownership WHERE cosmetic_id = :id`,
      { ":id": id }
    );
    deletedOwnerships = r.rowsAffected || 0;
  }

  const del = await db.run(
    `DELETE FROM ${p}profile_cosmetics WHERE id = :id`,
    { ":id": id }
  );

  return {
    deletedCosmetics: del.rowsAffected || 0,
    deletedOwnerships,
  };
}

export async function cascadeDeleteWheelSpin(db, spinId, options = {}) {
  const p = options.prefix || "";
  const id = Number(spinId);

  const nulled = await db.run(
    `UPDATE ${p}wheel_history SET spin_id = NULL WHERE spin_id = :id`,
    { ":id": id }
  );
  const del = await db.run(
    `DELETE FROM ${p}wheel_spins WHERE id = :id`,
    { ":id": id }
  );

  return {
    deletedSpins: del.rowsAffected || 0,
    nulledHistoryRows: nulled.rowsAffected || 0,
  };
}

/**
 * Resumable, idempotent state machine for deleting a user account without assuming
 * multi-statement SQLite transactions.
 *
 * Safety invariants:
 * 1. Preconditions and non-financial child cleanups execute BEFORE any balance burn or
 *    financial table deletion. If an error occurs during precondition check or child cleanup,
 *    the user's wallet balance remains 100% intact.
 * 2. Tombstone is recorded in `deleted_users` so that if an interruption occurs mid-flight,
 *    re-invoking `cascadeDeleteUser(db, telegramId)` resumes and completes the deletion
 *    even if `users` or some child rows were already removed.
 * 3. Referral anti-abuse pairs are hashed with SHA-256 (`pair_hash`) so no cleartext PII is leaked.
 */
export async function cascadeDeleteUser(db, telegramId, options = {}) {
  const p = options.prefix || "";
  const uid = String(telegramId);
  const rawEpoch = options.nowSec ?? options.deletionEpoch;
  const deletionEpoch = Number.isFinite(Number(rawEpoch)) && Number(rawEpoch) > 0
    ? Math.floor(Number(rawEpoch))
    : Math.floor(Date.now() / 1000);
  const leaseDurationSec = Math.max(5, Number(options.leaseDurationSec || 30));
  const leaseUntil = deletionEpoch + leaseDurationSec;
  const claimOwner = String(
    options.claimOwner || `del_${uid}_${deletionEpoch}_${Math.random().toString(36).slice(2, 8)}`
  );
  const claimId = `claim:acct_del:${uid}`;
  const tombstoneId = options.tombstoneId || `deleted:${uid}`;
  const failAfterStep = options.failAfterStep || null;

  const user = await db.get(
    `SELECT * FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": uid }
  );
  const existingTombstone = await db.get(
    `SELECT * FROM ${p}deleted_users WHERE telegram_id = :uid`,
    { ":uid": uid }
  );

  if (!user && !existingTombstone) {
    return { ok: false, reason: "USER_NOT_FOUND", telegramId: uid };
  }

  // Preflight: Fail-closed server-side maintenance lock check BEFORE any mutation
  const lockRow = await db.get(
    `SELECT id, title, sections FROM ${p}app_content WHERE id = 'ledger_maintenance_lock'`,
    {}
  );
  if (lockRow && String(lockRow.title || "").toUpperCase() === "LOCKED") {
    let lockMeta = null;
    try {
      lockMeta = typeof lockRow.sections === "string" ? JSON.parse(lockRow.sections) : lockRow.sections;
    } catch {
      lockMeta = null;
    }
    const exp = lockMeta && lockMeta.expires_at != null ? Number(lockMeta.expires_at) : null;
    if (exp === null || !Number.isFinite(exp) || exp > deletionEpoch) {
      return {
        ok: false,
        reason: "LEDGER_MAINTENANCE_LOCKED",
        code: "LEDGER_MAINTENANCE_LOCKED",
        message: "Financial and account deletion operations are suspended during active maintenance",
      };
    }
  }

  if (options.failBeforePreconditions) {
    throw new Error("CASCADE_PRECONDITION_FAILED: Simulated precondition failure before any mutation");
  }

  const activeEtlLockExistsSql = `EXISTS (
    SELECT 1 FROM ${p}app_content l
    WHERE l.id = 'ledger_maintenance_lock'
      AND UPPER(l.title) = 'LOCKED'
      AND (
        json_valid(l.sections) = 0
        OR json_extract(l.sections, '$.expires_at') IS NULL
        OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
      )
  )`;

  const activeClaimOwnershipFenceSql = `EXISTS (
    SELECT 1 FROM ${p}app_content c
    WHERE c.id = :claimId
      AND UPPER(c.title) = 'LOCKED'
      AND json_valid(c.sections) = 1
      AND json_extract(c.sections, '$.owner') = :owner
      AND CAST(json_extract(c.sections, '$.generation') AS INTEGER) = :gen
      AND CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec
  )`;

  // Step 0: Atomic claim acquisition / expired-lease takeover in app_content (`claim:acct_del:<uid>`)
  const claimAcquireRes = await db.run(
    `INSERT INTO ${p}app_content (id, title, sections, version, updated_at, updated_by)
     SELECT :claimId, 'LOCKED',
       json_object(
         'owner', :owner,
         'generation', 1,
         'state', 'PENDING',
         'lease_until', :leaseUntil,
         'uid', :uid
       ),
       '56', :nowSec, :owner
     FROM (SELECT 1)
     WHERE NOT ${activeEtlLockExistsSql}
     ON CONFLICT(id) DO UPDATE SET
       title = 'LOCKED',
       sections = json_object(
         'owner', :owner,
         'generation', COALESCE(
           CASE WHEN json_valid(${p}app_content.sections) = 1
             THEN CAST(json_extract(${p}app_content.sections, '$.generation') AS INTEGER)
             ELSE 0
           END,
           0
         ) + 1,
         'state', 'PENDING',
         'lease_until', :leaseUntil,
         'uid', :uid
       ),
       updated_at = :nowSec,
       updated_by = :owner
     WHERE (
       UPPER(${p}app_content.title) != 'LOCKED'
       OR (
         json_valid(${p}app_content.sections) = 1
         AND json_extract(${p}app_content.sections, '$.lease_until') IS NOT NULL
         AND CAST(json_extract(${p}app_content.sections, '$.lease_until') AS INTEGER) <= :nowSec
       )
       OR (
         json_valid(${p}app_content.sections) = 1
         AND json_extract(${p}app_content.sections, '$.owner') = :owner
       )
     )
     AND NOT ${activeEtlLockExistsSql}`,
    {
      ":claimId": claimId,
      ":owner": claimOwner,
      ":leaseUntil": leaseUntil,
      ":uid": uid,
      ":nowSec": deletionEpoch,
    }
  );

  if (Number(claimAcquireRes?.rowsAffected ?? claimAcquireRes?.changes ?? 0) === 0) {
    const activeLockNow = await db.get(
      `SELECT id, title FROM ${p}app_content l
       WHERE l.id = 'ledger_maintenance_lock'
         AND UPPER(l.title) = 'LOCKED'
         AND (
           json_valid(l.sections) = 0
           OR json_extract(l.sections, '$.expires_at') IS NULL
           OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
         )`,
      { ":nowSec": deletionEpoch }
    );
    if (activeLockNow) {
      return {
        ok: false,
        reason: "LEDGER_MAINTENANCE_LOCKED",
        code: "LEDGER_MAINTENANCE_LOCKED",
        message: "Financial and account deletion operations are suspended during active maintenance",
      };
    }
    return {
      ok: false,
      reason: "ACCOUNT_DELETION_IN_PROGRESS",
      code: "ACCOUNT_DELETION_IN_PROGRESS",
      message: "Account deletion is already in progress for this user",
    };
  }

  const claimRow = await db.get(
    `SELECT id, title, sections FROM ${p}app_content WHERE id = :claimId`,
    { ":claimId": claimId }
  );
  let claimGeneration = 1;
  try {
    const parsedClaim = claimRow?.sections ? JSON.parse(claimRow.sections) : null;
    if (parsedClaim && Number.isFinite(Number(parsedClaim.generation))) {
      claimGeneration = Number(parsedClaim.generation);
    }
  } catch {
    claimGeneration = 1;
  }

  const claimBindParams = {
    ":claimId": claimId,
    ":owner": claimOwner,
    ":gen": claimGeneration,
    ":nowSec": deletionEpoch,
  };

  function buildClaimLostResult() {
    return {
      ok: false,
      reason: "ACCOUNT_DELETION_CLAIM_LOST",
      code: "ACCOUNT_DELETION_CLAIM_LOST",
      message: "Account deletion claim lease expired or generation was superseded by another worker",
      telegramId: uid,
      claimOwner,
      claimGeneration,
    };
  }

  async function isClaimStillOwned() {
    const owned = await db.get(
      `SELECT id FROM ${p}app_content c
       WHERE c.id = :claimId
         AND UPPER(c.title) = 'LOCKED'
         AND json_valid(c.sections) = 1
         AND json_extract(c.sections, '$.owner') = :owner
         AND CAST(json_extract(c.sections, '$.generation') AS INTEGER) = :gen
         AND CAST(json_extract(c.sections, '$.lease_until') AS INTEGER) > :nowSec`,
      claimBindParams
    );
    return Boolean(owned);
  }

  // Step 1: Preserve anti-abuse referral pairs & invitee lifetime hash in claimed_referral_pairs
  const refRows = await db.all(
    `SELECT inviter_id, invitee_id FROM ${p}referrals WHERE inviter_id = :uid OR invitee_id = :uid`,
    { ":uid": uid }
  );
  const refAsInvitee = refRows.find((r) => String(r.invitee_id) === uid);
  for (const r of refRows) {
    const pairHash = await computeSha256Hex(`${r.inviter_id}:${r.invitee_id}`);
    const pairRes = await db.run(
      `INSERT OR IGNORE INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
       SELECT :ph, 'pair', :nowSec
       FROM (SELECT 1)
       WHERE ${activeClaimOwnershipFenceSql}`,
      { ":ph": pairHash, ...claimBindParams }
    );
    if (Number(pairRes?.rowsAffected ?? pairRes?.changes ?? 0) === 0 && !(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
  }
  if (refAsInvitee) {
    const inviteeHash = await computeSha256Hex(`INVITEE:${uid}`);
    const invHashRes = await db.run(
      `INSERT OR IGNORE INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
       SELECT :phInv, 'invitee', :nowSec
       FROM (SELECT 1)
       WHERE ${activeClaimOwnershipFenceSql}`,
      { ":phInv": inviteeHash, ...claimBindParams }
    );
    if (Number(invHashRes?.rowsAffected ?? invHashRes?.changes ?? 0) === 0 && !(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
  }
  if (!(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }
  if (failAfterStep === "record_referral_hashes") {
    throw new Error("CASCADE_INTERRUPTED_AT_record_referral_hashes");
  }

  // Step 2: Record resumable tombstone in deleted_users (preserving previous_inviter_id on retries)
  const tombRes = await db.run(
    `INSERT INTO ${p}deleted_users (telegram_id, previous_inviter_id, deleted_at, cooldown_until)
     SELECT :uid, :prevInv, :nowSec, :nowSec + 1296000
     FROM (SELECT 1)
     WHERE ${activeClaimOwnershipFenceSql}
     ON CONFLICT(telegram_id) DO UPDATE SET
       previous_inviter_id = COALESCE(excluded.previous_inviter_id, ${p}deleted_users.previous_inviter_id),
       deleted_at = :nowSec,
       cooldown_until = :nowSec + 1296000
     WHERE ${activeClaimOwnershipFenceSql}`,
    {
      ":uid": uid,
      ":prevInv": refAsInvitee ? refAsInvitee.inviter_id : null,
      ...claimBindParams,
    }
  );
  if (Number(tombRes?.rowsAffected ?? tombRes?.changes ?? 0) === 0 || !(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }
  if (failAfterStep === "record_tombstone") {
    throw new Error("CASCADE_INTERRUPTED_AT_record_tombstone");
  }

  // Step 3: Nullify all nullable foreign keys pointing to users.telegram_id or user's membership_requests
  const fkNullifyStatements = [
    `UPDATE ${p}membership_users
     SET approved_by = NULL
     WHERE approved_by = :uid
       AND ${activeClaimOwnershipFenceSql}`,
    `UPDATE ${p}membership_requests
     SET reviewed_by = NULL
     WHERE reviewed_by = :uid
       AND ${activeClaimOwnershipFenceSql}`,
    `UPDATE ${p}analyses
     SET author_id = NULL
     WHERE author_id = :uid
       AND ${activeClaimOwnershipFenceSql}`,
    `UPDATE ${p}membership_rule_acceptances
     SET request_id = NULL
     WHERE request_id IN (SELECT id FROM ${p}membership_requests WHERE telegram_id = :uid)
       AND ${activeClaimOwnershipFenceSql}`,
  ];
  for (const fkSql of fkNullifyStatements) {
    const fkRes = await db.run(fkSql, { ":uid": uid, ...claimBindParams });
    if (Number(fkRes?.rowsAffected ?? fkRes?.changes ?? 0) === 0 && !(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
  }
  if (!(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }
  if (failAfterStep === "nullify_fks") {
    throw new Error("CASCADE_INTERRUPTED_AT_nullify_fks");
  }

  // Step 4A: Settle open `pending_refunds` ('pending' / 'processing') BEFORE delete_children,
  // burn_balance, and archive_ledger so unsettled refunds are credited -> burned -> archived.
  // Fail closed on maintenance lock, claim loss, missing/mismatched debit tx, or split-ref conflict.
  async function checkMaintenanceLockActive() {
    const activeLock = await db.get(
      `SELECT id, title FROM ${p}app_content l
       WHERE l.id = 'ledger_maintenance_lock'
         AND UPPER(l.title) = 'LOCKED'
         AND (
           json_valid(l.sections) = 0
           OR json_extract(l.sections, '$.expires_at') IS NULL
           OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
         )`,
      { ":nowSec": deletionEpoch }
    );
    if (!activeLock) return false;
    await db.run(
      `UPDATE ${p}app_content
       SET title = 'UNLOCKED',
           sections = json_set(sections, '$.state', 'ABORTED', '$.lease_until', :nowSec),
           updated_at = :nowSec
       WHERE id = :claimId
         AND json_valid(sections) = 1
         AND json_extract(sections, '$.owner') = :owner
         AND CAST(json_extract(sections, '$.generation') AS INTEGER) = :gen`,
      claimBindParams
    );
    return true;
  }

  const openPendingRows =
    (await db.all(
      `SELECT * FROM ${p}pending_refunds
       WHERE user_id = :uid
         AND status IN ('pending', 'processing')
       ORDER BY id ASC`,
      { ":uid": uid }
    )) || [];

  let settledPendingRefunds = 0;
  let settledPendingRefundAmount = 0;

  for (const pref of openPendingRows) {
    if (await checkMaintenanceLockActive()) {
      return {
        ok: false,
        reason: "LEDGER_MAINTENANCE_LOCKED",
        code: "LEDGER_MAINTENANCE_LOCKED",
        message: "Financial and account deletion operations are suspended during active maintenance",
      };
    }
    if (!(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }

    const refAmount = Number(pref.amount);
    const canonicalRefId = String(pref.refund_ref_id ?? "").trim();
    const origRefId = pref.original_ref_id != null ? String(pref.original_ref_id).trim() : "";
    let prefMeta = {};
    if (pref.metadata) {
      if (typeof pref.metadata === "object" && !Array.isArray(pref.metadata)) {
        prefMeta = pref.metadata;
      } else if (typeof pref.metadata === "string") {
        try {
          const parsed = JSON.parse(pref.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prefMeta = parsed;
        } catch {
          prefMeta = {};
        }
      }
    }

    if (!Number.isSafeInteger(refAmount) || refAmount <= 0 || canonicalRefId.length < 3) {
      return {
        ok: false,
        reason: "REFUND_SETTLEMENT_INVALID_RECORD",
        code: "REFUND_SETTLEMENT_INVALID_RECORD",
        message: `Pending refund id=${pref.id} failed validation invariants`,
        telegramId: uid,
        pendingRefundId: pref.id,
      };
    }

    // Resolve and validate original debit transaction
    let candidateDebits = [];
    const metaTxIdRaw = prefMeta.originalTxId ?? prefMeta.original_tx_id ?? null;
    if (metaTxIdRaw !== null && metaTxIdRaw !== undefined && String(metaTxIdRaw).trim() !== "") {
      const parsedId = Number(metaTxIdRaw);
      if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
        return {
          ok: false,
          reason: "REFUND_SETTLEMENT_INVALID_DEBIT",
          code: "REFUND_SETTLEMENT_INVALID_DEBIT",
          message: `Pending refund id=${pref.id} references invalid originalTxId`,
          telegramId: uid,
          pendingRefundId: pref.id,
        };
      }
      const tx = await db.get(
        `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE id = :id`,
        { ":id": parsedId }
      );
      if (tx) candidateDebits = [tx];
    } else if (origRefId) {
      candidateDebits =
        (await db.all(
          `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 2`,
          { ":ref": origRefId }
        )) || [];
    } else if (/^refund:tx:(\d+)$/.test(canonicalRefId)) {
      const parsedId = Number(canonicalRefId.slice("refund:tx:".length));
      if (Number.isSafeInteger(parsedId) && parsedId > 0) {
        const tx = await db.get(
          `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE id = :id`,
          { ":id": parsedId }
        );
        if (tx) candidateDebits = [tx];
      }
    } else if (canonicalRefId.endsWith("_refund") && canonicalRefId.length > 7) {
      const derivedOrigRef = canonicalRefId.slice(0, -7);
      candidateDebits =
        (await db.all(
          `SELECT id, user_id, amount, tx_type, status, ref_id FROM ${p}token_transactions WHERE ref_id = :ref LIMIT 2`,
          { ":ref": derivedOrigRef }
        )) || [];
    }

    if (candidateDebits.length !== 1) {
      return {
        ok: false,
        reason: "REFUND_SETTLEMENT_INVALID_DEBIT",
        code: "REFUND_SETTLEMENT_INVALID_DEBIT",
        message: `Pending refund id=${pref.id} cannot verify unique original debit transaction`,
        telegramId: uid,
        pendingRefundId: pref.id,
      };
    }

    const origTx = candidateDebits[0];
    const origTxAmt = Number(origTx.amount);
    const origTxRef = origTx.ref_id != null ? String(origTx.ref_id).trim() : "";
    if (
      String(origTx.user_id) !== uid ||
      !Number.isSafeInteger(origTxAmt) ||
      origTxAmt >= 0 ||
      Math.abs(origTxAmt) !== refAmount ||
      String(origTx.status || "completed") !== "completed" ||
      (origRefId && origTxRef && origTxRef !== origRefId)
    ) {
      return {
        ok: false,
        reason: "REFUND_SETTLEMENT_INVALID_DEBIT",
        code: "REFUND_SETTLEMENT_INVALID_DEBIT",
        message: `Pending refund id=${pref.id} does not match original debit transaction invariants`,
        telegramId: uid,
        pendingRefundId: pref.id,
      };
    }

    // Split-ref reconciliation across all candidate refund refs + metadata linkage BEFORE crediting,
    // plus atomic NOT EXISTS fencing inside the INSERT statement itself.
    const candRefs = [
      ...new Set(
        [canonicalRefId, `refund:tx:${origTx.id}`, origTxRef ? `${origTxRef}_refund` : null]
          .filter(Boolean)
      ),
    ];
    const { predicateSql: selectMatchPredSql, bindParams: selectMatchParams } = buildRefundMatchPredicate(
      "",
      candRefs,
      origTx.id,
      origTxRef,
      ":cSel"
    );
    const { predicateSql: fenceMatchPredSql, bindParams: fenceMatchParams } = buildRefundMatchPredicate(
      "prev",
      candRefs,
      origTx.id,
      origTxRef,
      ":cFence"
    );

    const existingRefundTxs =
      (await db.all(
        `SELECT id, user_id, amount, tx_type, status, ref_id, metadata
         FROM ${p}token_transactions
         WHERE ${selectMatchPredSql}
         ORDER BY id ASC`,
        selectMatchParams
      )) || [];

    if (existingRefundTxs.length > 1) {
      return {
        ok: false,
        reason: "REFUND_SETTLEMENT_CONFLICT",
        code: "REFUND_SETTLEMENT_CONFLICT",
        message: `Multiple refund transactions found for pending refund id=${pref.id}`,
        telegramId: uid,
        pendingRefundId: pref.id,
      };
    }

    if (existingRefundTxs.length === 1) {
      const check = validateRefundTxRecord(existingRefundTxs[0], {
        userId: uid,
        refundAmount: refAmount,
        origTxId: origTx.id,
        origRefId: origTxRef,
      });
      if (!check.ok) {
        return {
          ok: false,
          reason: "REFUND_SETTLEMENT_CONFLICT",
          code: "REFUND_SETTLEMENT_CONFLICT",
          message: `Existing refund tx conflict mismatch for pending refund id=${pref.id}`,
          telegramId: uid,
          pendingRefundId: pref.id,
        };
      }
    } else {
      const refundDesc = pref.description || `Account deletion auto-settled refund (Refund of tx #${origTx.id})`;
      const refundMeta = JSON.stringify({
        ...prefMeta,
        refundedTxId: origTx.id,
        refundedRefId: origTx.ref_id,
        settledByCascadeDeletion: true,
        pendingRefundId: pref.id,
      });

      let insAffected = 0;
      let racedReconciled = false;
      try {
        const insRes = await db.run(
          `INSERT INTO ${p}token_transactions
             (user_id, amount, tx_type, description, ref_id, status, source, metadata)
           SELECT :uid, :amt, 'refund', :desc, :ref, 'completed', :src, :meta
           FROM (SELECT 1)
           WHERE NOT ${activeEtlLockExistsSql}
             AND ${activeClaimOwnershipFenceSql}
             AND NOT EXISTS (
               SELECT 1 FROM ${p}token_transactions prev
               WHERE ${fenceMatchPredSql}
             )`,
          {
            ":uid": uid,
            ":amt": refAmount,
            ":desc": refundDesc,
            ":ref": canonicalRefId,
            ":src": pref.source || "system_cascade",
            ":meta": refundMeta,
            ...claimBindParams,
            ...fenceMatchParams,
          }
        );
        insAffected = Number(insRes?.rowsAffected ?? insRes?.changes ?? 0);
      } catch (insErr) {
        const insMsg = String(insErr?.message || insErr || "");
        if (insMsg.includes("UNIQUE constraint failed") && insMsg.includes("ref_id")) {
          if (await checkMaintenanceLockActive()) {
            return {
              ok: false,
              reason: "LEDGER_MAINTENANCE_LOCKED",
              code: "LEDGER_MAINTENANCE_LOCKED",
              message: "Financial and account deletion operations are suspended during active maintenance",
            };
          }
          if (!(await isClaimStillOwned())) {
            return buildClaimLostResult();
          }
          const racedRows =
            (await db.all(
              `SELECT id, user_id, amount, tx_type, status, ref_id, metadata
               FROM ${p}token_transactions
               WHERE ${selectMatchPredSql}
               ORDER BY id ASC`,
              selectMatchParams
            )) || [];
          if (racedRows.length !== 1) {
            return {
              ok: false,
              reason: "REFUND_SETTLEMENT_CONFLICT",
              code: "REFUND_SETTLEMENT_CONFLICT",
              message: `Concurrent refund ref conflict mismatch for pending refund id=${pref.id}`,
              telegramId: uid,
              pendingRefundId: pref.id,
            };
          }
          const check = validateRefundTxRecord(racedRows[0], {
            userId: uid,
            refundAmount: refAmount,
            origTxId: origTx.id,
            origRefId: origTxRef,
          });
          if (!check.ok) {
            return {
              ok: false,
              reason: "REFUND_SETTLEMENT_CONFLICT",
              code: "REFUND_SETTLEMENT_CONFLICT",
              message: `Concurrent refund ref conflict mismatch for pending refund id=${pref.id}`,
              telegramId: uid,
              pendingRefundId: pref.id,
            };
          }
          racedReconciled = true;
          insAffected = 1;
        } else {
          throw insErr;
        }
      }

      if (insAffected === 0 && !racedReconciled) {
        if (await checkMaintenanceLockActive()) {
          return {
            ok: false,
            reason: "LEDGER_MAINTENANCE_LOCKED",
            code: "LEDGER_MAINTENANCE_LOCKED",
            message: "Financial and account deletion operations are suspended during active maintenance",
          };
        }
        if (!(await isClaimStillOwned())) {
          return buildClaimLostResult();
        }
        const racedRows =
          (await db.all(
            `SELECT id, user_id, amount, tx_type, status, ref_id, metadata
             FROM ${p}token_transactions
             WHERE ${selectMatchPredSql}
             ORDER BY id ASC`,
            selectMatchParams
          )) || [];
        if (racedRows.length !== 1) {
          return {
            ok: false,
            reason: "REFUND_SETTLEMENT_CONFLICT",
            code: "REFUND_SETTLEMENT_CONFLICT",
            message: `Concurrent refund split-ref conflict for pending refund id=${pref.id}`,
            telegramId: uid,
            pendingRefundId: pref.id,
          };
        }
        const check = validateRefundTxRecord(racedRows[0], {
          userId: uid,
          refundAmount: refAmount,
          origTxId: origTx.id,
          origRefId: origTxRef,
        });
        if (!check.ok) {
          return {
            ok: false,
            reason: "REFUND_SETTLEMENT_CONFLICT",
            code: "REFUND_SETTLEMENT_CONFLICT",
            message: `Concurrent refund conflict mismatch for pending refund id=${pref.id}`,
            telegramId: uid,
            pendingRefundId: pref.id,
          };
        }
      }
    }

    const settleRes = await db.run(
      `UPDATE ${p}pending_refunds
       SET status = 'settled',
           claim_token = NULL,
           claimed_at = NULL,
           next_retry_at = NULL,
           last_error = NULL,
           updated_at = :nowSec
       WHERE id = :prefId
         AND user_id = :uid
         AND status IN ('pending', 'processing')
         AND NOT ${activeEtlLockExistsSql}
         AND ${activeClaimOwnershipFenceSql}`,
      {
        ":prefId": pref.id,
        ":uid": uid,
        ...claimBindParams,
      }
    );
    const settleAffected = Number(settleRes?.rowsAffected ?? settleRes?.changes ?? 0);
    if (settleAffected === 0) {
      if (await checkMaintenanceLockActive()) {
        return {
          ok: false,
          reason: "LEDGER_MAINTENANCE_LOCKED",
          code: "LEDGER_MAINTENANCE_LOCKED",
          message: "Financial and account deletion operations are suspended during active maintenance",
        };
      }
      if (!(await isClaimStillOwned())) {
        return buildClaimLostResult();
      }
      return {
        ok: false,
        reason: "REFUND_SETTLEMENT_CONFLICT",
        code: "REFUND_SETTLEMENT_CONFLICT",
        message: `Failed to transition pending_refund id=${pref.id} to settled state`,
        telegramId: uid,
        pendingRefundId: pref.id,
      };
    }

    settledPendingRefunds++;
    settledPendingRefundAmount += refAmount;
  }

  if (!(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }
  if (failAfterStep === "settle_pending_refunds") {
    throw new Error("CASCADE_INTERRUPTED_AT_settle_pending_refunds");
  }

  // Step 4B: Delete nested grandchildren and non-financial child tables BEFORE touching balances
  const preChildStatements = [
    `DELETE FROM ${p}ticket_replies
     WHERE ticket_id IN (SELECT id FROM ${p}tickets WHERE user_id = :uid)
       AND ${activeClaimOwnershipFenceSql}`,
    `DELETE FROM ${p}wheel_history
     WHERE user_id = :uid
       AND ${activeClaimOwnershipFenceSql}`,
    `DELETE FROM ${p}wheel_spins
     WHERE user_id = :uid
       AND ${activeClaimOwnershipFenceSql}`,
  ];
  for (const preSql of preChildStatements) {
    const preRes = await db.run(preSql, { ":uid": uid, ...claimBindParams });
    if (Number(preRes?.rowsAffected ?? preRes?.changes ?? 0) === 0 && !(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
  }

  const childDeletes = [
    ["tickets", "user_id"],
    ["alert_quota", "user_id"],
    ["calendar_reminders", "user_id"],
    ["daily_checkin_streaks", "user_id"],
    ["membership_rule_acceptances", "telegram_id"],
    ["membership_requests", "telegram_id"],
    ["membership_users", "telegram_id"],
    ["mission_progress", "user_id"],
    ["notification_settings", "user_id"],
    ["notification_queue", "user_id"],
    ["notifications", "user_id"],
    ["price_alerts", "user_id"],
    ["promo_campaign_registrations", "telegram_id"],
    ["reward_purchases", "user_id"],
    ["user_cosmetic_ownership", "user_id"],
    ["watchlist_items", "user_id"],
  ];

  const deletedChildCounts = {};
  for (const [tbl, col] of childDeletes) {
    const r = await db.run(
      `DELETE FROM ${p}${tbl}
       WHERE ${col} = :uid
         AND ${activeClaimOwnershipFenceSql}`,
      { ":uid": uid, ...claimBindParams }
    );
    deletedChildCounts[tbl] = r.rowsAffected || 0;
    if (deletedChildCounts[tbl] === 0 && !(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
  }

  const refDel = await db.run(
    `DELETE FROM ${p}referrals
     WHERE (inviter_id = :uid OR invitee_id = :uid)
       AND ${activeClaimOwnershipFenceSql}`,
    { ":uid": uid, ...claimBindParams }
  );
  deletedChildCounts.referrals = refDel.rowsAffected || 0;
  if (!(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }

  if (failAfterStep === "delete_children") {
    throw new Error("CASCADE_INTERRUPTED_AT_delete_children");
  }

  // Step 5: Now that all preconditions & child cleanups succeeded, zero any positive balance via Ledger burn
  const balRow = await db.get(
    `SELECT balance, seq FROM ${p}token_balances WHERE user_id = :uid`,
    { ":uid": uid }
  );
  let burnedBalance = 0;
  if (balRow && Number(balRow.balance) > 0) {
    burnedBalance = Number(balRow.balance);
    const burnRefId = `acct_deletion_burn:${uid}:${Number(balRow.seq)}`;
    // Atomic lock + claim ownership check: only insert if ledger is NOT locked and caller still holds unexpired claim generation
    const burnInsertRes = await db.run(
      `INSERT OR IGNORE INTO ${p}token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       SELECT :uid, :amt, 'account_deletion_burn', 'Zero balance prior to account deletion', :ref, 'completed', 'system_cascade', :meta
       WHERE NOT ${activeEtlLockExistsSql}
         AND ${activeClaimOwnershipFenceSql}`,
      {
        ":uid": uid,
        ":amt": -burnedBalance,
        ":ref": burnRefId,
        ":meta": JSON.stringify({ tombstoneId, burnedBalance, deletedAt: deletionEpoch, claimGeneration }),
        ...claimBindParams,
      }
    );

    // If zero rows affected, verify whether lock was active or claim was lost or ref_id was already present
    if (!burnInsertRes || (burnInsertRes.rowsAffected || burnInsertRes.changes || 0) === 0) {
      const activeLock = await db.get(
        `SELECT id, title FROM ${p}app_content l
         WHERE l.id = 'ledger_maintenance_lock'
           AND UPPER(l.title) = 'LOCKED'
           AND (
             json_valid(l.sections) = 0
             OR json_extract(l.sections, '$.expires_at') IS NULL
             OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
           )`,
        { ":nowSec": deletionEpoch }
      );
      if (activeLock) {
        await db.run(
          `UPDATE ${p}app_content
           SET title = 'UNLOCKED',
               sections = json_set(sections, '$.state', 'ABORTED', '$.lease_until', :nowSec),
               updated_at = :nowSec
           WHERE id = :claimId
             AND json_valid(sections) = 1
             AND json_extract(sections, '$.owner') = :owner
             AND CAST(json_extract(sections, '$.generation') AS INTEGER) = :gen`,
          claimBindParams
        );
        return {
          ok: false,
          reason: "LEDGER_MAINTENANCE_LOCKED",
          code: "LEDGER_MAINTENANCE_LOCKED",
          message: "Financial and account deletion operations are suspended during active maintenance",
        };
      }
      if (!(await isClaimStillOwned())) {
        return buildClaimLostResult();
      }
    }
  } else {
    if (!(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
    const priorBurnTx = await db.get(
      `SELECT amount FROM ${p}token_transactions WHERE user_id = :uid AND tx_type = 'account_deletion_burn' ORDER BY id DESC LIMIT 1`,
      { ":uid": uid }
    );
    if (priorBurnTx) {
      burnedBalance = Math.abs(Number(priorBurnTx.amount));
    }
  }
  if (failAfterStep === "burn_balance") {
    throw new Error("CASCADE_INTERRUPTED_AT_burn_balance");
  }

  // Step 6: Copy user's immutable ledger transactions to token_transactions_archive (scrubbing PII)
  const userTxs = await db.all(
    `SELECT * FROM ${p}token_transactions WHERE user_id = :uid ORDER BY id ASC`,
    { ":uid": uid }
  );
  let archivedTransactions = 0;
  for (const tx of userTxs) {
    const res = await db.run(
      `INSERT OR IGNORE INTO ${p}token_transactions_archive
       (original_tx_id, account_tombstone_id, amount, tx_type, source, status, description, ref_id, metadata, original_created_at, archived_at)
       SELECT :origId, :tomb, :amt, :type, :src, :st, :desc, :ref, :meta, :origCreated, :nowSec
       FROM (SELECT 1)
       WHERE ${activeClaimOwnershipFenceSql}`,
      {
        ":origId": tx.id,
        ":tomb": tombstoneId,
        ":amt": tx.amount,
        ":type": tx.tx_type,
        ":src": tx.source || "system",
        ":st": tx.status || "completed",
        ":desc": "[REDACTED_DELETED_ACCOUNT]",
        ":ref": tx.ref_id,
        ":meta": JSON.stringify({ scrubbed: true }),
        ":origCreated": tx.created_at,
        ...claimBindParams,
      }
    );
    const affected = Number(res?.rowsAffected ?? res?.changes ?? 0);
    if (affected === 0 && !(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
    archivedTransactions += affected;
  }
  if (!(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }
  if (archivedTransactions === 0 && userTxs.length > 0) {
    const existingArch = await db.get(
      `SELECT COUNT(*) AS cnt FROM ${p}token_transactions_archive WHERE account_tombstone_id = :tomb`,
      { ":tomb": tombstoneId }
    );
    archivedTransactions = Number(existingArch?.cnt || 0);
  }
  if (failAfterStep === "archive_ledger") {
    throw new Error("CASCADE_INTERRUPTED_AT_archive_ledger");
  }

  // Step 7: Delete token_balances row (guarded against active ledger maintenance lock and claim ownership)
  const delBalRes = await db.run(
    `DELETE FROM ${p}token_balances
     WHERE user_id = :uid
       AND NOT ${activeEtlLockExistsSql}
       AND ${activeClaimOwnershipFenceSql}`,
    { ":uid": uid, ...claimBindParams }
  );
  if (!delBalRes || (delBalRes.rowsAffected || delBalRes.changes || 0) === 0) {
    const remainingBal = await db.get(
      `SELECT user_id FROM ${p}token_balances WHERE user_id = :uid`,
      { ":uid": uid }
    );
    if (remainingBal) {
      const activeLock = await db.get(
        `SELECT id, title FROM ${p}app_content l
         WHERE l.id = 'ledger_maintenance_lock'
           AND UPPER(l.title) = 'LOCKED'
           AND (
             json_valid(l.sections) = 0
             OR json_extract(l.sections, '$.expires_at') IS NULL
             OR CAST(json_extract(l.sections, '$.expires_at') AS INTEGER) > :nowSec
           )`,
        { ":nowSec": deletionEpoch }
      );
      if (activeLock) {
        return {
          ok: false,
          reason: "LEDGER_MAINTENANCE_LOCKED",
          code: "LEDGER_MAINTENANCE_LOCKED",
          message: "Financial and account deletion operations are suspended during active maintenance",
        };
      }
    }
    if (!(await isClaimStillOwned())) {
      return buildClaimLostResult();
    }
  }
  if (failAfterStep === "delete_balance_row") {
    throw new Error("CASCADE_INTERRUPTED_AT_delete_balance_row");
  }

  // Step 7B: Verify zero open pending_refunds remain, then delete only settled/non-open rows
  // AFTER balance burn and ledger archive so FK integrity holds and unsettled refunds can never be lost.
  const openRemainRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM ${p}pending_refunds
     WHERE user_id = :uid AND status IN ('pending', 'processing')`,
    { ":uid": uid }
  );
  if (Number(openRemainRow?.cnt || 0) > 0) {
    return {
      ok: false,
      reason: "REFUND_SETTLEMENT_CONFLICT",
      code: "REFUND_SETTLEMENT_CONFLICT",
      message: "Cannot delete account while unsettled pending_refunds rows still exist",
      telegramId: uid,
    };
  }
  const delPrefRes = await db.run(
    `DELETE FROM ${p}pending_refunds
     WHERE user_id = :uid
       AND status NOT IN ('pending', 'processing')
       AND ${activeClaimOwnershipFenceSql}`,
    { ":uid": uid, ...claimBindParams }
  );
  deletedChildCounts.pending_refunds = delPrefRes.rowsAffected || 0;
  if (deletedChildCounts.pending_refunds === 0 && !(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }

  // Step 8: Delete parent user record (fenced by claim ownership, generation, and lease)
  const userDel = await db.run(
    `DELETE FROM ${p}users
     WHERE telegram_id = :uid
       AND ${activeClaimOwnershipFenceSql}`,
    { ":uid": uid, ...claimBindParams }
  );
  if (Number(userDel?.rowsAffected ?? userDel?.changes ?? 0) === 0 && !(await isClaimStillOwned())) {
    return buildClaimLostResult();
  }

  // Step 9: Mark deletion claim COMPLETED and release active lease
  const completeRes = await db.run(
    `UPDATE ${p}app_content
     SET title = 'COMPLETED',
         sections = json_set(sections, '$.state', 'COMPLETED', '$.lease_until', :nowSec),
         updated_at = :nowSec
     WHERE id = :claimId
       AND UPPER(title) = 'LOCKED'
       AND json_valid(sections) = 1
       AND json_extract(sections, '$.owner') = :owner
       AND CAST(json_extract(sections, '$.generation') AS INTEGER) = :gen
       AND CAST(json_extract(sections, '$.lease_until') AS INTEGER) > :nowSec`,
    claimBindParams
  );
  if (Number(completeRes?.rowsAffected ?? completeRes?.changes ?? 0) === 0) {
    return buildClaimLostResult();
  }

  return {
    ok: true,
    resumedFromTombstone: !user && Boolean(existingTombstone),
    telegramId: uid,
    claimOwner,
    claimGeneration,
    settledPendingRefunds,
    settledPendingRefundAmount,
    burnedBalance,
    archivedTransactions,
    deletedUserRows: userDel.rowsAffected || 0,
    deletedChildCounts,
  };
}
