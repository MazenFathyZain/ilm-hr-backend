import { all, get, run, tx } from '../db/index.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';
import { monthRange } from '../utils/time.js';
import { assertDate, assertNumber, assertOneOf, requireFields } from '../utils/validate.js';
import { dailyPayFor, latePenaltyKey, latePenaltyReason, planLatePenalties } from './latePenalty.js';
import { notify } from './notifications.js';
import { getSettings } from './settings.js';

const SELECT = `SELECT a.*, u.name AS user_name, c.name AS created_by_name, r.name AS reviewed_by_name
                FROM adjustments a JOIN users u ON u.id = a.user_id LEFT JOIN users c ON c.id = a.created_by
                LEFT JOIN users r ON r.id = a.reviewed_by`;

export function listAdjustments({ user_id, kind, from, to, status } = {}) {
  const where = ['1 = 1'];
  const params = [];
  if (user_id) { where.push('a.user_id = ?'); params.push(Number(user_id)); }
  if (kind) { where.push('a.kind = ?'); params.push(assertOneOf(kind, ['penalty', 'reward'], 'kind')); }
  if (status) { where.push('a.status = ?'); params.push(assertOneOf(status, ['approved', 'pending', 'rejected'], 'status')); }
  if (from) { where.push('a.date >= ?'); params.push(assertDate(from, 'from')); }
  if (to) { where.push('a.date <= ?'); params.push(assertDate(to, 'to')); }
  return all(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.status = 'pending' DESC, a.date DESC, a.id DESC`, ...params);
}

export async function createAdjustment(actor, body) {
  requireFields(body, ['user_id', 'kind', 'reason', 'date']);
  const userId = Number(body.user_id);
  const user = await get('SELECT salary_type, hourly_rate FROM users WHERE id = ?', userId);
  if (!user) throw notFound('Employee');
  const kind = assertOneOf(body.kind, ['penalty', 'reward'], 'kind');
  // Hourly employees can be given a number of hours instead of an amount; it is priced at their current rate.
  let hours = null;
  let amount;
  if (body.hours !== undefined && body.hours !== null && body.hours !== '') {
    hours = assertNumber(body.hours, 'hours', { min: 0.01, max: 1000 });
    if (user.salary_type !== 'hourly' || !(Number(user.hourly_rate) > 0)) {
      throw badRequest('hours can only be used for hourly employees with an hourly rate');
    }
    amount = Math.round(hours * Number(user.hourly_rate) * 100) / 100;
  } else {
    amount = assertNumber(body.amount ?? 0, 'amount', { min: 0 });
  }
  const { lastInsertRowid } = await run(
    'INSERT INTO adjustments (user_id, kind, amount, hours, reason, date, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
    userId, kind, amount, hours, String(body.reason).trim(), assertDate(body.date, 'date'), actor.id,
  );
  await notify(userId, kind, { reason: String(body.reason).trim() }, { adjustment_id: lastInsertRowid });
  return get(`${SELECT} WHERE a.id = ?`, lastInsertRowid);
}

export async function deleteAdjustment(id) {
  const row = await get('SELECT source FROM adjustments WHERE id = ?', id);
  if (!row) throw notFound('Penalty/reward');
  // An automatic penalty is kept as "rejected" instead of being deleted, so it is not suggested again for that day.
  if (row.source === 'late_auto') await run("UPDATE adjustments SET status = 'rejected' WHERE id = ?", id);
  else await run('DELETE FROM adjustments WHERE id = ?', id);
}

/** Approve or reject a suggested penalty. Only approved penalties count in the salary; the employee is told on approval. */
export async function reviewAdjustment(actor, id, decision) {
  const status = assertOneOf(decision, ['approved', 'rejected'], 'decision');
  const row = await get('SELECT * FROM adjustments WHERE id = ?', id);
  if (!row) throw notFound('Penalty/reward');
  if (row.status !== 'pending') throw conflict('Only pending penalties can be reviewed', 'already_reviewed');
  await run('UPDATE adjustments SET status = ?, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP(3) WHERE id = ?', status, actor.id, id);
  if (status === 'approved') await notify(row.user_id, row.kind, { reason: row.reason }, { adjustment_id: id });
  return get(`${SELECT} WHERE a.id = ?`, id);
}

/**
 * Brings the automatic lateness penalties of one employee and month in line with the attendance records.
 * Called after every check-in and attendance correction. Safe to run any number of times:
 *   - each day has a fixed key, so a day is never penalised twice;
 *   - pending suggestions are added, updated or removed to match the current records and settings;
 *   - penalties a manager already approved or rejected are never changed.
 */
export async function syncLatePenalties(userId, workDate) {
  const month = String(workDate).slice(0, 7);
  const { from, to } = monthRange(month);
  const settings = await getSettings();
  const user = await get('SELECT salary_type, hourly_rate, basic_salary FROM users WHERE id = ?', userId);
  if (!user) return;
  const lateDays = settings.late_penalty_enabled === false ? [] : await all(
    `SELECT work_date AS date, actual_late_minutes FROM attendance
     WHERE user_id = ? AND work_date BETWEEN ? AND ? AND check_in_at IS NOT NULL AND deductible_late_minutes > 0 AND late_excused = 0`,
    userId, from, to,
  );
  const plan = planLatePenalties(lateDays, settings.late_penalty_tiers, dailyPayFor(user, settings.standard_daily_hours));
  const wanted = new Map(plan.map((p) => [latePenaltyKey(userId, p.date), p]));

  await tx(async () => {
    const existing = await all(
      "SELECT id, auto_key, status, amount, days, reason FROM adjustments WHERE user_id = ? AND source = 'late_auto' AND date BETWEEN ? AND ?",
      userId, from, to,
    );
    const seen = new Set();
    for (const row of existing) {
      seen.add(row.auto_key);
      if (row.status !== 'pending') continue; // already decided by a manager
      const p = wanted.get(row.auto_key);
      if (!p) { await run('DELETE FROM adjustments WHERE id = ?', row.id); continue; }
      const reason = latePenaltyReason(p);
      if (Number(row.amount) !== p.amount || Number(row.days) !== p.days || row.reason !== reason) {
        await run('UPDATE adjustments SET amount = ?, days = ?, reason = ? WHERE id = ?', p.amount, p.days, reason, row.id);
      }
    }
    for (const [key, p] of wanted) {
      if (seen.has(key)) continue;
      await run(
        `INSERT INTO adjustments (user_id, kind, amount, days, reason, date, status, source, auto_key)
         VALUES (?, 'penalty', ?, ?, ?, ?, 'pending', 'late_auto', ?)`,
        userId, p.amount, p.days, latePenaltyReason(p), p.date, key,
      );
    }
  });
}

/** The employee only sees penalties and rewards that are in force. */
export const ownAdjustments = (userId) =>
  all("SELECT id, kind, amount, hours, reason, date FROM adjustments WHERE user_id = ? AND status = 'approved' ORDER BY date DESC, id DESC", userId);
