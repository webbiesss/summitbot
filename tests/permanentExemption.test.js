'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'summitbot-exemption-test-'));
process.env.SUMMITBOT_STAFF_DATA_DIR = tmp;
const notices = require('../staff/inactivityStore');
const { reportingPeriod, buildWeek } = require('../staff/weeklyStaffReports');
const profile = require('../commands/staffprofile');
const cfg = require('../staff/profileconfig');
const actor = '900000000000000001';
const id = n => String(900000000000000100n + BigInt(n));
const set = (userId, enabled, revision, when) => notices.setPermanentExemption({
  userId, actorId: actor, enabled, expectedRevision: revision, now: new Date(when),
});
const prior = reportingPeriod('2026-12-12');
const active = reportingPeriod('2026-12-19');
const next = reportingPeriod('2026-12-26');
const file = name => path.join(tmp, name);
const write = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data));

test('indefinite exemptions migrate existing notices, persist actor history and reject stale clicks', () => {
  const user = id(1);
  const original = [{ id: 'old-notice', userId: user, startDate: '2027-03-01', endDate: '2027-03-08' }];
  write('staffinactivitynotices.json', { schemaVersion: 1, notices: original });
  assert.equal(notices.getPermanentExemption(user).enabled, false);
  assert.equal(notices.getPermanentExemption(user).revision, 0);
  assert.equal(set(user, true, 0, '2026-12-13T07:00:00Z').enabled, true);
  assert.equal(notices.getPermanentExemption(user).enabledBy, actor);
  assert.throws(() => set(user, true, 0, '2026-12-13T08:00:00Z'), /changed/);
  assert.deepEqual(notices.load().notices, original);
  assert.equal(notices.isPermanentExemptForPeriod(user, prior), false);
  assert.equal(notices.isPermanentExemptForPeriod(user, active), true);
  assert.equal(notices.isPermanentExemptForPeriod(user, next), true);
  assert.equal(set(user, false, 1, '2026-12-16T18:00:00Z').enabled, false);
  assert.equal(notices.getPermanentExemption(user).disabledBy, actor);
  assert.equal(notices.getPermanentExemption(user).revision, 2);
  assert.equal(notices.isPermanentExemptForPeriod(user, prior), false);
  assert.equal(notices.isPermanentExemptForPeriod(user, active), true);
  assert.equal(notices.isPermanentExemptForPeriod(user, next), false);
  set(user, true, 2, '2027-01-04T12:00:00Z');
  assert.equal(notices.isPermanentExemptForPeriod(user, next), false);
  assert.equal(notices.load().permanentExemptions.filter(x => x.userId === user).length, 2);
  assert.equal(notices.isExemptFromWeeklyWarning(user, '2027-03-01', '2027-03-07'), true);
});

test('Saturday cutoff uses the exact instant; no exemption is applied to a previously closed period', () => {
  const user = id(2);
  set(user, true, 0, '2026-12-13T06:59:59Z');
  set(user, false, 1, '2026-12-13T07:00:00Z');
  assert.equal(notices.isPermanentExemptForPeriod(user, prior), true);
  assert.equal(notices.isPermanentExemptForPeriod(user, active), false);
  const second = id(3);
  set(second, true, 0, '2026-12-13T07:00:00Z');
  set(second, false, 1, '2026-12-13T07:00:00.001Z');
  assert.equal(notices.isPermanentExemptForPeriod(second, prior), false);
  assert.equal(notices.isPermanentExemptForPeriod(second, active), true);
});

test('both departments excuse the same member without altering points, earnings or warning balances', () => {
  const user = id(4), ordinary = id(5), idle = id(8);
  const people = [{ id: user, name: 'Exempt member' }, { id: ordinary, name: 'Ordinary member' }, { id: idle, name: 'Idle exempt member' }];
  const week = { period: active, roster: { guide: people, sar: people } };
  const logs = {
    staff: { [user]: { guide: { warnings: 2 }, sar: { warnings: 3 } } },
    guideExpeditions: { [id(20)]: {
      status: 'approved', paymentEligibility: 'live', date: '2026-12-15', messageId: id(20),
      guideId: user, coHostIds: [], basePayments: [{ userId: user, robux: 5, status: 'unpaid' }],
    } },
    sarRescues: { [id(21)]: {
      status: 'approved', date: '2026-12-15', messageId: id(21), onDutyId: user,
      recipients: ['climber'], totalRobux: 3, paymentStatus: 'unpaid',
    } },
  };
  write('stafflogs.json', logs);
  write('staffpayments.json', { staff: { [user]: { currentWeekDue: 8 } } });
  const savedLogs = fs.readFileSync(file('stafflogs.json'), 'utf8');
  const savedPay = fs.readFileSync(file('staffpayments.json'), 'utf8');
  const before = buildWeek(logs, week);
  set(user, true, 0, '2026-12-16T18:00:00Z');
  set(idle, true, 0, '2026-12-16T18:00:00Z');
  const after = buildWeek(logs, week);
  for (const dept of ['guide', 'sar']) {
    const person = after.byDept[dept].people.find(p => p.id === user);
    const other = after.byDept[dept].people.find(p => p.id === ordinary);
    assert.equal(person.permanentlyExcused, true);
    assert.equal(person.needsWarning, false);
    assert.equal(person.score, before.byDept[dept].people.find(p => p.id === user).score);
    assert.equal(other.needsWarning, true);
    assert.equal(after.byDept[dept].people.find(p => p.id === idle).score, 0);
    assert.equal(after.byDept[dept].people.find(p => p.id === idle).needsWarning, false);
  }
  assert.deepEqual(before.payments, after.payments);
  assert.equal(after.payments.find(p => p.id === user).total, 8);
  assert.equal(fs.readFileSync(file('stafflogs.json'), 'utf8'), savedLogs);
  assert.equal(fs.readFileSync(file('staffpayments.json'), 'utf8'), savedPay);
  assert.equal(buildWeek(logs, { ...week, period: prior }).byDept.guide.people.find(p => p.id === user).excused, false);
});

