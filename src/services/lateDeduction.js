// Deduction for unworked time caused by late arrival.
//
//   actualLateMinutes     = max(0, checkInTime − scheduledStartTime)        (whole minutes, never rounded to 5/15/30)
//   deductibleLateMinutes = max(0, actualLateMinutes − gracePeriodMinutes)
//   lateDeduction         = deductibleLateMinutes × hourlyRate / 60          (rounded to 2 decimals at the end)
//
// This is NOT a disciplinary penalty: it only removes pay for time that was not worked. Disciplinary
// penalties stay manual (adjustments table) and need a manager's decision.
// Pure functions only, so the rules can be unit-tested without a database.
import { addDays, zonedToUtcIso } from '../utils/time.js';

const MINUTE_MS = 60_000;

/** Rounds money to 2 decimals (half away from zero), avoiding binary floating point drift such as 1.005 → 1.00. */
export function roundMoney(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return 0;
  return Math.sign(value) * Math.round((Math.abs(value) + Number.EPSILON) * 100) / 100;
}

/** Hourly rates are stored with 4 decimals so a monthly salary converted to an hourly rate stays precise. */
export const roundRate = (n) => Math.round((Number(n) + Number.EPSILON) * 10_000) / 10_000;

/**
 * Hourly rate used to price late minutes.
 * Hourly employees: their own rate. Monthly employees: basic ÷ 30 days ÷ paid hours per day (9 by default;
 * break time is paid and included in those hours).
 */
export function effectiveHourlyRate(user, standardDailyHours = 9) {
  if (!user) return 0;
  if (user.salary_type === 'hourly') return roundRate(Number(user.hourly_rate) || 0);
  const hours = Number(standardDailyHours) > 0 ? Number(standardDailyHours) : 9;
  return roundRate((Number(user.basic_salary) || 0) / 30 / hours);
}

/**
 * The scheduled shift start (UTC ISO) that a check-in belongs to.
 * The shift start is taken on the work date, the day before or the day after — whichever is closest to the
 * check-in — so a shift that starts late at night (e.g. 23:30) and a check-in just after midnight are matched
 * correctly, and arriving a little early never counts as being a whole day late.
 */
export function scheduledStartFor(workDate, workStart, checkInAt, timeZone) {
  const checkIn = Date.parse(checkInAt);
  if (!workDate || !workStart || !Number.isFinite(checkIn)) return null;
  let best = null;
  for (const date of [addDays(workDate, -1), workDate, addDays(workDate, 1)]) {
    const iso = zonedToUtcIso(date, workStart, timeZone);
    const distance = Math.abs(checkIn - Date.parse(iso));
    if (!best || distance < best.distance) best = { iso, distance };
  }
  return best.iso;
}

/**
 * Lateness and deduction for one attendance record.
 * Returns `{ status: 'missing' }` when there is no check-in: a missing record is never treated as
 * "on time" (zero) — absence is handled separately by the absence rules.
 */
export function calculateLateDeduction({ scheduledStartAt, checkInAt, gracePeriodMinutes = 15, hourlyRate = 0 }) {
  if (!checkInAt) return { status: 'missing' };
  const start = Date.parse(scheduledStartAt);
  const checkIn = Date.parse(checkInAt);
  if (!Number.isFinite(start) || !Number.isFinite(checkIn)) return { status: 'missing' };

  const grace = Math.max(0, Math.floor(Number(gracePeriodMinutes) || 0));
  const rate = Math.max(0, Number(hourlyRate) || 0);
  // Whole elapsed minutes: 20 min 59 s late counts as 20 minutes (seconds are never charged).
  const actualLateMinutes = Math.max(0, Math.floor((checkIn - start) / MINUTE_MS));
  const deductibleLateMinutes = Math.max(0, actualLateMinutes - grace);
  return {
    status: 'present',
    scheduled_start_at: new Date(start).toISOString(),
    actual_check_in_at: new Date(checkIn).toISOString(),
    actual_late_minutes: actualLateMinutes,
    grace_period_minutes: grace,
    deductible_late_minutes: deductibleLateMinutes,
    hourly_rate: roundRate(rate),
    late_deduction: roundMoney((deductibleLateMinutes * rate) / 60),
  };
}

/**
 * Month totals from attendance records that already carry their stored late fields.
 * Each record contributes exactly once (one row per employee per day), so recalculating never double-counts.
 * Records without a check-in or without stored late fields are skipped.
 */
export function summariseLateDeductions(records) {
  const days = [];
  for (const r of records ?? []) {
    if (!r.check_in_at || r.actual_late_minutes == null || r.late_deduction == null) continue;
    days.push({
      date: r.work_date,
      scheduled_start_at: r.scheduled_start_at,
      actual_check_in_at: r.check_in_at,
      actual_late_minutes: Number(r.actual_late_minutes),
      grace_period_minutes: Number(r.grace_period_minutes),
      deductible_late_minutes: Number(r.deductible_late_minutes),
      hourly_rate: Number(r.hourly_rate),
      late_deduction: Number(r.late_deduction),
      excused: Boolean(Number(r.late_excused)),
      excuse_reason: r.late_excuse_reason ?? null,
    });
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  // Days a manager excused are listed (marked excused) but deduct nothing.
  const counted = days.filter((d) => !d.excused);
  return {
    days: days.filter((d) => d.actual_late_minutes > 0),
    late_days: counted.filter((d) => d.deductible_late_minutes > 0).length,
    excused_days: days.filter((d) => d.excused && d.actual_late_minutes > 0).length,
    total_actual_late_minutes: counted.reduce((s, d) => s + d.actual_late_minutes, 0),
    total_deductible_late_minutes: counted.reduce((s, d) => s + d.deductible_late_minutes, 0),
    // The sum of the (already rounded) daily amounts, so the total always equals the lines shown.
    total_deduction: roundMoney(counted.reduce((s, d) => s + d.late_deduction, 0)),
  };
}
