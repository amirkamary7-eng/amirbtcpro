// tests/phase5g-phase1-pure-helpers-test.cjs
// Independent, pure-function verification suite for Phase 5G.3 Phase 1-R2: Pure Validation & Engine Helpers.
// Zero database mutations, zero network requests, zero production impact.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

describe("Phase 5G.3 Phase 1-R2 — Pure Validation & Engine Helpers Suite", async () => {
  const {
    isValidGregorianDate,
    getCalendarDayDiff,
    validateCheckinMetadataStrict,
    reconstructStreakFromLedger,
    validateIdempotentMatchStrict,
  } = await import("../tgcloud/lib/wallet-ledger.js");

  const TEST_UID = "100";

  describe("1. isValidGregorianDate", () => {
    it("accepts valid Gregorian calendar dates within 1970–2100 window", () => {
      assert.strictEqual(isValidGregorianDate("2026-11-04"), true);
      assert.strictEqual(isValidGregorianDate("2026-01-31"), true);
      assert.strictEqual(isValidGregorianDate("2026-04-30"), true);
      assert.strictEqual(isValidGregorianDate("2026-12-31"), true);
      assert.strictEqual(isValidGregorianDate("2024-02-29"), true, "2024 is leap year");
      assert.strictEqual(isValidGregorianDate("2028-02-29"), true, "2028 is leap year");
      assert.strictEqual(isValidGregorianDate("2000-02-29"), true, "2000 is 400-year century leap year");
      assert.strictEqual(isValidGregorianDate("1970-01-01"), true, "1970-01-01 is valid schema sentinel");
      assert.strictEqual(isValidGregorianDate("2100-02-28"), true, "2100-02-28 is valid non-leap Feb end");
      assert.strictEqual(isValidGregorianDate("2100-12-31"), true, "2100-12-31 is valid upper boundary");
    });

    it("rejects non-leap Feb 29 and century non-leap boundaries", () => {
      assert.strictEqual(isValidGregorianDate("2025-02-29"), false, "2025 is not leap");
      assert.strictEqual(isValidGregorianDate("2026-02-29"), false, "2026 is not leap");
      assert.strictEqual(isValidGregorianDate("2027-02-29"), false, "2027 is not leap");
      assert.strictEqual(isValidGregorianDate("2100-02-29"), false, "2100 is not leap (century non-400)");
      assert.strictEqual(isValidGregorianDate("2000-02-30"), false, "Day 30 in Feb is always invalid");
    });

    it("rejects invalid days in 30-day and 31-day months", () => {
      assert.strictEqual(isValidGregorianDate("2026-04-31"), false, "April has only 30 days");
      assert.strictEqual(isValidGregorianDate("2026-06-31"), false, "June has only 30 days");
      assert.strictEqual(isValidGregorianDate("2026-09-31"), false, "Sept has only 30 days");
      assert.strictEqual(isValidGregorianDate("2026-11-31"), false, "Nov has only 30 days");
      assert.strictEqual(isValidGregorianDate("2026-01-32"), false, "Day 32 is invalid");
      assert.strictEqual(isValidGregorianDate("2026-01-00"), false, "Day 00 is invalid");
    });

    it("rejects dates outside the 1970–2100 range and historical boundaries", () => {
      assert.strictEqual(isValidGregorianDate("1969-12-31"), false, "Year < 1970 is out of bounds");
      assert.strictEqual(isValidGregorianDate("1900-02-28"), false, "Year 1900 is out of bounds (< 1970)");
      assert.strictEqual(isValidGregorianDate("0000-01-01"), false, "Year 0000 is invalid");
      assert.strictEqual(isValidGregorianDate("2101-01-01"), false, "Year > 2100 is out of bounds");
      assert.strictEqual(isValidGregorianDate("2026-00-15"), false, "Month 00 invalid");
      assert.strictEqual(isValidGregorianDate("2026-13-01"), false, "Month 13 invalid");
      assert.strictEqual(isValidGregorianDate(null), false);
      assert.strictEqual(isValidGregorianDate(undefined), false);
      assert.strictEqual(isValidGregorianDate(20261104), false);
      assert.strictEqual(isValidGregorianDate({}), false);
      assert.strictEqual(isValidGregorianDate("2026/11/04"), false);
      assert.strictEqual(isValidGregorianDate(" 2026-11-04 "), false);
      assert.strictEqual(isValidGregorianDate("2026-11-04T00:00:00Z"), false);
    });
  });

  describe("2. getCalendarDayDiff", () => {
    it("calculates exact calendar day differences across boundaries including 1970 sentinel", () => {
      assert.strictEqual(getCalendarDayDiff("2026-11-03", "2026-11-04"), 1);
      assert.strictEqual(getCalendarDayDiff("2026-11-04", "2026-11-04"), 0);
      assert.strictEqual(getCalendarDayDiff("2026-11-05", "2026-11-04"), -1);
      assert.strictEqual(getCalendarDayDiff("2026-01-31", "2026-02-01"), 1);
      assert.strictEqual(getCalendarDayDiff("2026-01-31", "2026-02-02"), 2);
      assert.strictEqual(getCalendarDayDiff("2024-02-28", "2024-03-01"), 2, "Crosses 2024-02-29 leap day");
      assert.strictEqual(getCalendarDayDiff("2025-02-28", "2025-03-01"), 1, "Non-leap Feb 28 to Mar 1");
      assert.strictEqual(getCalendarDayDiff("2025-12-31", "2026-01-01"), 1, "Year boundary transition");

      // Sentinel compatibility verification
      const diffFromEpoch = getCalendarDayDiff("1970-01-01", "2026-11-04");
      assert.strictEqual(typeof diffFromEpoch, "number");
      assert.strictEqual(diffFromEpoch > 20000, true, "Diff from 1970-01-01 to 2026-11-04 is positive > 20000 days");
    });

    it("throws on invalid dates", () => {
      assert.throws(() => getCalendarDayDiff("2026-02-29", "2026-03-01"), /INVALID_DATE_DIFF_INPUT/);
      assert.throws(() => getCalendarDayDiff("1969-12-31", "2026-11-04"), /INVALID_DATE_DIFF_INPUT/);
      assert.throws(() => getCalendarDayDiff("2026-11-04", "invalid"), /INVALID_DATE_DIFF_INPUT/);
    });
  });

  describe("3. validateCheckinMetadataStrict", () => {
    it("accepts valid JSON string or plain object metadata", () => {
      const validStr = JSON.stringify({ dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 });
      const parsed1 = validateCheckinMetadataStrict(validStr, "2026-11-04");
      assert.deepStrictEqual(parsed1, { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 });

      const validObj = { dayDate: "2026-11-04", baseReward: 10, bonusReward: 40 };
      const parsed2 = validateCheckinMetadataStrict(validObj, "2026-11-04");
      assert.deepStrictEqual(parsed2, { dayDate: "2026-11-04", baseReward: 10, bonusReward: 40 });
    });

    it("enforces plain object prototype rules (rejects custom classes and custom prototypes, accepts plain and null-prototype objects)", () => {
      // 1. Accepts Object.create(null) null-prototype plain object
      const nullProto = Object.create(null);
      nullProto.dayDate = "2026-11-04";
      nullProto.baseReward = 10;
      nullProto.bonusReward = 0;
      const parsedNull = validateCheckinMetadataStrict(nullProto, "2026-11-04");
      assert.deepStrictEqual(parsedNull, { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 });

      // 2. Rejects custom class instances even if own properties match
      class CustomMetadataClass {
        constructor() {
          this.dayDate = "2026-11-04";
          this.baseReward = 10;
          this.bonusReward = 0;
        }
      }
      assert.throws(
        () => validateCheckinMetadataStrict(new CustomMetadataClass(), "2026-11-04"),
        /LEDGER_METADATA_INVALID/
      );

      // 3. Rejects Object.create(customProto)
      const customProto = { customProp: true };
      const customObj = Object.create(customProto);
      customObj.dayDate = "2026-11-04";
      customObj.baseReward = 10;
      customObj.bonusReward = 0;
      assert.throws(
        () => validateCheckinMetadataStrict(customObj, "2026-11-04"),
        /LEDGER_METADATA_INVALID/
      );

      // 4. Rejects Date and RegExp instances
      assert.throws(() => validateCheckinMetadataStrict(new Date(), "2026-11-04"), /LEDGER_METADATA_INVALID/);
      assert.throws(() => validateCheckinMetadataStrict(/abc/, "2026-11-04"), /LEDGER_METADATA_INVALID/);
    });

    it("rejects Symbol properties, non-enumerable properties, and accessor descriptors (getters/setters)", () => {
      // 1. Rejects Symbol keys
      const symObj = { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0, [Symbol("evil")]: "exploit" };
      assert.throws(() => validateCheckinMetadataStrict(symObj, "2026-11-04"), /LEDGER_METADATA_KEYS_VIOLATION/);

      // 2. Rejects non-enumerable extra properties
      const nonEnumObj = { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 };
      Object.defineProperty(nonEnumObj, "hidden", { value: 1, enumerable: false });
      assert.throws(() => validateCheckinMetadataStrict(nonEnumObj, "2026-11-04"), /LEDGER_METADATA_KEYS_VIOLATION/);

      // 3. Rejects getter properties
      const getterObj = {
        get dayDate() {
          return "2026-11-04";
        },
        baseReward: 10,
        bonusReward: 0,
      };
      assert.throws(
        () => validateCheckinMetadataStrict(getterObj, "2026-11-04"),
        /LEDGER_METADATA_DESCRIPTOR_INVALID/
      );

      // 4. Rejects setter properties
      const setterObj = {
        dayDate: "2026-11-04",
        set baseReward(v) {},
        bonusReward: 0,
      };
      assert.throws(
        () => validateCheckinMetadataStrict(setterObj, "2026-11-04"),
        /LEDGER_METADATA_DESCRIPTOR_INVALID/
      );

      // 5. Rejects non-enumerable expected property
      const nonEnumExpected = { dayDate: "2026-11-04", bonusReward: 0 };
      Object.defineProperty(nonEnumExpected, "baseReward", { value: 10, enumerable: false });
      assert.throws(
        () => validateCheckinMetadataStrict(nonEnumExpected, "2026-11-04"),
        /LEDGER_METADATA_DESCRIPTOR_INVALID/
      );
    });

    it("fails closed on malformed JSON string", () => {
      assert.throws(() => validateCheckinMetadataStrict('{"dayDate":', "2026-11-04"), /LEDGER_METADATA_CORRUPTED/);
      assert.throws(() => validateCheckinMetadataStrict('{unquoted: 10}', "2026-11-04"), /LEDGER_METADATA_CORRUPTED/);
    });

    it("fails closed on non-plain objects, arrays, and null", () => {
      assert.throws(() => validateCheckinMetadataStrict(null, "2026-11-04"), /LEDGER_METADATA_INVALID/);
      assert.throws(() => validateCheckinMetadataStrict([], "2026-11-04"), /LEDGER_METADATA_INVALID/);
      assert.throws(() => validateCheckinMetadataStrict([{ dayDate: "2026-11-04" }], "2026-11-04"), /LEDGER_METADATA_INVALID/);
      assert.throws(() => validateCheckinMetadataStrict(12345, "2026-11-04"), /LEDGER_METADATA_INVALID/);
    });

    it("rejects unexpected keys and missing required keys", () => {
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-04", baseReward: 10 }, "2026-11-04"),
        /LEDGER_METADATA_KEYS_VIOLATION/
      );
      assert.throws(
        () => validateCheckinMetadataStrict(
          { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0, extraKey: true },
          "2026-11-04"
        ),
        /LEDGER_METADATA_KEYS_VIOLATION/
      );
    });

    it("rejects coercion and string numbers", () => {
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-04", baseReward: "10", bonusReward: 0 }, "2026-11-04"),
        /LEDGER_METADATA_BASE_REWARD_INVALID/
      );
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-04", baseReward: 10, bonusReward: "40" }, "2026-11-04"),
        /LEDGER_METADATA_BONUS_REWARD_INVALID/
      );
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-04", baseReward: 20, bonusReward: 0 }, "2026-11-04"),
        /LEDGER_METADATA_BASE_REWARD_INVALID/
      );
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-04", baseReward: 10, bonusReward: 20 }, "2026-11-04"),
        /LEDGER_METADATA_BONUS_REWARD_INVALID/
      );
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-04", baseReward: -10, bonusReward: 0 }, "2026-11-04"),
        /LEDGER_METADATA_BASE_REWARD_INVALID/
      );
    });

    it("rejects date mismatch with expectedDate", () => {
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-11-03", baseReward: 10, bonusReward: 0 }, "2026-11-04"),
        /LEDGER_METADATA_DATE_MISMATCH/
      );
      assert.throws(
        () => validateCheckinMetadataStrict({ dayDate: "2026-02-29", baseReward: 10, bonusReward: 0 }, "2026-02-29"),
        /LEDGER_METADATA_DATE_INVALID/
      );
    });
  });

  describe("4. reconstructStreakFromLedger", () => {
    const TODAY = "2026-11-08";

    it("validates expectedUserId parameter strictly", () => {
      assert.throws(() => reconstructStreakFromLedger([], TODAY, null), /INVALID_EXPECTED_USER_ID/);
      assert.throws(() => reconstructStreakFromLedger([], TODAY, ""), /INVALID_EXPECTED_USER_ID/);
      assert.throws(() => reconstructStreakFromLedger([], TODAY, 100), /INVALID_EXPECTED_USER_ID/);
      assert.throws(() => reconstructStreakFromLedger([], TODAY, "abc"), /INVALID_EXPECTED_USER_ID/);
    });

    it("handles cold start with empty records array and rejects invalid/non-array records inputs", () => {
      // Valid cold start: strictly empty array
      const state = reconstructStreakFromLedger([], TODAY, TEST_UID);
      assert.strictEqual(state.streak_day, 0);
      assert.strictEqual(state.cycle_count, 0);
      assert.strictEqual(state.last_claim_date, "1970-01-01");
      assert.strictEqual(state.is_today_claimed, false);
      assert.strictEqual(state.next_streak_day, 1);
      assert.strictEqual(state.next_base_reward, 10);
      assert.strictEqual(state.next_bonus_reward, 0);
      assert.strictEqual(state.next_total_reward, 10);

      // Rejects non-array inputs (fail-closed)
      assert.throws(() => reconstructStreakFromLedger(null, TODAY, TEST_UID), /INVALID_RECORDS_ARRAY/);
      assert.throws(() => reconstructStreakFromLedger(undefined, TODAY, TEST_UID), /INVALID_RECORDS_ARRAY/);
      assert.throws(() => reconstructStreakFromLedger(123, TODAY, TEST_UID), /INVALID_RECORDS_ARRAY/);
      assert.throws(() => reconstructStreakFromLedger("[]", TODAY, TEST_UID), /INVALID_RECORDS_ARRAY/);
      assert.throws(() => reconstructStreakFromLedger({}, TODAY, TEST_UID), /INVALID_RECORDS_ARRAY/);
    });

    it("reconstructs 7-day progression with day-7 bonus proof", () => {
      const records = [
        { id: 1, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
        { id: 2, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-02`, metadata: { dayDate: "2026-11-02", baseReward: 10, bonusReward: 0 } },
        { id: 3, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-03`, metadata: { dayDate: "2026-11-03", baseReward: 10, bonusReward: 0 } },
        { id: 4, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-04`, metadata: { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 } },
        { id: 5, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-05`, metadata: { dayDate: "2026-11-05", baseReward: 10, bonusReward: 0 } },
        { id: 6, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-06`, metadata: { dayDate: "2026-11-06", baseReward: 10, bonusReward: 0 } },
        { id: 7, user_id: TEST_UID, amount: 50, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-07`, metadata: { dayDate: "2026-11-07", baseReward: 10, bonusReward: 40 } },
      ];

      const state = reconstructStreakFromLedger(records, TODAY, TEST_UID);
      assert.strictEqual(state.streak_day, 7);
      assert.strictEqual(state.cycle_count, 0);
      assert.strictEqual(state.last_claim_date, "2026-11-07");
      assert.strictEqual(state.is_today_claimed, false);
      assert.strictEqual(state.next_streak_day, 1);
      assert.strictEqual(state.next_base_reward, 10);
      assert.strictEqual(state.next_bonus_reward, 0);
      assert.strictEqual(state.next_total_reward, 10);
    });

    it("reconstructs cycle boundary transition on Day 8 and Day 15", () => {
      const records8 = [];
      for (let d = 1; d <= 8; d++) {
        const dateStr = `2026-11-0${d}`;
        const isDay7 = d === 7;
        const base = 10;
        const bonus = isDay7 ? 40 : 0;
        records8.push({
          id: d,
          user_id: TEST_UID,
          amount: base + bonus,
          status: "completed",
          tx_type: "daily_checkin",
          source: "daily_checkin",
          ref_id: `checkin:${TEST_UID}:${dateStr}`,
          metadata: { dayDate: dateStr, baseReward: base, bonusReward: bonus },
        });
      }

      const state8 = reconstructStreakFromLedger(records8, "2026-11-08", TEST_UID);
      assert.strictEqual(state8.streak_day, 1);
      assert.strictEqual(state8.cycle_count, 1);
      assert.strictEqual(state8.last_claim_date, "2026-11-08");
      assert.strictEqual(state8.is_today_claimed, true);
    });

    it("handles gaps by resetting streak_day to 1 while preserving accumulated cycle_count", () => {
      const recordsWithGap = [];
      for (let d = 1; d <= 8; d++) {
        const dateStr = `2026-11-0${d}`;
        const isDay7 = d === 7;
        recordsWithGap.push({
          id: d,
          user_id: TEST_UID,
          amount: isDay7 ? 50 : 10,
          status: "completed",
          tx_type: "daily_checkin",
          source: "daily_checkin",
          ref_id: `checkin:${TEST_UID}:${dateStr}`,
          metadata: { dayDate: dateStr, baseReward: 10, bonusReward: isDay7 ? 40 : 0 },
        });
      }
      recordsWithGap.push({
        id: 9,
        user_id: TEST_UID,
        amount: 10,
        status: "completed",
        tx_type: "daily_checkin",
        source: "daily_checkin",
        ref_id: `checkin:${TEST_UID}:2026-11-12`,
        metadata: { dayDate: "2026-11-12", baseReward: 10, bonusReward: 0 },
      });

      const state = reconstructStreakFromLedger(recordsWithGap, "2026-11-13", TEST_UID);
      assert.strictEqual(state.streak_day, 1, "Reset to 1 after gap");
      assert.strictEqual(state.cycle_count, 1, "Preserved 1 completed cycle");
      assert.strictEqual(state.last_claim_date, "2026-11-12");
      assert.strictEqual(state.next_streak_day, 2, "Next consecutive claim is day 2");
    });

    it("sorts records strictly by dayDate ASC even if ledger IDs are out of order", () => {
      const outOfOrderRecords = [
        { id: 99, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
        { id: 50, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-02`, metadata: { dayDate: "2026-11-02", baseReward: 10, bonusReward: 0 } },
      ];

      const state = reconstructStreakFromLedger(outOfOrderRecords, "2026-11-03", TEST_UID);
      assert.strictEqual(state.streak_day, 2);
      assert.strictEqual(state.last_claim_date, "2026-11-02");
      assert.strictEqual(state.next_streak_day, 3);
    });

    it("fails closed on duplicate calendar dates", () => {
      const duplicateRecords = [
        { id: 1, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
        { id: 2, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(duplicateRecords, TODAY, TEST_UID), /LEDGER_DUPLICATE_DATE/);
    });

    it("fails closed on future dates relative to currentTehranDate", () => {
      const futureRecords = [
        { id: 1, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-10`, metadata: { dayDate: "2026-11-10", baseReward: 10, bonusReward: 0 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(futureRecords, "2026-11-08", TEST_UID), /LEDGER_FUTURE_DATE_REJECTED/);
    });

    it("fails closed on Day 7 bonus without 6 preceding days", () => {
      const forgedRecords = [
        { id: 1, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
        { id: 2, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-02`, metadata: { dayDate: "2026-11-02", baseReward: 10, bonusReward: 0 } },
        { id: 3, user_id: TEST_UID, amount: 50, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-03`, metadata: { dayDate: "2026-11-03", baseReward: 10, bonusReward: 40 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(forgedRecords, TODAY, TEST_UID), /DAY7_PROOF_VIOLATION/);
    });

    it("fails closed on truncated history when Day 7 bonus lacks preceding chain (mathematical proof)", () => {
      // Only the last 3 days of a supposed 7-day streak are provided, ending in Day 7 bonus 40
      const truncatedRecords = [
        { id: 5, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-05`, metadata: { dayDate: "2026-11-05", baseReward: 10, bonusReward: 0 } },
        { id: 6, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-06`, metadata: { dayDate: "2026-11-06", baseReward: 10, bonusReward: 0 } },
        { id: 7, user_id: TEST_UID, amount: 50, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-07`, metadata: { dayDate: "2026-11-07", baseReward: 10, bonusReward: 40 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(truncatedRecords, TODAY, TEST_UID), /DAY7_PROOF_VIOLATION/);
    });

    it("demonstrates inherent limitation: consecutive base-reward slice cannot be distinguished from fresh streak without caller completeness guarantee", () => {
      // A caller truncates history by providing only Day 5 and Day 6 (both base reward 10, bonus 0)
      // Because this 2-day slice is mathematically indistinguishable from a user claiming Day 1 and Day 2,
      // the engine will reconstruct streak_day = 2, proving why caller completeness is mandatory.
      const sliceWithoutBonus = [
        { id: 5, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-05`, metadata: { dayDate: "2026-11-05", baseReward: 10, bonusReward: 0 } },
        { id: 6, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-06`, metadata: { dayDate: "2026-11-06", baseReward: 10, bonusReward: 0 } },
      ];
      const state = reconstructStreakFromLedger(sliceWithoutBonus, "2026-11-07", TEST_UID);
      assert.strictEqual(state.streak_day, 2, "Engine projects 2 consecutive days from available slice");
      assert.strictEqual(state.next_streak_day, 3, "Engine projects day 3 for next consecutive claim");
    });

    it("strictly validates row.id as positive safe integer and rejects non-integer/coerced IDs", () => {
      const baseRec = {
        id: 1,
        user_id: TEST_UID,
        amount: 10,
        status: "completed",
        tx_type: "daily_checkin",
        source: "daily_checkin",
        ref_id: `checkin:${TEST_UID}:2026-11-01`,
        metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 },
      };

      // Valid IDs pass
      assert.doesNotThrow(() => reconstructStreakFromLedger([baseRec], TODAY, TEST_UID));
      assert.doesNotThrow(() => reconstructStreakFromLedger([{ ...baseRec, id: 999999 }], TODAY, TEST_UID));

      // Rejects non-number IDs (no string or object coercion)
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: "1" }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: null }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: undefined }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: {} }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);

      // Rejects zero, negative, floating-point, and non-safe-integer IDs
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: 0 }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: -1 }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: 1.5 }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
      assert.throws(() => reconstructStreakFromLedger([{ ...baseRec, id: Infinity }], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);

      // Rejects accessor (getter/setter) on row.id
      const getterRow = {
        get id() {
          return 1;
        },
        user_id: TEST_UID,
        amount: 10,
        status: "completed",
        tx_type: "daily_checkin",
        source: "daily_checkin",
        ref_id: `checkin:${TEST_UID}:2026-11-01`,
        metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 },
      };
      assert.throws(() => reconstructStreakFromLedger([getterRow], TODAY, TEST_UID), /LEDGER_INVALID_ROW_ID/);
    });

    it("fails closed on cross-user record leakage and mismatched user IDs", () => {
      // 1. row.user_id does not match expectedUserId
      const crossUserRecords = [
        { id: 1, user_id: "200", amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: "checkin:200:2026-11-01", metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(crossUserRecords, TODAY, TEST_UID), /LEDGER_CROSS_USER_ROW/);

      // 2. ref_id user does not match expectedUserId
      const refMismatchRecords = [
        { id: 1, user_id: TEST_UID, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: "checkin:999:2026-11-01", metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(refMismatchRecords, TODAY, TEST_UID), /LEDGER_REF_USER_MISMATCH/);

      // 3. row.user_id is invalid (non-string or non-numeric)
      const invalidUserRow = [
        { id: 1, user_id: 100, amount: 10, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 } },
      ];
      assert.throws(() => reconstructStreakFromLedger(invalidUserRow, TODAY, TEST_UID), /LEDGER_INVALID_USER_ID/);
    });

    it("rejects non-string status, tx_type, source, and ref_id without coercion", () => {
      // Base valid record template
      const baseRec = {
        id: 1,
        user_id: TEST_UID,
        amount: 10,
        status: "completed",
        tx_type: "daily_checkin",
        source: "daily_checkin",
        ref_id: `checkin:${TEST_UID}:2026-11-01`,
        metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 },
      };

      // 1. Non-string status (object with toString, array, null, undefined)
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, status: { toString: () => "completed" } }], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, status: ["completed"] }], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, status: null }], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );

      // 2. Non-string tx_type (object with toString, array, number)
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, tx_type: { toString: () => "daily_checkin" } }], TODAY, TEST_UID),
        /LEDGER_CORRUPTED_TX_TYPE/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, tx_type: 123 }], TODAY, TEST_UID),
        /LEDGER_CORRUPTED_TX_TYPE/
      );

      // 3. Non-string source (object with toString, array, null)
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, source: { toString: () => "daily_checkin" } }], TODAY, TEST_UID),
        /LEDGER_UNEXPECTED_SOURCE/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, source: null }], TODAY, TEST_UID),
        /LEDGER_UNEXPECTED_SOURCE/
      );

      // 4. Non-string ref_id (null, undefined, number, object)
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, ref_id: null }], TODAY, TEST_UID),
        /LEDGER_INVALID_REF_ID/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, ref_id: 12345 }], TODAY, TEST_UID),
        /LEDGER_INVALID_REF_ID/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ ...baseRec, ref_id: { toString: () => `checkin:${TEST_UID}:2026-11-01` } }], TODAY, TEST_UID),
        /LEDGER_INVALID_REF_ID/
      );
    });

    it("fails closed on malformed ref_id, unsettled status, or corrupted tx_type", () => {
      assert.throws(
        () => reconstructStreakFromLedger([{ id: 1, user_id: TEST_UID, status: "pending", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: "{}" }], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ id: 1, user_id: TEST_UID, status: "completed", tx_type: "reward", source: "daily_checkin", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: "{}" }], TODAY, TEST_UID),
        /LEDGER_CORRUPTED_TX_TYPE/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ id: 1, user_id: TEST_UID, status: "completed", tx_type: "daily_checkin", source: "wheel", ref_id: `checkin:${TEST_UID}:2026-11-01`, metadata: "{}" }], TODAY, TEST_UID),
        /LEDGER_UNEXPECTED_SOURCE/
      );
      assert.throws(
        () => reconstructStreakFromLedger([{ id: 1, user_id: TEST_UID, status: "completed", tx_type: "daily_checkin", source: "daily_checkin", ref_id: `checkin_v2:${TEST_UID}:2026-11-01`, metadata: "{}" }], TODAY, TEST_UID),
        /LEDGER_INVALID_REF_ID/
      );
    });

    it("rejects rows with custom prototypes or non-plain objects", () => {
      const baseRec = {
        id: 1,
        user_id: TEST_UID,
        amount: 10,
        status: "completed",
        tx_type: "daily_checkin",
        source: "daily_checkin",
        ref_id: `checkin:${TEST_UID}:2026-11-01`,
        metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 },
      };

      // Custom class prototype
      class CustomRowClass {
        constructor() {
          Object.assign(this, baseRec);
        }
      }
      assert.throws(
        () => reconstructStreakFromLedger([new CustomRowClass()], TODAY, TEST_UID),
        /LEDGER_RECORD_INVALID/
      );

      // Object.create with custom proto
      const customProto = { isCustom: true };
      const customObj = Object.create(customProto);
      Object.assign(customObj, baseRec);
      assert.throws(
        () => reconstructStreakFromLedger([customObj], TODAY, TEST_UID),
        /LEDGER_RECORD_INVALID/
      );

      // Accepts Object.create(null) null-prototype plain object
      const nullProtoObj = Object.create(null);
      Object.assign(nullProtoObj, baseRec);
      assert.doesNotThrow(() => reconstructStreakFromLedger([nullProtoObj], TODAY, TEST_UID));
    });

    it("rejects inherited properties and accessors on row fields (id, user_id, status, etc.)", () => {
      const baseRec = {
        id: 1,
        user_id: TEST_UID,
        amount: 10,
        status: "completed",
        tx_type: "daily_checkin",
        source: "daily_checkin",
        ref_id: `checkin:${TEST_UID}:2026-11-01`,
        metadata: { dayDate: "2026-11-01", baseReward: 10, bonusReward: 0 },
      };

      // 1. Missing own property id (and inherited from Object.prototype)
      const { id, ...restWithoutId } = baseRec;
      assert.throws(
        () => reconstructStreakFromLedger([restWithoutId], TODAY, TEST_UID),
        /LEDGER_INVALID_ROW_ID/
      );
      try {
        Object.prototype.id = 1;
        assert.throws(
          () => reconstructStreakFromLedger([restWithoutId], TODAY, TEST_UID),
          /LEDGER_INVALID_ROW_ID/
        );
      } finally {
        delete Object.prototype.id;
      }

      // 2. Missing own property user_id (and inherited from Object.prototype)
      const { user_id, ...restWithoutUid } = baseRec;
      assert.throws(
        () => reconstructStreakFromLedger([restWithoutUid], TODAY, TEST_UID),
        /LEDGER_INVALID_USER_ID/
      );
      try {
        Object.prototype.user_id = TEST_UID;
        assert.throws(
          () => reconstructStreakFromLedger([restWithoutUid], TODAY, TEST_UID),
          /LEDGER_INVALID_USER_ID/
        );
      } finally {
        delete Object.prototype.user_id;
      }

      // 3. Missing own property status (and inherited from Object.prototype)
      const { status, ...restWithoutStatus } = baseRec;
      assert.throws(
        () => reconstructStreakFromLedger([restWithoutStatus], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );
      try {
        Object.prototype.status = "completed";
        assert.throws(
          () => reconstructStreakFromLedger([restWithoutStatus], TODAY, TEST_UID),
          /LEDGER_UNSETTLED_TX_DETECTED/
        );
      } finally {
        delete Object.prototype.status;
      }

      // 4. Getter on user_id
      const getterUidRow = { ...baseRec };
      Object.defineProperty(getterUidRow, "user_id", {
        get() {
          return TEST_UID;
        },
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => reconstructStreakFromLedger([getterUidRow], TODAY, TEST_UID),
        /LEDGER_INVALID_USER_ID/
      );

      // 5. Getter on status
      const getterStatusRow = { ...baseRec };
      Object.defineProperty(getterStatusRow, "status", {
        get() {
          return "completed";
        },
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => reconstructStreakFromLedger([getterStatusRow], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );

      // 6. Setter on status
      const setterStatusRow = { ...baseRec };
      Object.defineProperty(setterStatusRow, "status", {
        set(v) {},
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => reconstructStreakFromLedger([setterStatusRow], TODAY, TEST_UID),
        /LEDGER_UNSETTLED_TX_DETECTED/
      );

      // 7. Missing own property amount (and inherited from Object.prototype)
      const { amount, ...restWithoutAmount } = baseRec;
      assert.throws(
        () => reconstructStreakFromLedger([restWithoutAmount], TODAY, TEST_UID),
        /LEDGER_AMOUNT_MATH_MISMATCH/
      );
      try {
        Object.prototype.amount = 10;
        assert.throws(
          () => reconstructStreakFromLedger([restWithoutAmount], TODAY, TEST_UID),
          /LEDGER_AMOUNT_MATH_MISMATCH/
        );
      } finally {
        delete Object.prototype.amount;
      }
    });

    it("documents established contract: next_streak_day behavior when today's claim completes Day 7", () => {
      // 7-day history ending today (2026-11-07 is both day-7 claim date and currentTehranDate)
      const DAY7_DATE = "2026-11-07";
      const records7 = [];
      for (let d = 1; d <= 7; d++) {
        const dateStr = `2026-11-0${d}`;
        const isDay7 = d === 7;
        const base = 10;
        const bonus = isDay7 ? 40 : 0;
        records7.push({
          id: d,
          user_id: TEST_UID,
          amount: base + bonus,
          status: "completed",
          tx_type: "daily_checkin",
          source: "daily_checkin",
          ref_id: `checkin:${TEST_UID}:${dateStr}`,
          metadata: { dayDate: dateStr, baseReward: base, bonusReward: bonus },
        });
      }

      const state = reconstructStreakFromLedger(records7, DAY7_DATE, TEST_UID);

      // Established Contract Assertions:
      // 1. streak_day reflects that day 7 was achieved today
      assert.strictEqual(state.streak_day, 7);
      // 2. cycle_count remains 0 until day 8 is claimed in the subsequent cycle
      assert.strictEqual(state.cycle_count, 0);
      // 3. is_today_claimed is true because last_claim_date === currentTehranDate
      assert.strictEqual(state.is_today_claimed, true);
      assert.strictEqual(state.last_claim_date, DAY7_DATE);
      // 4. In established contract, when is_today_claimed is true, next_streak_day equals streak_day
      //    (reflecting current claim day's reward for idempotent repeat responses)
      assert.strictEqual(state.next_streak_day, 7);
      assert.strictEqual(state.next_base_reward, 10);
      assert.strictEqual(state.next_bonus_reward, 40);
      assert.strictEqual(state.next_total_reward, 50);
      assert.strictEqual(state.total_valid_records, 7);
    });
  });

  describe("5. validateIdempotentMatchStrict", () => {
    const canonicalTx = {
      user_id: "12345",
      amount: 10,
      tx_type: "daily_checkin",
      description: "Daily check-in reward (2026-11-04)",
      ref_id: "checkin:12345:2026-11-04",
      status: "completed",
      source: "daily_checkin",
      metadata: JSON.stringify({ dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 }),
    };

    const validReq = {
      userId: "12345",
      expectedSignedAmount: 10,
      txType: "daily_checkin",
      description: "Daily check-in reward (2026-11-04)",
      refId: "checkin:12345:2026-11-04",
      status: "completed",
      source: "daily_checkin",
      metadata: { dayDate: "2026-11-04", baseReward: 10, bonusReward: 0 },
      opName: "claimDailyCheckin",
    };

    it("passes cleanly when all 10 fields match exactly", () => {
      assert.doesNotThrow(() => validateIdempotentMatchStrict(canonicalTx, validReq));
    });

    it("rejects incomplete, null, or invalid required contract object", () => {
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, null), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, {}), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, userId: 12345 }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, source: undefined }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, description: "" }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, status: "pending" }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, metadata: null }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
    });

    it("throws on mismatch in user_id, amount, tx_type, ref_id, status, source, or description", () => {
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, userId: "99999", refId: "checkin:99999:2026-11-04" }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, expectedSignedAmount: 50, metadata: { dayDate: "2026-11-04", baseReward: 10, bonusReward: 40 } }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, txType: "reward" }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, refId: "checkin:12345:2026-11-05", metadata: { dayDate: "2026-11-05", baseReward: 10, bonusReward: 0 }, description: "Daily check-in reward (2026-11-05)" }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict({ ...canonicalTx, status: "pending" }, validReq), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict({ ...canonicalTx, source: "promo" }, validReq), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict({ ...canonicalTx, description: "Tampered desc" }, validReq), /IDEMPOTENCY_CONFLICT_MISMATCH/);
    });

    it("throws on mismatch in metadata (dayDate, baseReward, bonusReward)", () => {
      assert.throws(
        () => validateIdempotentMatchStrict(canonicalTx, { ...validReq, refId: "checkin:12345:2026-11-05", description: "Daily check-in reward (2026-11-05)", metadata: { dayDate: "2026-11-05", baseReward: 10, bonusReward: 0 } }),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );
      assert.throws(
        () => validateIdempotentMatchStrict(canonicalTx, { ...validReq, metadata: { dayDate: "2026-11-04", baseReward: 20, bonusReward: 0 } }),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );
      assert.throws(
        () => validateIdempotentMatchStrict(canonicalTx, { ...validReq, expectedSignedAmount: 50, metadata: { dayDate: "2026-11-04", baseReward: 10, bonusReward: 40 } }),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );
    });

    it("rejects coercion of amount or missing existing row", () => {
      assert.throws(() => validateIdempotentMatchStrict(null, validReq), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      const stringAmountTx = { ...canonicalTx, amount: "10" };
      assert.throws(() => validateIdempotentMatchStrict(stringAmountTx, validReq), /IDEMPOTENCY_CONFLICT_MISMATCH/);
      assert.throws(() => validateIdempotentMatchStrict(canonicalTx, { ...validReq, expectedSignedAmount: "10" }), /IDEMPOTENCY_CONFLICT_MISMATCH/);
    });

    it("rejects existingTx with custom prototype, inherited properties, or accessor descriptors", () => {
      // 1. Custom class prototype on existingTx
      class CustomTxClass {
        constructor() {
          Object.assign(this, canonicalTx);
        }
      }
      assert.throws(
        () => validateIdempotentMatchStrict(new CustomTxClass(), validReq),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );

      // 2. Object.create with custom proto on existingTx
      const customProtoTx = Object.create({ isCustom: true });
      Object.assign(customProtoTx, canonicalTx);
      assert.throws(
        () => validateIdempotentMatchStrict(customProtoTx, validReq),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );

      // 3. Accepts Object.create(null) null-prototype plain object for existingTx
      const nullProtoTx = Object.create(null);
      Object.assign(nullProtoTx, canonicalTx);
      assert.doesNotThrow(() => validateIdempotentMatchStrict(nullProtoTx, validReq));

      // 4. Inherited user_id on prototype
      const { user_id, ...txWithoutUid } = canonicalTx;
      const protoWithUidTx = Object.create({ user_id: "12345" });
      Object.assign(protoWithUidTx, txWithoutUid);
      assert.throws(
        () => validateIdempotentMatchStrict(protoWithUidTx, validReq),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );

      // 5. Getter on user_id
      const getterUidTx = { ...canonicalTx };
      Object.defineProperty(getterUidTx, "user_id", {
        get() {
          return "12345";
        },
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => validateIdempotentMatchStrict(getterUidTx, validReq),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );

      // 6. Setter on status
      const setterStatusTx = { ...canonicalTx };
      Object.defineProperty(setterStatusTx, "status", {
        set(v) {},
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => validateIdempotentMatchStrict(setterStatusTx, validReq),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );

      // 7. Inherited amount on prototype
      const { amount, ...txWithoutAmount } = canonicalTx;
      const protoWithAmountTx = Object.create({ amount: 10 });
      Object.assign(protoWithAmountTx, txWithoutAmount);
      assert.throws(
        () => validateIdempotentMatchStrict(protoWithAmountTx, validReq),
        /IDEMPOTENCY_CONFLICT_MISMATCH/
      );
    });
  });
});
