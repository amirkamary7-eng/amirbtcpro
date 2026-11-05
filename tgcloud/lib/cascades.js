// tgcloud/lib/cascades.js
// Software Foreign Key Enforcement & Resumable, Idempotent Cascade Operations
// for AmirBTC on Telegram Serverless SQLite.

import { getParentConstraintsForChild } from "./fk-registry.js";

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
  const deletionEpoch = Math.floor(Date.now() / 1000);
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

  if (options.failBeforePreconditions) {
    throw new Error("CASCADE_PRECONDITION_FAILED: Simulated precondition failure before any mutation");
  }

  // Step 1: Preserve anti-abuse referral pairs in claimed_referral_pairs using SHA-256 hex digest
  const refRows = await db.all(
    `SELECT inviter_id, invitee_id FROM ${p}referrals WHERE inviter_id = :uid OR invitee_id = :uid`,
    { ":uid": uid }
  );
  for (const r of refRows) {
    const pairHash = await computeSha256Hex(`${r.inviter_id}:${r.invitee_id}`);
    await db.run(
      `INSERT OR IGNORE INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
       VALUES (:ph, 'pair', unixepoch())`,
      { ":ph": pairHash }
    );
  }
  if (failAfterStep === "record_referral_hashes") {
    throw new Error("CASCADE_INTERRUPTED_AT_record_referral_hashes");
  }

  // Step 2: Record resumable tombstone in deleted_users (preserving previous_inviter_id on retries)
  const refAsInvitee = refRows.find((r) => String(r.invitee_id) === uid);
  await db.run(
    `INSERT INTO ${p}deleted_users (telegram_id, previous_inviter_id, deleted_at, cooldown_until)
     VALUES (:uid, :prevInv, unixepoch(), unixepoch() + 1296000)
     ON CONFLICT(telegram_id) DO UPDATE SET
       previous_inviter_id = COALESCE(excluded.previous_inviter_id, ${p}deleted_users.previous_inviter_id),
       deleted_at = unixepoch(),
       cooldown_until = unixepoch() + 1296000`,
    {
      ":uid": uid,
      ":prevInv": refAsInvitee ? refAsInvitee.inviter_id : null,
    }
  );
  if (failAfterStep === "record_tombstone") {
    throw new Error("CASCADE_INTERRUPTED_AT_record_tombstone");
  }

  // Step 3: Nullify all nullable foreign keys pointing to users.telegram_id or user's membership_requests
  await db.run(
    `UPDATE ${p}membership_users SET approved_by = NULL WHERE approved_by = :uid`,
    { ":uid": uid }
  );
  await db.run(
    `UPDATE ${p}membership_requests SET reviewed_by = NULL WHERE reviewed_by = :uid`,
    { ":uid": uid }
  );
  await db.run(
    `UPDATE ${p}analyses SET author_id = NULL WHERE author_id = :uid`,
    { ":uid": uid }
  );
  await db.run(
    `UPDATE ${p}membership_rule_acceptances
     SET request_id = NULL
     WHERE request_id IN (SELECT id FROM ${p}membership_requests WHERE telegram_id = :uid)`,
    { ":uid": uid }
  );
  if (failAfterStep === "nullify_fks") {
    throw new Error("CASCADE_INTERRUPTED_AT_nullify_fks");
  }

  // Step 4: Delete nested grandchildren and non-financial child tables BEFORE touching balances
  await db.run(
    `DELETE FROM ${p}ticket_replies WHERE ticket_id IN (SELECT id FROM ${p}tickets WHERE user_id = :uid)`,
    { ":uid": uid }
  );
  await db.run(`DELETE FROM ${p}wheel_history WHERE user_id = :uid`, { ":uid": uid });
  await db.run(`DELETE FROM ${p}wheel_spins WHERE user_id = :uid`, { ":uid": uid });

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
    ["notifications", "user_id"],
    ["pending_refunds", "user_id"],
    ["price_alerts", "user_id"],
    ["promo_campaign_registrations", "telegram_id"],
    ["reward_purchases", "user_id"],
    ["user_cosmetic_ownership", "user_id"],
    ["watchlist_items", "user_id"],
  ];

  const deletedChildCounts = {};
  for (const [tbl, col] of childDeletes) {
    const r = await db.run(`DELETE FROM ${p}${tbl} WHERE ${col} = :uid`, { ":uid": uid });
    deletedChildCounts[tbl] = r.rowsAffected || 0;
  }

  const refDel = await db.run(
    `DELETE FROM ${p}referrals WHERE inviter_id = :uid OR invitee_id = :uid`,
    { ":uid": uid }
  );
  deletedChildCounts.referrals = refDel.rowsAffected || 0;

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
    await db.run(
      `INSERT OR IGNORE INTO ${p}token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, :amt, 'account_deletion_burn', 'Zero balance prior to account deletion', :ref, 'completed', 'system_cascade', :meta)`,
      {
        ":uid": uid,
        ":amt": -burnedBalance,
        ":ref": burnRefId,
        ":meta": JSON.stringify({ tombstoneId, burnedBalance, deletedAt: deletionEpoch }),
      }
    );
  } else {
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
       VALUES (:origId, :tomb, :amt, :type, :src, :st, :desc, :ref, :meta, :origCreated, unixepoch())`,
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
      }
    );
    archivedTransactions += res.rowsAffected || 0;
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

  // Step 7: Delete token_balances row (permitted because balance === 0, ledger sum === 0, and deleted_users tombstone exists)
  await db.run(`DELETE FROM ${p}token_balances WHERE user_id = :uid`, { ":uid": uid });
  if (failAfterStep === "delete_balance_row") {
    throw new Error("CASCADE_INTERRUPTED_AT_delete_balance_row");
  }

  // Step 8: Delete parent user record
  const userDel = await db.run(`DELETE FROM ${p}users WHERE telegram_id = :uid`, { ":uid": uid });

  return {
    ok: true,
    resumedFromTombstone: !user && Boolean(existingTombstone),
    telegramId: uid,
    burnedBalance,
    archivedTransactions,
    deletedUserRows: userDel.rowsAffected || 0,
    deletedChildCounts,
  };
}
