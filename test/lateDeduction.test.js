import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  calculateLateDeduction, effectiveHourlyRate, roundMoney, scheduledStartFor, summariseLateDeductions,
} from '../src/services/lateDeduction.js';

const TZ = 'Africa/Cairo';
// 2026-12-01 09:00 in Cairo (UTC+2 in December) = 07:00 UTC.
const START = '2026-12-01T07:00:00.000Z';
const at = (minutesAfterStart, seconds = 0) => new Date(Date.parse(START) + minutesAfterStart * 60_000 + seconds * 1000).toISOString();
const calc = (lateMinutes, extra = {}) =>
  calculateLateDeduction({ scheduledStartAt: START, checkInAt: at(lateMinutes), gracePeriodMinutes: 15, hourlyRate: 50, ...extra });

describe('late deduction: business examples (hourly rate 50, grace 15)', () => {
  const examples = [
    [10, 0, 0],
    [15, 0, 0],
    [20, 5, 4.17],
    [30, 15, 12.5],
    [45, 30, 25],
    [60, 45, 37.5],
  ];
  for (const [actual, deductible, deduction] of examples) {
    test(`${actual} min late → ${deductible} deductible min → ${deduction} EGP`, () => {
      const r = calc(actual);
      assert.equal(r.status, 'present');
      assert.equal(r.actual_late_minutes, actual);
      assert.equal(r.grace_period_minutes, 15);
      assert.equal(r.deductible_late_minutes, deductible);
      assert.equal(r.hourly_rate, 50);
      assert.equal(r.late_deduction, deduction);
    });
  }

  test('stores the scheduled start and the actual check-in time', () => {
    const r = calc(20);
    assert.equal(r.scheduled_start_at, START);
    assert.equal(r.actual_check_in_at, at(20));
  });
});

describe('late deduction: edge cases', () => {
  test('arriving early or exactly on time is never late', () => {
    assert.equal(calc(-30).actual_late_minutes, 0);
    assert.equal(calc(-30).late_deduction, 0);
    assert.equal(calc(0).late_deduction, 0);
  });

  test('exactly at the grace limit is not deducted; one minute after is', () => {
    assert.equal(calc(15).late_deduction, 0);
    assert.equal(calc(16).deductible_late_minutes, 1);
    assert.equal(calc(16).late_deduction, 0.83);
  });

  test('minutes are not rounded to 5/15/30 and seconds are not charged', () => {
    const r = calculateLateDeduction({ scheduledStartAt: START, checkInAt: at(22, 59), gracePeriodMinutes: 15, hourlyRate: 50 });
    assert.equal(r.actual_late_minutes, 22);
    assert.equal(r.deductible_late_minutes, 7);
    assert.equal(r.late_deduction, 5.83);
    // 15 min 59 s is still within the grace period.
    assert.equal(calculateLateDeduction({ scheduledStartAt: START, checkInAt: at(15, 59), gracePeriodMinutes: 15, hourlyRate: 50 }).late_deduction, 0);
  });

  test('the grace period is configurable', () => {
    assert.equal(calc(20, { gracePeriodMinutes: 0 }).late_deduction, roundMoney((20 * 50) / 60));
    assert.equal(calc(20, { gracePeriodMinutes: 30 }).late_deduction, 0);
  });

  test('a missing check-in is reported as missing, never as zero lateness', () => {
    assert.deepEqual(calculateLateDeduction({ scheduledStartAt: START, checkInAt: null, gracePeriodMinutes: 15, hourlyRate: 50 }), { status: 'missing' });
    assert.deepEqual(calculateLateDeduction({ scheduledStartAt: null, checkInAt: at(20), gracePeriodMinutes: 15, hourlyRate: 50 }), { status: 'missing' });
  });

  test('money is rounded to 2 decimals only at the end', () => {
    assert.equal(roundMoney(1.005), 1.01);
    assert.equal(roundMoney(4.166666), 4.17);
    // 7 deductible minutes at 33.33/h = 3.8885 → 3.89
    assert.equal(calc(22, { hourlyRate: 33.33 }).late_deduction, 3.89);
  });
});

