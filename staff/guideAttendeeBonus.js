'use strict';

const { SCHEDULE, eventClock, isWithin } = require('./weeklySchedule');

const DEFAULT_RATE = 0.5;
const DEFAULT_LIMIT = 3;
const isId = value => /^\d{17,20}$/.test(String(value));
const round = value => Number(value.toFixed(2));

// Only a count explicitly defined as inclusive of the host and all co-hosts
// is safe to use. Legacy numeric/roster fields are not assumed inclusive.
function parseInclusiveClimbers(raw, hostId, coHostIds = []) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const match = /^#?\s*(\d{1,4})$/.exec(value);
  const total = match ? Number(match[1]) : null;
  const staff = new Set([hostId, ...coHostIds].filter(isId)).size;
  const valid = Number.isSafeInteger(total) && total <= 1000 && staff >= 1 && total >= staff;
  return {
    verifiedClimberCount: total,
    eligibleAttendeeCount: valid ? total - staff : null,
    eligibleAttendees: [],
    attendeeCountStatus: valid ? 'verified_inclusive_count' : 'needs_review',
    attendeeCountNotes: valid ? 'Inclusive climber total minus host and co-hosts.'
      : 'Climbers must be a whole number from the number of staff present up to 1000.',
  };
}

function trustedAttendance(entry) {
  if (!['verified_inclusive_count', 'manual_verified_count'].includes(entry.attendeeCountStatus)) return null;
  const parsed = parseInclusiveClimbers(entry.verifiedClimberCount, entry.guideId, entry.coHostIds || []);
  return parsed?.attendeeCountStatus === 'verified_inclusive_count' &&
    parsed.eligibleAttendeeCount === entry.eligibleAttendeeCount
    ? parsed.eligibleAttendeeCount : null;
}

function hostBaseSettled(entry) {
  const host = (entry.basePayments || []).find(p => p.role === 'host' && p.userId === entry.guideId);
  return Boolean(host && host.status !== 'unpaid');
}

function settledBonus(entry) {
  const p = entry.attendeeBonusPayment;
  return p && Number.isFinite(p.robux) && p.robux > 0 && p.status !== 'unpaid';
}

function live(entry) {
  return entry && entry.paymentEligibility === 'live' && entry.historicalImport !== true;
}

// Rebuild only unpaid bonus allocations from the approved ledger. Existing
// paid/cleared bonus allocations reserve slots even after log removal; they
// must never be reopened or silently reclaimed. A paid base does not imply
// a bonus was paid: preserve a previously allocated separate bonus, but do
// not introduce a new bonus to a previously settled base without review.
function allocateGuideBonuses(entries, config = {}) {
  const rate = config.guideAttendeeBonusRobux ?? DEFAULT_RATE;
  const limit = config.guideAttendeeBonusExpeditionsPerMonth ?? DEFAULT_LIMIT;
  if (!Number.isFinite(rate) || rate < 0 || rate > 1000 || round(rate) !== rate ||
      !Number.isSafeInteger(limit) || limit < 0 || limit > 1000) throw Error('Invalid Guide attendee bonus configuration.');
  const timezone = config.timezone || SCHEDULE.timezone;
  const groups = new Map();
  for (const entry of Object.values(entries || {})) {
    if (!entry) continue;
    const existing = entry.attendeeBonusPayment;
    const locked = settledBonus(entry) ||
      (entry.status === 'approved' && hostBaseSettled(entry) && existing?.robux > 0);
    if (!live(entry) || !isId(entry.guideId)) continue;
    const clock = eventClock(entry, timezone);
    if (!clock) continue;
    const month = clock.day.slice(0, 7);
    if (entry.status !== 'approved' && !(entry.status === 'removed' && settledBonus(entry))) {
      if (entry.status === 'removed' && existing?.status === 'unpaid') {
        entry.attendeeBonusPayment = null;
        entry.attendeeBonusStatus = 'removed';
      }
      continue;
    }
    const key = entry.guideId + ':' + month;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ entry, clock, month, locked });
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.clock.stamp.localeCompare(b.clock.stamp) ||
      String(a.entry.postedAt || '').localeCompare(String(b.entry.postedAt || '')) ||
      String(a.entry.messageId).localeCompare(String(b.entry.messageId)));
    let slots = group.filter(row => row.locked).length;
    for (const { entry, month, locked } of group) {
      if (locked) {
        // Preserve settlement status, amount, and original payout evidence.
        entry.attendeeBonusStatus = entry.status === 'removed' ? 'settled_removed' : 'awarded';
        continue;
      }
      const attendance = trustedAttendance(entry);
      if (hostBaseSettled(entry)) {
        entry.attendeeBonusPayment = null;
        entry.attendeeBonusStatus = 'settled_base_review';
      } else if (attendance === null) {
        entry.attendeeBonusPayment = null;
        // Keep the legacy parsing status intact for backwards compatibility.
        entry.attendeeBonusStatus = 'not_calculated';
      } else if (!attendance || !rate) {
        entry.attendeeBonusPayment = null;
        entry.attendeeBonusStatus = 'no_eligible_attendees';
      } else if (slots >= limit) {
        entry.attendeeBonusPayment = null;
        entry.attendeeBonusStatus = 'monthly_limit_reached';
      } else {
        slots++;
        entry.attendeeBonusPayment = {
          userId: entry.guideId, role: 'attendee_bonus', robux: round(attendance * rate),
          status: 'unpaid', month, attendeeCount: attendance, rate,
        };
        entry.attendeeBonusStatus = 'awarded';
      }
    }
  }
}

function bonusItems(entry) {
  const p = entry?.attendeeBonusPayment;
  return entry?.status === 'approved' && live(entry) && p && isId(p.userId) &&
    Number.isFinite(p.robux) && p.robux > 0 ? [p] : [];
}

// Detect changes across previously published weeks, including reallocation
// when an earlier expedition is corrected. No report-state write here.
function bonusSignature(entries, period) {
  return JSON.stringify(Object.values(entries || {})
    .filter(e => e && isWithin(e, period))
    .flatMap(e => bonusItems(e).map(p => [e.messageId, p.userId, p.robux, p.status]))
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

module.exports = { DEFAULT_RATE, DEFAULT_LIMIT, parseInclusiveClimbers, allocateGuideBonuses, bonusItems, bonusSignature };
