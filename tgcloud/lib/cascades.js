// tgcloud/lib/cascades.js
// Software Foreign Key enforcement and Cascade Deletion engine for AmirBTC on Telegram Serverless SQLite.

import { getParentConstraintsForChild } from "./fk-registry.js";

export async function assertParentExists(db, childTable, rowData, options = {}) {
  const prefix = options.prefix || "";
  const rules = getParentConstraintsForChild(childTable);

  for (const rule of rules) {
    const val = rowData[rule.childColumn];
    if (val === undefined || val === null) {
      if (!rule.nullable) {
        throw new Error(
          `FOREIGN_KEY_VIOLATION [${rule.name}]: ${childTable}.${rule.childColumn} cannot be NULL`
        );
      }
      continue;
    }

    const parentTbl = `${prefix}${rule.parentTable}`;
    const found = await db.get(
      `SELECT 1 AS ok FROM ${parentTbl} WHERE ${rule.parentColumn} = :val LIMIT 1`,
      { ":val": val }
    );
    if (!found) {
      throw new Error(
        `FOREIGN_KEY_VIOLATION [${rule.name}]: Parent row ${rule.parentTable}.${rule.parentColumn}=${val} does not exist for ${childTable}.${rule.childColumn}`
      );
    }
  }
  return true;
}

export async function cascadeDeleteTicket(db, ticketId, options = {}) {
  const p = options.prefix || "";
  const repliesRes = await db.run(
    `DELETE FROM ${p}ticket_replies WHERE ticket_id = :id`,
    { ":id": String(ticketId) }
  );
  const ticketRes = await db.run(
    `DELETE FROM ${p}tickets WHERE id = :id`,
    { ":id": String(ticketId) }
  );
  return {
    deletedTickets: ticketRes.rowsAffected || 0,
    deletedReplies: repliesRes.rowsAffected || 0,
  };
}

export async function cascadeDeleteAdCampaign(db, campaignId, options = {}) {
  const p = options.prefix || "";
  const id = Number(campaignId);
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

export async function cascadeDeleteUser(db, telegramId, options = {}) {
  const p = options.prefix || "";
  const uid = String(telegramId);
  const deletionEpoch = Math.floor(Date.now() / 1000);
  const tombstoneId = options.tombstoneId || `deleted:${uid}`;

  const user = await db.get(
    `SELECT * FROM ${p}users WHERE telegram_id = :uid`,
    { ":uid": uid }
  );
  if (!user) {
    return { ok: false, reason: "USER_NOT_FOUND", telegramId: uid };
  }

  // 1. Preserve anti-abuse referral pairs in claimed_referral_pairs before deleting referrals
  const refRows = await db.all(
    `SELECT inviter_id, invitee_id FROM ${p}referrals WHERE inviter_id = :uid OR invitee_id = :uid`,
    { ":uid": uid }
  );
  for (const r of refRows) {
    const pairHash = `${r.inviter_id}:${r.invitee_id}`;
    await db.run(
      `INSERT OR IGNORE INTO ${p}claimed_referral_pairs (pair_hash, claim_type, created_at)
       VALUES (:ph, 'pair', unixepoch())`,
      { ":ph": pairHash }
    );
  }

  // 2. If user has a positive balance in token_balances, zero it via an immutable Ledger burn entry
  const balRow = await db.get(
    `SELECT balance, seq FROM ${p}token_balances WHERE user_id = :uid`,
    { ":uid": uid }
  );
  let burnedBalance = 0;
  if (balRow && Number(balRow.balance) > 0) {
    burnedBalance = Number(balRow.balance);
    const burnRefId = `acct_deletion_burn:${uid}:${Number(balRow.seq)}`;
    await db.run(
      `INSERT INTO ${p}token_transactions (user_id, amount, tx_type, description, ref_id, status, source, metadata)
       VALUES (:uid, :amt, 'account_deletion_burn', 'Zero balance prior to account deletion', :ref, 'completed', 'system_cascade', :meta)`,
      {
        ":uid": uid,
        ":amt": -burnedBalance,
        ":ref": burnRefId,
        ":meta": JSON.stringify({ tombstoneId, burnedBalance, deletedAt: deletionEpoch }),
      }
    );
  }

  // 3. Copy user's immutable ledger transactions to token_transactions_archive (scrubbing PII)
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

  // 4. Record tombstone in deleted_users
  const refAsInvitee = refRows.find((r) => String(r.invitee_id) === uid);
  await db.run(
    `INSERT INTO ${p}deleted_users (telegram_id, previous_inviter_id, deleted_at, cooldown_until)
     VALUES (:uid, :prevInv, unixepoch(), unixepoch() + 1296000)
     ON CONFLICT(telegram_id) DO UPDATE SET
       deleted_at = unixepoch(),
       cooldown_until = unixepoch() + 1296000`,
    {
      ":uid": uid,
      ":prevInv": refAsInvitee ? refAsInvitee.inviter_id : null,
    }
  );

  // 5. Delete token_balances row (now guaranteed balance === 0)
  await db.run(`DELETE FROM ${p}token_balances WHERE user_id = :uid`, { ":uid": uid });

  // 6. Nullify nullable foreign keys pointing to users.telegram_id
  await db.run(
    `UPDATE ${p}membership_users SET approved_by = NULL WHERE approved_by = :uid`,
    { ":uid": uid }
  );

  // 7. Delete nested grandchildren first (ticket_replies for user's tickets, wheel_history before wheel_spins)
  await db.run(
    `DELETE FROM ${p}ticket_replies WHERE ticket_id IN (SELECT id FROM ${p}tickets WHERE user_id = :uid)`,
    { ":uid": uid }
  );
  await db.run(`DELETE FROM ${p}wheel_history WHERE user_id = :uid`, { ":uid": uid });
  await db.run(`DELETE FROM ${p}wheel_spins WHERE user_id = :uid`, { ":uid": uid });

  // 8. Delete all remaining direct child tables
  const childDeletes = [
    ["tickets", "user_id"],
    ["alert_quota", "user_id"],
    ["calendar_reminders", "user_id"],
    ["daily_checkin_streaks", "user_id"],
    ["membership_requests", "telegram_id"],
    ["membership_rule_acceptances", "telegram_id"],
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

  // 9. Delete parent user record
  const userDel = await db.run(`DELETE FROM ${p}users WHERE telegram_id = :uid`, { ":uid": uid });

  return {
    ok: true,
    telegramId: uid,
    burnedBalance,
    archivedTransactions,
    deletedUserRows: userDel.rowsAffected || 0,
    deletedChildCounts,
  };
}
