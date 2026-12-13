'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summitbot-attendee-bonus-'));
process.env.SUMMITBOT_STAFF_DATA_DIR = dir;
const { parseInclusiveClimbers, allocateGuideBonuses, bonusItems, bonusSignature } = require('../staff/guideAttendeeBonus');
const { parseGuideLog, parseAttendees, updateCountersAndPayments, recoverGuideAttendance } = require('../staff/staffLogListener');
const { reportingPeriod } = require('../staff/weeklySchedule');
const { buildWeek } = require('../staff/weeklyStaffReports');

const host = '100000000000000001', co = '100000000000000002', other = '100000000000000003';
const cfg = { timezone: 'America/Vancouver', dataDir: dir, guideHostPoints: 1, guideCoHostPoints: 0.5,
  guideHostBaseRobux: 5, guideCoHostBaseRobux: 3, guideAttendeeBonusRobux: 0.5,
  guideAttendeeBonusExpeditionsPerMonth: 3 };
const amount = e => bonusItems(e)[0]?.robux || 0;
const make = (id, date, count = 8, guide = host, coHosts = [co]) => ({
  messageId: id, date, time: '12:00', postedAt: date + 'T20:00:00Z',
  status: 'approved', paymentEligibility: 'live', guideId: guide, coHostIds: coHosts,
  ...parseInclusiveClimbers(count, guide, coHosts),
  basePayments: [{ userId: guide, role: 'host', robux: 5, status: 'unpaid' },
    ...coHosts.map(userId => ({ userId, role: 'cohost', robux: 3, status: 'unpaid' }))],
});
const ledger = (...entries) => Object.fromEntries(entries.map(e => [e.messageId, e]));
const read = filename => JSON.parse(fs.readFileSync(path.join(dir, filename), 'utf8'));
const write = (filename, value) => fs.writeFileSync(path.join(dir, filename), JSON.stringify(value));

test('Climbers field is inclusive, even in Markdown, and malformed counts do not earn bonuses', () => {
  const content = 'Guide: <@' + host + '>\nCo-Host: <@' + co + '>\nDate / Time: 2026-12-10 12:00\nMountain: Everest\n**Climbers:** 9';
  const parsed = parseGuideLog(content);
  assert.equal(parsed.climbersRaw, '9');
  const attendance = parseAttendees(parsed, {}, cfg, host, [co]);
  assert.equal(attendance.verifiedClimberCount, 9);
  assert.equal(attendance.eligibleAttendeeCount, 7);
  assert.equal(attendance.attendeeCountStatus, 'verified_inclusive_count');
  assert.equal(parseInclusiveClimbers('8', host, []).eligibleAttendeeCount, 7);
  assert.equal(parseInclusiveClimbers('8', host, [co, other]).eligibleAttendeeCount, 5);
  for (const invalid of ['1', '-3', '2.5', 'eight', '9999']) {
    assert.equal(parseInclusiveClimbers(invalid, host, [co]).attendeeCountStatus, 'needs_review');
  }
  const legacy = parseAttendees({ verifiedClimbersRaw: '8' }, {}, cfg, host, [co]);
  assert.equal(legacy.attendeeCountStatus, 'needs_review');
});

test('first three qualifying expeditions per host per Pacific calendar month, in chronological order', () => {
  const a = make('a', '2026-12-01'), b = make('b', '2026-12-03', 10),
    c = make('c', '2026-12-05', 5), d = make('d', '2026-12-07', 20);
  const zero = make('zero', '2026-12-02', 2);
  const unknown = make('unknown', '2026-12-02');
  unknown.attendeeCountStatus = 'parsed_unverified';
  const historical = { ...make('historical', '2026-12-01'), paymentEligibility: 'historical' };
  const pending = { ...make('pending', '2026-12-01'), status: 'pending' };
  const separate = make('other', '2026-12-07', 9, other, []);
  const next = make('next', '2027-01-01', 7);
  // UTC Jan 1 at 03:00 is still December 31 in Vancouver.
  const offset = { ...make('offset', '2027-01-01', 8), time: '03:00', dateTimeRaw: '2027-01-01 03:00 UTC' };
  const entries = ledger(d, c, offset, b, next, a, zero, unknown, historical, pending, separate);
  allocateGuideBonuses(entries, cfg);
  assert.deepEqual([a,b,c,d,zero,unknown,historical,pending,separate,offset,next].map(amount),
    [3,4,1.5,0,0,0,0,0,4,0,2.5]);
  assert.equal(d.attendeeBonusStatus, 'monthly_limit_reached');
  assert.equal(a.attendeeBonusPayment.userId, host);
  assert.equal(a.basePayments.find(p => p.userId === co).robux, 3);
  const snapshot = JSON.stringify(entries);
  allocateGuideBonuses(entries, cfg);
  assert.equal(JSON.stringify(entries), snapshot);
});

