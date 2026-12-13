'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'summitbot-manual-logs-'));
process.env.SUMMITBOT_STAFF_DATA_DIR = dir;
const { buildManualEntry } = require('../staff/manualStaffLogs');
const { currentPeriod, reportingPeriod, addDays, scheduleKey } = require('../staff/weeklySchedule');
const { startStaffLogListener } = require('../staff/staffLogListener');
const { startWeeklyStaffReports, buildWeek, render } = require('../staff/weeklyStaffReports');
const warningStore = require('../staff/warningStore');

const id = n => String(800000000000000000n + BigInt(n));
const host = id(1), co = id(2), actor = id(3), outsider = id(4), bot = id(5);
const people = [{ id: host, name: 'Guide One' }, { id: co, name: 'Guide Two' }];
const current = currentPeriod(new Date());
const period = reportingPeriod(addDays(current.publishDate, -7));
const date = period.start + ' 12:00';
const week = { period, roster: { guide: people, sar: people }, posts: {
  guide: { channelId: '1564900722930221157', messageId: id(10), page: 0 },
  sar: { channelId: '1564902081071153302', messageId: id(11), page: 0 },
  payments: { channelId: '1562504428026732554', messageId: id(12), page: 0 },
}, warningApplied: { guide: {}, sar: {} } };
const cfg = { guideHostPoints: 1, guideCoHostPoints: 0.5, guideHostBaseRobux: 5, guideCoHostBaseRobux: 3 };
const rates = { heal: 3, guide: 10, supply: 1 };
const guideFields = { member: host, cohosts: co, dateTime: date, climbers: '8', reason: 'Missing expedition; summit evidence checked.' };
const sarFields = { member: host, dateTime: date, counts: '2, 1, 3', place: 'Everest', reason: 'Missing rescue report; evidence checked.' };
const read = name => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
const make = (department, fields) => buildManualEntry({
  department, fields, week, actorId: actor, operationId: 'a'.repeat(18), config: cfg, sarRates: rates,
});

test('manual Guide records validate roster, attendance and reporting cutoff', () => {
  const entry = make('guide', { ...guideFields, member: 'Guide One', cohosts: '<@' + co + '>' });
  assert.equal(entry.guideId, host);
  assert.deepEqual(entry.coHostIds, [co]);
  assert.equal(entry.verifiedClimberCount, 8);
  assert.equal(entry.eligibleAttendeeCount, 6);
  assert.equal(entry.basePayments.reduce((n, p) => n + p.robux, 0), 8);
  assert.equal(entry.attendeeBonusStatus, 'not_calculated');
  assert.equal(entry.approvedBy, actor);
  assert.throws(() => make('guide', { ...guideFields, climbers: '1' }), /include/);
  assert.throws(() => make('guide', { ...guideFields, cohosts: host }), /distinct/);
  assert.throws(() => make('guide', { ...guideFields, member: outsider }), /roster/);
  assert.throws(() => make('guide', { ...guideFields, dateTime: period.publishDate + ' 23:00' }), /period/);
  assert.throws(() => make('guide', { ...guideFields, reason: '' }), /reason/);
});

test('manual S&R counts use one highest-value category per unique player', () => {
  const entry = make('sar', sarFields);
  assert.equal(entry.recipients.length, 6);
  assert.equal(entry.totalRobux, 19);
  assert.equal(entry.byType.heal.length, 2);
  assert.equal(entry.byType.guide.length, 1);
  assert.equal(entry.byType.supply.length, 3);
  assert.ok(entry.recipients.every(r => r.anonymous));
  assert.throws(() => make('sar', { ...sarFields, counts: '2, -1, 3' }), /whole number/);
  assert.throws(() => make('sar', { ...sarFields, counts: '0, 0, 0' }), /between/);
  assert.throws(() => make('sar', { ...sarFields, counts: '2, 3' }), /three counts/);
});

