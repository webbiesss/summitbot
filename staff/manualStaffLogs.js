'use strict';

// Manual entries are real ledger records, not separate quota adjustments.
// The report's saved roster and period are authoritative.
const { SCHEDULE, isWithin, localClock, eventClock } = require('./weeklySchedule');

const isId = value => /^\d{17,20}$/.test(String(value));
const clean = value => String(value ?? '').trim();
const kinds = ['heal', 'guide', 'supply'];

function rosterMember(raw, roster, label) {
  const value = clean(raw);
  const idMatch = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/.exec(value);
  const candidates = (roster || []).filter(person => isId(person.id) &&
    (idMatch ? person.id === (idMatch[1] || idMatch[2])
      : String(person.name || '').toLowerCase() === value.toLowerCase()));
  if (candidates.length !== 1) {
    throw Error(label + ' must uniquely identify a member of this report’s saved department roster. Use a Discord user ID.');
  }
  return candidates[0].id;
}

function count(raw, label) {
  const value = clean(raw);
  if (!/^(?:0|[1-9]\d{0,3})$/.test(value) || Number(value) > 1000) {
    throw Error(label + ' must be a whole number from 0 to 1000.');
  }
  return Number(value);
}

function buildManualEntry({ department, fields, week, actorId, operationId, config, sarRates, now = new Date() }) {
  if (!['guide', 'sar'].includes(department)) throw Error('Invalid department.');
  if (!isId(actorId) || !/^[a-f0-9]{18,40}$/.test(String(operationId))) throw Error('Invalid editor or operation ID.');
  if (!week?.period || !Array.isArray(week.roster?.[department])) throw Error('Report period or department roster is missing.');
  const period = week.period;
  const timezone = period.timezone || SCHEDULE.timezone;
  const roster = week.roster[department];
  const dateTime = clean(fields.dateTime);
  const m = /^(\d{4}-\d{2}-\d{2})[ T]([01]\d|2[0-3]):([0-5]\d)$/.exec(dateTime);
  if (!m) throw Error('Use YYYY-MM-DD HH:MM, in ' + timezone + ' time.');
  const date = m[1], time = m[2] + ':' + m[3];
  const day = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) throw Error('Invalid calendar date.');
  if (!isWithin({ date, time }, period)) throw Error('Activity must fall inside the selected reporting period.');
  if (date + 'T' + time > localClock(now, timezone).stamp) throw Error('Activity cannot be dated in the future.');
  const reason = clean(fields.reason);
  if (!reason || reason.length > 300) throw Error('Provide a reason/evidence note of 1–300 characters.');
  const memberId = rosterMember(fields.member, roster, department === 'guide' ? 'Guide' : 'S&R member');
  const timestamp = now.toISOString();
  const messageId = 'manual:' + operationId;
  const common = {
    messageId, guildId: null, channelId: null, messageUrl: null,
    postedBy: actorId, postedAt: timestamp, contentHash: null,
    status: 'approved', date, time, dateTimeRaw: date + ' ' + time,
    parseIssues: [], approvedBy: actorId, approvedAt: timestamp,
    verificationSource: 'manual_entry', manual: true, manualReason: reason,
    manualWeekKey: period.start, editedAfterApproval: false, deletedAfterApproval: false,
  };
  if (department === 'guide') {
    const coRaw = clean(fields.cohosts);
    const coHostIds = !coRaw || /^(?:n\/?a|none|-|no)$/i.test(coRaw) ? []
      : coRaw.split(/[,;\n]+/).map(value => rosterMember(value, roster, 'Co-host'));
    if (coHostIds.length > 10) throw Error('At most ten co-hosts per expedition.');
    if (coHostIds.includes(memberId) || new Set(coHostIds).size !== coHostIds.length) {
      throw Error('Guide and co-hosts must be distinct members.');
    }
    const total = count(fields.climbers, 'Total climbers');
    const eligible = total - 1 - coHostIds.length;
    if (eligible < 0) throw Error('Total climbers must include the Guide and every co-host.');
    return {
      ...common, guideRaw: clean(fields.member), coHostsRaw: coRaw,
      guideId: memberId, coHostIds, mountain: 'Manual expedition', result: null,
      verifiedClimbersRaw: null, verifiedClimberCount: total,
      eligibleAttendeeCount: eligible, eligibleAttendees: [],
      attendeeCountStatus: 'manual_verified_count', attendeeCountNotes: 'Senior-entered total includes host and co-hosts.',
      paymentEligibility: 'live', historicalImport: false,
      guideHostPoints: config.guideHostPoints, guideCoHostPoints: config.guideCoHostPoints,
      baseHostRobux: config.guideHostBaseRobux, baseCoHostRobux: config.guideCoHostBaseRobux,
      attendeeBonusStatus: 'not_calculated',
      basePayments: [
        { userId: memberId, role: 'host', robux: config.guideHostBaseRobux, status: 'unpaid' },
        ...coHostIds.map(id => ({ userId: id, role: 'cohost', robux: config.guideCoHostBaseRobux, status: 'unpaid' })),
      ],
    };
  }

  // The counts must already be deduplicated: one person is assigned only
  // their highest-paying rescue category (Lost > Heal > Supply).
  const rawCounts = clean(fields.counts).split(/\s*[,;/]\s*|\s+/);
  if (rawCounts.length !== 3) throw Error('Enter three counts in order: Heal, Lost/Guide, Supply (e.g. 2, 1, 0).');
  const counts = Object.fromEntries(kinds.map((kind, i) => [kind, count(rawCounts[i], kind)]));
  const total = kinds.reduce((n, kind) => n + counts[kind], 0);
  if (!total || total > 1000) throw Error('Total unique rescued attendees must be between 1 and 1000.');
  const place = clean(fields.place) || 'Manual operation';
  if (place.length > 100) throw Error('Place of operation must be 100 characters or fewer.');
  const byType = { heal: [], guide: [], supply: [] }, recipients = [];
  for (const kind of kinds) {
    for (let i = 0; i < counts[kind]; i++) {
      // Anonymous count slots, not fabricated player identities.
      const name = 'Manual ' + kind + ' #' + (i + 1);
      byType[kind].push(name);
      recipients.push({ key: messageId + ':' + kind + ':' + i, name,
        types: [kind], highestType: kind, robux: sarRates[kind], anonymous: true });
    }
  }
  return {
    ...common, onDutyRaw: clean(fields.member), onDutyId: memberId,
    coSarRaw: '', coSarIds: [], activeGuideRaw: '', place,
    attendeeRaw: String(total), attendeeCount: total, byType, recipients,
    totalRobux: recipients.reduce((n, r) => n + r.robux, 0),
    deathCountRaw: '', deathCount: null, deathsRaw: '', otherCasualtiesRaw: '',
    notes: reason, paymentStatus: 'unpaid',
  };
}

// Detect an already credited event with the same primary staff member and
// local event minute. This cannot prove two different timestamped logs are
// duplicates; review the report before adding a manual correction.
function findMatchingEvent(entries, candidate, department, { manualOnly = false, timezone = SCHEDULE.timezone } = {}) {
  const who = department === 'guide' ? 'guideId' : 'onDutyId';
  const clock = eventClock(candidate, timezone);
  if (!clock || !candidate.time || !candidate[who]) return null;
  return Object.values(entries || {}).find(entry => {
    if (!entry || entry.status !== 'approved' || entry.messageId === candidate.messageId ||
        (manualOnly && !entry.manual) || !entry.time || entry[who] !== candidate[who]) return false;
    const other = eventClock(entry, timezone);
    return other && other.stamp === clock.stamp;
  }) || null;
}

module.exports = { buildManualEntry, findMatchingEvent };