test('unpaid bonus slots can be reallocated; paid and cleared awards are never reopened', () => {
  const a = make('a', '2026-12-02'), b = make('b', '2026-12-03'),
    c = make('c', '2026-12-04'), d = make('d', '2026-12-05');
  const entries = ledger(a,b,c,d);
  allocateGuideBonuses(entries, cfg);
  a.attendeeBonusPayment.status = 'paid';
  b.attendeeBonusPayment.status = 'cleared';
  a.status = 'removed';
  c.status = 'removed';
  allocateGuideBonuses(entries, cfg);
  assert.equal(a.attendeeBonusPayment.status, 'paid');
  assert.equal(b.attendeeBonusPayment.status, 'cleared');
  assert.equal(c.attendeeBonusPayment, null);
  assert.equal(amount(d), 3);
  const late = make('late', '2026-12-01');
  entries.late = late;
  allocateGuideBonuses(entries, cfg);
  assert.equal(amount(late), 3);
  assert.equal(amount(d), 0);
  const oldPaid = make('old-paid', '2027-01-03');
  oldPaid.basePayments[0].status = 'paid';
  entries[oldPaid.messageId] = oldPaid;
  allocateGuideBonuses(entries, cfg);
  assert.equal(amount(oldPaid), 0);
  assert.equal(oldPaid.attendeeBonusStatus, 'settled_base_review');
});

test('ledger totals, current-week due, manual adjustments and report totals agree', () => {
  const a = make('a', '2026-12-14', 9);
  const b = make('b', '2026-12-15', 8);
  b.attendeeCountStatus = 'manual_verified_count';
  const logs = { staff: { [host]: { guide: { warnings: 2 } } }, guideExpeditions: ledger(a,b) };
  const payments = { staff: { [host]: { currentWeekDue: 2, robuxPaid: 50 } } };
  const now = new Date('2026-12-16T18:00:00Z');
  updateCountersAndPayments(logs, payments, cfg, now);
  const p = payments.staff[host];
  assert.equal(p.guideListener.baseRobuxAllTime, 10);
  assert.equal(p.guideListener.attendeeBonusRobuxAllTime, 6.5);
  assert.equal(p.guideListener.totalRobuxAllTime, 16.5);
  assert.equal(p.currentWeekDue, 18.5);
  assert.equal(payments.staff[co].currentWeekDue, 6);
  assert.equal(logs.staff[host].guide.warnings, 2);
  assert.equal(logs.staff[host].guide.weeklyPoints, 2);
  assert.equal(p.robuxPaid, 50);
  updateCountersAndPayments(logs, payments, cfg, now);
  assert.equal(p.currentWeekDue, 18.5);
  const week = { period: reportingPeriod('2026-12-19'), roster: { guide: [{id:host,name:'Host'},{id:co,name:'Co-host'}], sar: [] } };
  const first = bonusSignature(logs.guideExpeditions, week.period);
  a.attendeeBonusPayment.status = 'paid';
  updateCountersAndPayments(logs, payments, cfg, now);
  assert.equal(p.currentWeekDue, 15);
  const result = buildWeek(logs, week);
  assert.equal(result.payments.find(x => x.id === host).total, 16.5);
  assert.equal(result.payments.find(x => x.id === host).unpaid, 13);
  assert.ok(first !== bonusSignature(logs.guideExpeditions, week.period));
});

test('recovery checks original message hash and never writes on dry-run', async () => {
  const channelId = '795373221322686466', guildId = '100000000000000005';
  const content = 'Guide: <@' + host + '>\nCo-Host: <@' + co + '>\nDate / Time: 2026-12-14 12:00\nMountain: Everest\nClimbers: 8';
  const makeOld = (id, hash) => ({
    ...make(id, '2026-12-14'), guildId, channelId, contentHash: hash,
    verifiedClimberCount: null, eligibleAttendeeCount: null, attendeeCountStatus: 'missing',
  });
  const correctHash = crypto.createHash('sha256').update(content).digest('hex');
  const a = makeOld('100000000000000010', correctHash);
  const b = makeOld('100000000000000011', 'changed hash');
  const c = makeOld('100000000000000012', correctHash);
  c.basePayments[0].status = 'paid';
  write('stafflogs.json', { staff: {}, guideExpeditions: ledger(a,b,c) });
  const client = { channels: { fetch: async () => ({
    messages: { fetch: async ({ message }) => ({ id: message, guildId, channelId, content }) },
  }) } };
  const before = fs.readFileSync(path.join(dir, 'stafflogs.json'), 'utf8');
  const preview = await recoverGuideAttendance(client, { dataDir: dir });
  assert.equal(preview.recovered, 1);
  assert.equal(preview.changed, 1);
  assert.equal(preview.settled, 1);
  assert.equal(preview.bonusChanges[0].next, 3);
  assert.equal(fs.readFileSync(path.join(dir, 'stafflogs.json'), 'utf8'), before);
  await recoverGuideAttendance(client, { dataDir: dir, dryRun: false });
  assert.equal(read('stafflogs.json').guideExpeditions[a.messageId].attendeeBonusPayment.robux, 3);
  assert.equal((await recoverGuideAttendance(client, { dataDir: dir, dryRun: false })).recovered, 0);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
