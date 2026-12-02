// Disciplinary penalties suggested for repeated lateness. Pure functions, so the rules can be unit-tested.
//
// Every working day on which an employee arrives after the grace period counts as one lateness in that month.
// The tiers say how many days of pay the penalty for the Nth lateness is, e.g.
//   [{ count: 3, days: 0.25 }, { count: 4, days: 0.5 }, { count: 5, days: 1 }]
// → 1st and 2nd: nothing, 3rd: quarter day, 4th: half day, 5th and every one after it: one day.
//
// These are only suggestions: they are created as "pending" and count in the salary only after a manager approves
// them. They come on top of the deduction for unworked late minutes, which is a separate thing (lateDeduction.js).
import { roundMoney } from './lateDeduction.js';

export const DEFAULT_LATE_PENALTY_TIERS = [
  { count: 3, days: 0.25 },
  { count: 4, days: 0.5 },
  { count: 5, days: 1 },
];

/** Penalty (in days of pay) for the Nth lateness of the month: the tier with the highest count ≤ N, or 0. */
export function penaltyDaysFor(occurrence, tiers) {
  let days = 0;
  let best = 0;
  for (const tier of tiers ?? []) {
    if (tier.count <= occurrence && tier.count >= best) { best = tier.count; days = Number(tier.days) || 0; }
  }
  return days;
}

/** Pay for one day, used to price a penalty: monthly basic ÷ 30, hourly rate × paid hours per day. */
export function dailyPayFor(user, standardDailyHours = 9) {
  if (!user) return 0;
  if (user.salary_type === 'hourly') return (Number(user.hourly_rate) || 0) * (Number(standardDailyHours) > 0 ? Number(standardDailyHours) : 9);
  return (Number(user.basic_salary) || 0) / 30;
}

/**
 * The penalties that should exist for one employee and month.
 * @param lateDays  attendance days of the month on which the employee was late beyond the grace period
 *                  ({ date, actual_late_minutes }), in any order
 * @returns one entry per penalised day: { date, occurrence, days, amount, actual_late_minutes }
 */
export function planLatePenalties(lateDays, tiers, dailyPay) {
  const ordered = [...(lateDays ?? [])].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const plan = [];
  ordered.forEach((day, index) => {
    const occurrence = index + 1;
    const days = penaltyDaysFor(occurrence, tiers);
    if (days > 0) {
      plan.push({ date: day.date, occurrence, days, amount: roundMoney(days * dailyPay), actual_late_minutes: Number(day.actual_late_minutes) || 0 });
    }
  });
  return plan;
}

/** Stable key of the automatic penalty for an employee's day, so the same day can never be penalised twice. */
export const latePenaltyKey = (userId, date) => `late:${userId}:${date}`;

/** Text stored as the penalty's reason (Arabic, the company language). */
export function latePenaltyReason({ occurrence, days, actual_late_minutes: minutes }) {
  const dayText = days === 1 ? 'يوم' : days === 0.5 ? 'نصف يوم' : days === 0.25 ? 'ربع يوم' : `${days} يوم`;
  return `تأخير للمرة رقم ${occurrence} هذا الشهر (${minutes} دقيقة) — جزاء ${dayText}`;
}