test('Manage log workflow saves confirmed additions, reverses strikes and supports removal', async (t) => {
  write('weeklyStaffReports.json', { schemaVersion: 1, scheduleKey: scheduleKey(),
    nextPublishDate: current.publishDate, weeks: { [period.start]: week } });
  const client = new EventEmitter();
  client.user = { id: bot };
  const required = { id: '1528783820097196083', position: 10 };
  const guild = { id: id(20), roles: { cache: new Map([[required.id, required]]), fetch: async () => required } };
  guild.members = { cache: new Map(), fetch: async key => {
    const uid = typeof key === 'object' ? key.user : key;
    const member = { id: uid, guild, user: { id: uid, username: uid, bot: false },
      roles: { cache: new Map(uid === actor ? [[required.id, required]] : []), highest: { position: uid === actor ? 10 : 1 } } };
    return member;
  } };
  const edits = [];
  const channels = new Map(Object.entries(week.posts).map(([dept, post]) => [post.channelId, {
    id: post.channelId, guild, messages: { fetch: async () => ({ edit: async payload => edits.push({ dept, payload }) }) },
    send: async () => { throw Error('Expected existing report to be edited, not reposted.'); },
  }]));
  client.channels = { fetch: async cid => channels.get(cid) };
  const listener = startStaffLogListener(client, { dataDir: dir, approvalEmojis: ['✅'] });
  const reports = startWeeklyStaffReports(client, { listener, pollMs: 60_000 });
  t.after(() => reports.stop());
  await reports.check();
  await reports.publishForDate(period.publishDate);
  assert.equal(warningStore.getWarnings(host).guide, 1);
  assert.equal(warningStore.getWarnings(host).sar, 1);

  const handler = client.listeners('interactionCreate')[0];
  async function click(customId, { dept = 'guide', user = actor, fields = null } = {}) {
    let output;
    const interaction = {
      customId, guild, guildId: guild.id, user: { id: user },
      message: { id: week.posts[dept].messageId }, inGuild: () => true,
      isButton: () => !fields, isModalSubmit: () => Boolean(fields),
      fields: { getTextInputValue: key => fields?.[key] ?? '' },
      reply: async p => { interaction.replied = true; output = p; },
      editReply: async p => { output = p; },
      update: async p => { output = p; },
      showModal: async modal => { output = modal.toJSON(); },
      deferReply: async () => { interaction.deferred = true; },
      deferUpdate: async () => { interaction.deferred = true; },
      followUp: async p => { output = p; },
    };
    await handler(interaction);
    return output;
  }
  const button = (payload, label) => payload.components[0].toJSON().components.find(b => b.label === label).custom_id;
  const manage = dept => 'weeklyreport:manage:' + period.start + ':' + dept;
  const preview = async (dept, fields) => {
    const menu = await click(manage(dept), { dept });
    const modal = await click(button(menu, 'Add log'), { dept });
    return click(modal.custom_id, { dept, fields });
  };

  const denied = await click(manage('guide'), { user: outsider });
  assert.match(denied.content, /Only Senior/);
  const g1 = await preview('guide', guideFields);
  assert.match(g1.content, /Eligible attendees: 6/);
  assert.equal(Object.keys(read('stafflogs.json').guideExpeditions).length, 0);
  await click(button(g1, 'Confirm addition'));
  const g2 = await preview('guide', { ...guideFields, dateTime: period.start + ' 13:00' });
  await click(button(g2, 'Confirm addition'));
  assert.equal(warningStore.getWarnings(host).guide, 0);
  assert.equal(warningStore.getWarnings(co).guide, 1); // two co-hosts = 1 point, still short
  assert.equal(read('staffpayments.json').staff[host].guideListener.baseRobuxByWeek[period.start], 10);
  assert.equal(read('staffpayments.json').staff[co].guideListener.baseRobuxByWeek[period.start], 6);

  // Cancel a valid third operation; no ledger write.
  const cancel = await preview('guide', { ...guideFields, dateTime: period.start + ' 14:00' });
  await click(button(cancel, 'Cancel'));
  assert.equal(Object.keys(read('stafflogs.json').guideExpeditions).length, 2);
  const duplicate = await preview('guide', guideFields);
  assert.match(duplicate.content, /already exists/);

  const rescue = await preview('sar', sarFields);
  assert.match(rescue.content, /19 R\$/);
  const confirm = button(rescue, 'Confirm addition');
  await click(confirm, { dept: 'sar' });
  await click(confirm, { dept: 'sar' }); // repeated confirmation is harmless
  assert.equal(warningStore.getWarnings(host).sar, 0);
  const saved = read('stafflogs.json');
  assert.equal(Object.keys(saved.sarRescues).length, 1);
  assert.equal(saved.staff[host].sar.rescues.allTime, 6);
  assert.equal(read('staffpayments.json').staff[host].sarListener.baseRobuxByWeek[period.start], 19);
  const result = buildWeek(saved, week);
  // Two hosted expeditions with six eligible attendees each add 6 R$.
  assert.equal(result.payments.find(p => p.id === host).total, 35);
  assert.match(render('guide', result, week).payload.embeds[1].toJSON().description, /Manual/);

  // A real Guide log later receives a valid approval for the same event.
  const message = { id: id(30), guild, guildId: guild.id, channelId: listener.config.guideChannelId,
    author: { id: host, bot: false }, createdAt: new Date(),
    content: 'Guide: <@' + host + '>\nCo-Host: <@' + co + '>\nDate / Time: ' + date + '\nMountain / Route: Everest' };
  await listener.onMessageCreate(message);
  await listener.onReactionAdd({ message, emoji: { name: '✅' } }, { id: actor, bot: false });
  assert.equal(read('stafflogs.json').guideExpeditions[message.id].status, 'needs_review');
  assert.match(read('stafflogs.json').guideExpeditions[message.id].parseIssues.join(' '), /duplicate of manual/);
  assert.equal(read('staffpayments.json').staff[host].guideListener.baseRobuxByWeek[period.start], 10);

  // The existing removal workflow can remove an anonymous manual S&R entry.
  const menu = await click(manage('sar'), { dept: 'sar' });
  const modal = await click(button(menu, 'Remove log'), { dept: 'sar' });
  const removal = await click(modal.custom_id, { dept: 'sar', fields: { number: '1', reason: 'Incorrect entry' } });
  await click(button(removal, 'Confirm removal'), { dept: 'sar' });
  assert.equal(Object.values(read('stafflogs.json').sarRescues)[0].status, 'removed');
  assert.equal(read('stafflogs.json').staff[host].sar.rescues.allTime, 0);
  assert.equal(warningStore.getWarnings(host).sar, 1);
  assert.equal(read('staffpayments.json').staff[host].sarListener.baseRobuxByWeek[period.start], undefined);
  assert.equal(read('weeklyStaffReports.json').weeks[period.start].needsRefresh, false);
  assert.ok(edits.some(x => x.dept === 'payments'));
});
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