describe('scheduled shift start', () => {
  test('different employees can have different start times', () => {
    const checkIn = '2026-12-01T08:20:00.000Z'; // 10:20 Cairo
    const nine = scheduledStartFor('2026-12-01', '09:00', checkIn, TZ);
    const ten = scheduledStartFor('2026-12-01', '10:00', checkIn, TZ);
    assert.equal(calculateLateDeduction({ scheduledStartAt: nine, checkInAt: checkIn, hourlyRate: 60 }).actual_late_minutes, 80);
    assert.equal(calculateLateDeduction({ scheduledStartAt: ten, checkInAt: checkIn, hourlyRate: 60 }).actual_late_minutes, 20);
  });

  test('a night shift starting before midnight matches a check-in just after midnight', () => {
    // Shift 23:30; check-in 00:20 local on the next calendar day (work_date = 2026-12-02).
    const checkIn = '2026-12-01T22:20:00.000Z';
    const start = scheduledStartFor('2026-12-02', '23:30', checkIn, TZ);
    assert.equal(start, '2026-12-01T21:30:00.000Z');
    const r = calculateLateDeduction({ scheduledStartAt: start, checkInAt: checkIn, gracePeriodMinutes: 15, hourlyRate: 50 });
    assert.equal(r.actual_late_minutes, 50);
    assert.equal(r.late_deduction, 29.17);
  });

  test('a check-in just before a midnight shift start is early, not a day late', () => {
    // Shift 00:00; check-in 23:50 the evening before.
    const checkIn = '2026-12-01T21:50:00.000Z';
    const start = scheduledStartFor('2026-12-01', '00:00', checkIn, TZ);
    assert.equal(start, '2026-12-01T22:00:00.000Z');
    assert.equal(calculateLateDeduction({ scheduledStartAt: start, checkInAt: checkIn, hourlyRate: 50 }).actual_late_minutes, 0);
  });

  test('a stored shift start keeps old days unchanged after a schedule change', () => {
    // The day was recorded with a 09:00 start; the employee later moves to 08:00.
    const checkIn = at(20);
    const stored = calculateLateDeduction({ scheduledStartAt: START, checkInAt: checkIn, gracePeriodMinutes: 15, hourlyRate: 50 });
    const recalculated = calculateLateDeduction({ scheduledStartAt: stored.scheduled_start_at, checkInAt: checkIn, gracePeriodMinutes: stored.grace_period_minutes, hourlyRate: stored.hourly_rate });
    assert.deepEqual(recalculated, stored);
    const withNewSchedule = scheduledStartFor('2026-12-01', '08:00', checkIn, TZ);
    assert.equal(calculateLateDeduction({ scheduledStartAt: withNewSchedule, checkInAt: checkIn, hourlyRate: 50 }).actual_late_minutes, 80);
  });
});

describe('hourly rate', () => {
  test('hourly employees use their own rate', () => {
    assert.equal(effectiveHourlyRate({ salary_type: 'hourly', hourly_rate: 50, basic_salary: 0 }), 50);
  });
  test('monthly salary ÷ 30 days ÷ 9 paid hours', () => {
    assert.equal(effectiveHourlyRate({ salary_type: 'monthly', basic_salary: 13500 }, 9), 50);
    assert.equal(effectiveHourlyRate({ salary_type: 'monthly', basic_salary: 6000 }, 9), 22.2222);
  });
});

describe('monthly summary', () => {
  const row = (date, actual, deductible, deduction) => ({
    work_date: date, check_in_at: `${date}T07:${String(actual).padStart(2, '0')}:00.000Z`, scheduled_start_at: `${date}T07:00:00.000Z`,
    actual_late_minutes: actual, grace_period_minutes: 15, deductible_late_minutes: deductible, hourly_rate: 50, late_deduction: deduction,
  });

  test('totals equal the sum of the daily lines', () => {
    const s = summariseLateDeductions([row('2026-12-03', 20, 5, 4.17), row('2026-12-01', 10, 0, 0), row('2026-12-02', 45, 30, 25)]);
    assert.equal(s.total_deduction, 29.17);
    assert.equal(s.total_actual_late_minutes, 75);
    assert.equal(s.total_deductible_late_minutes, 35);
    assert.equal(s.late_days, 2);
    assert.deepEqual(s.days.map((d) => d.date), ['2026-12-01', '2026-12-02', '2026-12-03']);
  });

  test('missing check-ins and not-yet-calculated records are skipped, not counted as zero', () => {
    const s = summariseLateDeductions([
      { work_date: '2026-12-04', check_in_at: null },
      { work_date: '2026-12-05', check_in_at: '2026-12-05T07:30:00.000Z', actual_late_minutes: null, late_deduction: null },
      row('2026-12-06', 30, 15, 12.5),
    ]);
    assert.equal(s.days.length, 1);
    assert.equal(s.total_deduction, 12.5);
  });

  test('recalculating the same month gives the same total (no double counting)', () => {
    const records = [row('2026-12-01', 20, 5, 4.17), row('2026-12-02', 60, 45, 37.5)];
    assert.deepEqual(summariseLateDeductions(records), summariseLateDeductions(records));
    assert.equal(summariseLateDeductions(records).total_deduction, 41.67);
  });
});