async function openProfile(viewerId, targetId, senior) {
  const callbacks = {};
  const state = { payload: null, followUps: [], forcedRoleChecks: 0 };
  const roles = new Map([
    [cfg.staffRoleId, { id: cfg.staffRoleId, name: 'Staff', position: 5 }],
    [cfg.seniorRoleId, { id: cfg.seniorRoleId, name: 'Senior', position: 20 }],
    [cfg.guideRoleId, { id: cfg.guideRoleId, name: 'Guide', position: 2 }],
  ]);
  const guild = { id: id(99), roles: { cache: roles }, members: {
    fetch: async key => {
      const uid = typeof key === 'object' ? key.user : key;
      if (typeof key === 'object' && key.force) state.forcedRoleChecks++;
      const isSenior = uid === viewerId && senior;
      const highest = roles.get(isSenior ? cfg.seniorRoleId : cfg.staffRoleId);
      const cache = new Map([[cfg.staffRoleId, roles.get(cfg.staffRoleId)], [cfg.guideRoleId, roles.get(cfg.guideRoleId)]]);
      if (isSenior) cache.set(cfg.seniorRoleId, highest);
      return { id: uid, user: { id: uid, username: 'Staff member', displayAvatarURL: () => 'https://example.com/avatar.png' },
        guild, roles: { cache, highest } };
    },
  } };
  const interaction = {
    inGuild: () => true, guild, user: { id: viewerId },
    options: { getUser: () => ({ id: targetId }) },
    reply: async p => { state.payload = p; },
    editReply: async p => { state.payload = p; },
    fetchReply: async () => ({ createMessageComponentCollector: () => ({
      on: (name, fn) => { callbacks[name] = fn; }, stop: () => {},
    }) }),
  };
  await profile.execute(interaction);
  const buttons = () => state.payload.components.flatMap(row => row.toJSON().components);
  const click = async customId => {
    const button = {
      guild, user: { id: viewerId }, customId, replied: false, deferred: false,
      deferUpdate: async () => { button.deferred = true; },
      update: async p => { state.payload = p; },
      reply: async p => { state.followUps.push(p.content); },
      followUp: async p => { state.followUps.push(p.content); },
    };
    await callbacks.collect(button);
  };
  await click(buttons().find(b => b.label === 'Inactivity & payments →').custom_id);
  return { state, buttons, click };
}

test('staffprofile exposes exactly one senior-only toggle and updates immediately', async () => {
  const target = id(6);
  const hr = await openProfile(actor, target, true);
  let button = hr.buttons().find(b => b.label === 'Enable strike exemption');
  assert.ok(button);
  await hr.click(button.custom_id);
  assert.equal(notices.getPermanentExemption(target).enabled, true);
  assert.ok(hr.state.forcedRoleChecks > 0);
  const header = hr.state.payload.embeds[0].toJSON().description;
  assert.match(header, /Enabled/);
  assert.match(header, /Guide and S&R/);
  assert.equal(hr.buttons().filter(b => /strike exemption/.test(b.label)).length, 1);
  button = hr.buttons().find(b => b.label === 'Disable strike exemption');
  assert.ok(button);
  await hr.click(button.custom_id);
  assert.equal(notices.getPermanentExemption(target).enabled, false);

  const ordinary = id(7);
  const own = await openProfile(ordinary, ordinary, false);
  assert.equal(own.buttons().some(b => /strike exemption/.test(b.label)), false);
  const prefix = own.buttons()[0].custom_id.split(':').slice(0, 2).join(':');
  await own.click(prefix + ':exemption:0:on');
  assert.equal(notices.getPermanentExemption(ordinary).enabled, false);
  assert.match(own.state.followUps.at(-1), /Only senior staff/);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
