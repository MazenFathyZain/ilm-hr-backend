import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  DEFAULT_LATE_PENALTY_TIERS, dailyPayFor, latePenaltyKey, latePenaltyReason, penaltyDaysFor, planLatePenalties,
} from '../src/services/latePenalty.js';

const tiers = DEFAULT_LATE_PENALTY_TIERS;
const lateDay = (date, minutes = 30) => ({ date, actual_late_minutes: minutes });

describe('penalty tiers', () => {
  test('1st and 2nd lateness: nothing; 3rd: quarter day; 4th: half day; 5th and later: one day', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 10].map((n) => penaltyDaysFor(n, tiers)), [0, 0, 0.25, 0.5, 1, 1, 1]);
  });
  test('tiers can be given in any order', () => {
    assert.equal(penaltyDaysFor(4, [{ count: 5, days: 1 }, { count: 3, days: 0.25 }, { count: 4, days: 0.5 }]), 0.5);
  });
  test('no tiers means no penalty', () => {
    assert.equal(penaltyDaysFor(9, []), 0);
    assert.equal(penaltyDaysFor(9, undefined), 0);
  });
});

describe('daily pay', () => {
  test('monthly: basic ÷ 30', () => assert.equal(dailyPayFor({ salary_type: 'monthly', basic_salary: 15000 }), 500));
  test('hourly: hourly rate × 9 paid hours', () => assert.equal(dailyPayFor({ salary_type: 'hourly', hourly_rate: 50 }, 9), 450));
});

describe('monthly plan', () => {
  test('counts lateness in date order and prices each penalty', () => {
    const plan = planLatePenalties(
      [lateDay('2026-11-05'), lateDay('2026-11-02'), lateDay('2026-11-04', 45), lateDay('2026-11-03'), lateDay('2026-11-09')],
      tiers, 500,
    );
    assert.deepEqual(plan, [
      { date: '2026-11-04', occurrence: 3, days: 0.25, amount: 125, actual_late_minutes: 45 },
      { date: '2026-11-05', occurrence: 4, days: 0.5, amount: 250, actual_late_minutes: 30 },
      { date: '2026-11-09', occurrence: 5, days: 1, amount: 500, actual_late_minutes: 30 },
    ]);
  });

  test('two late days in a month → no penalty', () => {
    assert.deepEqual(planLatePenalties([lateDay('2026-11-02'), lateDay('2026-11-03')], tiers, 500), []);
  });

  test('the same records always give the same plan (re-running never adds penalties)', () => {
    const days = [lateDay('2026-11-02'), lateDay('2026-11-03'), lateDay('2026-11-04')];
    assert.deepEqual(planLatePenalties(days, tiers, 500), planLatePenalties(days, tiers, 500));
  });

  test('amounts are rounded to 2 decimals', () => {
    const plan = planLatePenalties([lateDay('a'), lateDay('b'), lateDay('c')], tiers, 15000 / 31);
    assert.equal(plan[0].amount, 120.97);
  });
});

describe('keys and reasons', () => {
  test('one key per employee and day', () => {
    assert.equal(latePenaltyKey(7, '2026-11-04'), 'late:7:2026-11-04');
    assert.notEqual(latePenaltyKey(7, '2026-11-04'), latePenaltyKey(8, '2026-11-04'));
  });
  test('reason names the occurrence, minutes and penalty', () => {
    assert.equal(latePenaltyReason({ occurrence: 3, days: 0.25, actual_late_minutes: 45 }), 'تأخير للمرة رقم 3 هذا الشهر (45 دقيقة) — جزاء ربع يوم');
    assert.equal(latePenaltyReason({ occurrence: 5, days: 1, actual_late_minutes: 20 }), 'تأخير للمرة رقم 5 هذا الشهر (20 دقيقة) — جزاء يوم');
  });
});
