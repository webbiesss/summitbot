'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { render, reportPayload, reportingPeriod } = require('../staff/weeklyStaffReports');

const id = n => String(100000000000000000n + BigInt(n));
function fixture(size = 0, logCount = 0) {
  const period = reportingPeriod('2026-12-19');
  const people = Array.from({ length: size }, (_, i) => ({
    id: id(i + 1), score: 0, award: '❌', needsWarning: true, excused: false,
  }));
  const entries = Array.from({ length: logCount }, (_, i) => ({
    messageId: id(1000 + i), guildId: id(500), channelId: id(501),
    date: period.start, status: 'approved', guideId: id(1),
    coHostIds: Array.from({ length: 5 }, (_, j) => id(j + 2)),
    mountain: 'A'.repeat(120), onDutyId: id(1), place: 'Test location',
    byType: { heal: ['x'] }, totalRobux: 3,
  }));
  const department = { people, entries, topIds: [], secondIds: [], target: 1.5,
    totalOperations: entries.length, totalUnits: entries.length };
  return {
    period,
    byDept: { guide: department, sar: { ...department, target: 1 } },
    payments: [{ id: id(1), total: 3, guide: 0, sar: 3, unpaid: 3 }],
  };
}
test('Guide and S&R quota posts omit files and edits clear existing attachments', () => {
  const result = fixture(2, 1);
  for (const dept of ['guide', 'sar']) {
    const rendered = render(dept, result, { period: result.period });
    assert.equal(rendered.attachment, null);
    assert.equal(reportPayload(dept, rendered, result.period).files, undefined);
    const edited = reportPayload(dept, rendered, result.period, true);
    assert.deepEqual(edited.attachments, []);
    assert.equal(edited.files, undefined);
    assert.equal(edited.embeds.length, 2);
    assert.match(edited.embeds[0].toJSON().description, /23:00/);
    assert.doesNotMatch(edited.embeds[0].toJSON().description, /attached roster export|see export/);
    assert.equal(edited.components[0].toJSON().components[2].label, 'Manage log');
  }
});
test('Staff payment posts omit files and edits clear previous text exports', () => {
  const result = fixture();
  const rendered = render('payments', result, { period: result.period });
  const sent = reportPayload('payments', rendered, result.period);
  assert.equal(rendered.attachment, null);
  assert.equal(sent.files, undefined);
  assert.equal(sent.attachments, undefined);
  const edited = reportPayload('payments', rendered, result.period, true);
  assert.deepEqual(edited.attachments, []);
  assert.equal(edited.files, undefined);
  assert.deepEqual(edited.embeds, sent.embeds);
  assert.deepEqual(edited.components, sent.components);
  assert.equal(edited.embeds.length, 2);
});
test('Large rosters and logs remain reachable without exceeding embed limits', () => {
  const result = fixture(160, 95);
  for (const dept of ['guide', 'sar']) {
    const staffSeen = new Set(), logsSeen = new Set();
    let last = false;
    for (let p = 0; p < 100; p++) {
      const rendered = render(dept, result, { period: result.period }, p);
      const [summary, logs] = rendered.payload.embeds.map(e => e.toJSON());
      const next = rendered.payload.components[0].toJSON().components[1];
      for (const match of summary.description.matchAll(/<@(\d+)> — \*\*/g)) staffSeen.add(match[1]);
      for (const match of logs.description.matchAll(/\*\*#(\d+)\*\*/g)) logsSeen.add(Number(match[1]));
      assert.ok(summary.description.length <= 2650);
      assert.ok(logs.description.length <= 2900);
      const total = [summary, logs].reduce((n, e) =>
        n + e.title.length + e.description.length + (e.footer?.text?.length || 0), 0);
      assert.ok(total <= 6000);
      if (next.disabled) { last = true; break; }
    }
    assert.ok(last);
    assert.equal(staffSeen.size, 160);
    assert.equal(logsSeen.size, 95);
  }
});
test('Empty quota reports still show both embeds and disabled navigation', () => {
  const result = fixture();
  const rendered = render('guide', result, { period: result.period });
  assert.match(rendered.payload.embeds[0].toJSON().description, /No active department staff/);
  assert.match(rendered.payload.embeds[1].toJSON().description, /No approved logs/);
  const buttons = rendered.payload.components[0].toJSON().components;
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].disabled, true);
});


test('Payment rows display only the staff mention and combined earned Robux', () => {
  const result = fixture();
  result.payments = [
    { id: id(1), total: 15, guide: 15, sar: 0, unpaid: 15 },
    { id: id(2), total: 12.5, guide: 9.5, sar: 3, unpaid: 3 },
    { id: id(3), total: 0, guide: 0, sar: 0, unpaid: 0 },
  ];
  const before = JSON.stringify(result);
  const rendered = render('payments', result, { period: result.period });
  const [summary, staff] = rendered.payload.embeds.map(e => e.toJSON());
  assert.equal(staff.description, [
    '<@' + id(1) + '> — **15 R$**',
    '<@' + id(2) + '> — **12.5 R$**',
    '<@' + id(3) + '> — **0 R$**',
  ].join('\n'));
  assert.match(summary.description, /Earned from approved logs:\*\* 27\.5 R\$/);
  assert.match(summary.description, /Still unpaid from these logs:\*\* 18 R\$/);
  assert.equal(rendered.attachment, null);
  assert.equal(JSON.stringify(result), before);
});
test('Simplified payment rows preserve pagination and include every staff member', () => {
  const result = fixture();
  result.payments = Array.from({ length: 23 }, (_, i) => ({
    id: id(i + 1), total: 23 - i + 0.5, guide: 23 - i + 0.5, sar: 0, unpaid: 0,
  }));
  const seen = [];
  for (let page = 0; page < 3; page++) {
    const rendered = render('payments', result, { period: result.period }, page);
    const edited = reportPayload('payments', rendered, result.period, true);
    assert.deepEqual(edited.attachments, []);
    assert.equal(edited.files, undefined);
    const staff = edited.embeds[1].toJSON();
    assert.equal(staff.title, 'Staff payments · Page ' + (page + 1) + '/3');
    for (const line of staff.description.split('\n')) {
      assert.match(line, /^<@\d+> — \*\*\d+(?:\.\d+)? R\$\*\*$/);
      seen.push(line.match(/<@(\d+)>/)[1]);
    }
    const buttons = rendered.payload.components[0].toJSON().components;
    assert.equal(buttons[0].disabled, page === 0);
    assert.equal(buttons[1].disabled, page === 2);
  }
  assert.deepEqual(seen, result.payments.map(p => p.id));
});

test('Empty staff payment reports also omit attachments and retain totals', () => {
  const result = fixture();
  result.payments = [];
  const rendered = render('payments', result, { period: result.period });
  const sent = reportPayload('payments', rendered, result.period);
  assert.equal(sent.files, undefined);
  assert.equal(rendered.attachment, null);
  const [summary, staff] = sent.embeds.map(e => e.toJSON());
  assert.match(summary.description, /Earned from approved logs:\*\* 0 R\$/);
  assert.match(summary.description, /Still unpaid from these logs:\*\* 0 R\$/);
  assert.equal(staff.description, 'No staff to display.');
  const buttons = sent.components[0].toJSON().components;
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].disabled, true);
});
