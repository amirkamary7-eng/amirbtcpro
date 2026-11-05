// tgcloud/lib/orphan-detector.js
// Automated Orphan Detection and Sweeper for AmirBTC on Telegram Serverless SQLite.
// Audits all 34 Foreign Key relationships in FOREIGN_KEY_REGISTRY via LEFT JOIN.

import { FOREIGN_KEY_REGISTRY, FK_ON_DELETE } from "./fk-registry.js";

/**
 * Scans all registered Foreign Key relationships for orphaned child rows.
 * Note: For `token_transactions`, a user_id is valid if it exists in EITHER `users` OR `deleted_users`
 * because `token_transactions` is an immutable financial ledger.
 */
export async function detectAllOrphans(db, options = {}) {
  const p = options.prefix || "";
  const violations = [];
  let totalOrphanRows = 0;

  for (const rule of FOREIGN_KEY_REGISTRY) {
    const childTbl = `${p}${rule.childTable}`;
    const parentTbl = `${p}${rule.parentTable}`;
    const childCol = rule.childColumn;
    const parentCol = rule.parentColumn;

    let sqlQuery;
    if (rule.onDelete === FK_ON_DELETE.LEDGER_IMMUTABLE_ARCHIVE && rule.tombstoneTable) {
      const tombTbl = `${p}${rule.tombstoneTable}`;
      const tombCol = rule.tombstoneColumn;
      sqlQuery = `
        SELECT COUNT(*) AS cnt
        FROM ${childTbl} c
        LEFT JOIN ${parentTbl} p ON c.${childCol} = p.${parentCol}
        LEFT JOIN ${tombTbl} d ON c.${childCol} = d.${tombCol}
        WHERE c.${childCol} IS NOT NULL
          AND p.${parentCol} IS NULL
          AND d.${tombCol} IS NULL
      `;
    } else {
      sqlQuery = `
        SELECT COUNT(*) AS cnt
        FROM ${childTbl} c
        LEFT JOIN ${parentTbl} p ON c.${childCol} = p.${parentCol}
        WHERE c.${childCol} IS NOT NULL
          AND p.${parentCol} IS NULL
      `;
    }

    const row = await db.get(sqlQuery);
    const orphanCount = row ? Number(row.cnt) : 0;
    if (orphanCount > 0) {
      totalOrphanRows += orphanCount;
      violations.push({
        constraint: rule.name,
        childTable: rule.childTable,
        childColumn: rule.childColumn,
        parentTable: rule.parentTable,
        parentColumn: rule.parentColumn,
        onDelete: rule.onDelete,
        orphanCount,
      });
    }
  }

  return {
    clean: violations.length === 0,
    checkedConstraints: FOREIGN_KEY_REGISTRY.length,
    totalOrphanRows,
    violations,
  };
}

/**
 * Remediates orphaned records according to each constraint's onDelete policy:
 * - CASCADE -> deletes orphaned child rows
 * - SET_NULL -> sets orphaned child foreign key column to NULL
 * - RESTRICT / LEDGER_* -> reports as manual/protected (never deletes immutable ledger rows)
 */
export async function sweepOrphans(db, options = {}) {
  const p = options.prefix || "";
  const actions = [];

  for (const rule of FOREIGN_KEY_REGISTRY) {
    const childTbl = `${p}${rule.childTable}`;
    const parentTbl = `${p}${rule.parentTable}`;
    const childCol = rule.childColumn;
    const parentCol = rule.parentColumn;

    if (rule.onDelete === FK_ON_DELETE.CASCADE) {
      const res = await db.run(`
        DELETE FROM ${childTbl}
        WHERE ${childCol} IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${parentTbl} p WHERE p.${parentCol} = ${childTbl}.${childCol}
          )
      `);
      if ((res.rowsAffected || 0) > 0) {
        actions.push({
          constraint: rule.name,
          action: "DELETED_ORPHANS",
          rowsAffected: res.rowsAffected,
        });
      }
    } else if (rule.onDelete === FK_ON_DELETE.SET_NULL) {
      const res = await db.run(`
        UPDATE ${childTbl}
        SET ${childCol} = NULL
        WHERE ${childCol} IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ${parentTbl} p WHERE p.${parentCol} = ${childTbl}.${childCol}
          )
      `);
      if ((res.rowsAffected || 0) > 0) {
        actions.push({
          constraint: rule.name,
          action: "NULLED_ORPHANS",
          rowsAffected: res.rowsAffected,
        });
      }
    }
  }

  const postCheck = await detectAllOrphans(db, options);
  return {
    sweptActions: actions,
    postCheck,
  };
}
