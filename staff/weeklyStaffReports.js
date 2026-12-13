'use strict';

/**
 * Weekly verified-log reports for World Expeditions Manager (discord.js v14).
 * Install as staff/weeklyStaffReports.js.
 * Weekly cutoff and timezone are shared with the verified-log counters.
 * Default: Saturday 23:00 Pacific, for the Sunday–Saturday reporting week.
 * No historical S&R scrape. Historical Guide imports have no quota/payment effect.
 * Requires startStaffLogListener(client) and its revokeLog method.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
  AttachmentBuilder,
} = require('discord.js');
const inactivityStore = require('./inactivityStore');
const warningStore = require('./warningStore');
const { bonusItems, bonusSignature } = require('./guideAttendeeBonus');
const {
  scheduleKey, localClock, nextCutoffDate, nextDateAfterReport,
  reportingPeriod, currentPeriod, dueFor, isWithin, savedPeriods, cutoffTime, SCHEDULE,
} = require('./weeklySchedule');

const SETTINGS = Object.freeze({
  guideChannelId: '1564900722930221157',
  sarChannelId: '1564902081071153302',
  paymentChannelId: '1562504428026732554',
  seniorRoleId: '1528783820097196083',
  guideRoleId: '1539257790445395988',
  sarRoleId: '1539258148026851419',
  guideQuota: 1.5,
  sarQuota: 1,
  pageSize: 10,
  pollMs: 60_000,
  // If a staff member appears in both rosters, check both quotas separately.
  // Only the On-Duty S&R member receives S&R payouts.
  dataDir: process.env.SUMMITBOT_STAFF_DATA_DIR || path.join(__dirname, '..', 'data'),
});
const PREFIX = 'weeklyreport';
const escapeText = s => String(s ?? '').replace(/[`*_~|>]/g, '\\$&');
const money = n => `${Number(n || 0).toLocaleString('en-CA', { maximumFractionDigits: 2 })} R$`;
const points = n => Number(n || 0).toLocaleString('en-CA', { maximumFractionDigits: 2 });
const isId = s => /^\d{17,20}$/.test(String(s));

function readObject(name, fallback) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(SETTINGS.dataDir, name), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected a JSON object');
    return data;
  } catch (e) {
    if (e.code === 'ENOENT') return fallback();
    throw new Error(`Cannot read ${name}: ${e.message}`);
  }
}
function saveObject(name, data) {
  fs.mkdirSync(SETTINGS.dataDir, { recursive: true });
  const dest = path.join(SETTINGS.dataDir, name);
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, dest);
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
function readState() {
  return readObject('weeklyStaffReports.json', () => ({ schemaVersion: 1, nextPublishDate: null, weeks: {} }));
}
function saveState(s) { saveObject('weeklyStaffReports.json', s); }
// Retain the old export name for callers, but use the configured cutoff day.
function nextSaturday(date) { return nextCutoffDate(date); }
function isLiveGuide(entry) {
  return entry.paymentEligibility === 'live' && entry.historicalImport !== true;
}
function weeklyLogs(logs, department, period) {
  const entries = department === 'guide' ? logs.guideExpeditions : logs.sarRescues;
  return Object.values(entries || {}).filter(e => e && isWithin(e, period) &&
    ['approved', 'removed'].includes(e.status) &&
    (department !== 'guide' || isLiveGuide(e)))
    .sort((a, b) => Number(Boolean(a.manual)) - Number(Boolean(b.manual)) ||
      (a.manual && b.manual ? (a.postedAt || '').localeCompare(b.postedAt || '') : (a.date || '').localeCompare(b.date || '')) ||
      (a.postedAt || '').localeCompare(b.postedAt || '') ||
      String(a.messageId).localeCompare(String(b.messageId)));
}
function paymentItems(entry, department) {
  if (department === 'sar') {
    return isId(entry.onDutyId) ? [{ id: entry.onDutyId, amount: Number(entry.totalRobux || 0),
      unpaid: entry.paymentStatus === 'unpaid' ? Number(entry.totalRobux || 0) : 0 }] : [];
  }
  return [...(entry.basePayments || []), ...bonusItems(entry)].filter(p => isId(p.userId)).map(p => ({
    id: p.userId, amount: Number(p.robux || 0),
    unpaid: p.status === 'unpaid' ? Number(p.robux || 0) : 0,
  }));
}
function buildWeek(logs, week) {
  const period = week.period;
  const inactivity = inactivityStore.load();
  const notices = inactivity.notices;
  const byDept = {};
  const earned = new Map();
  for (const dept of ['guide', 'sar']) {
    const entries = weeklyLogs(logs, dept, period);
    const scores = new Map();
    const activity = new Map();
    for (const entry of entries) {
      if (entry.status !== 'approved') continue;
      if (dept === 'guide') {
        if (isId(entry.guideId)) {
          scores.set(entry.guideId, (scores.get(entry.guideId) || 0) + 1);
          activity.set(entry.guideId, (activity.get(entry.guideId) || 0) + 1);
        }
        for (const id of entry.coHostIds || []) {
          if (!isId(id)) continue;
          scores.set(id, (scores.get(id) || 0) + 0.5);
        }
      } else if (isId(entry.onDutyId)) {
        const rescued = Array.isArray(entry.recipients) ? entry.recipients.length : 0;
        scores.set(entry.onDutyId, (scores.get(entry.onDutyId) || 0) + rescued);
        activity.set(entry.onDutyId, (activity.get(entry.onDutyId) || 0) + rescued);
      }
      for (const item of paymentItems(entry, dept)) {
        if (!earned.has(item.id)) earned.set(item.id, { guide: 0, sar: 0, guideUnpaid: 0, sarUnpaid: 0 });
        const row = earned.get(item.id);
        row[dept] += item.amount;
        row[`${dept}Unpaid`] += item.unpaid;
      }
    }
    const target = dept === 'guide' ? SETTINGS.guideQuota : SETTINGS.sarQuota;
    const roster = week.roster?.[dept] || [];
    const people = roster.map(u => {
      const score = scores.get(u.id) || 0;
      const permanentlyExcused = inactivityStore.isPermanentExemptForPeriod(u.id, period, inactivity);
      const excused = permanentlyExcused || notices.some(n => n.userId === u.id && !n.removedAt &&
        n.startDate <= period.end && n.endDate >= period.start);
      return { ...u, score, quota: target, excused, permanentlyExcused, needsWarning: score < target && !excused,
        hostedOrRescued: activity.get(u.id) || 0 };
    }).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const uniqueScores = [...new Set(people.map(x => x.score).filter(n => n > 0))].sort((a, b) => b - a);
    const best = uniqueScores[0] ?? null;
    const second = uniqueScores[1] ?? null;
    for (const person of people) {
      person.award = best !== null && person.score === best ? '🏅' :
        second !== null && person.score === second ? '🎗️' :
          person.excused ? '🛡️' : person.score >= target ? '🪙' : '❌';
    }
    byDept[dept] = { entries, people, target,
      topIds: people.filter(p => best !== null && p.score === best).map(p => p.id),
      secondIds: people.filter(p => second !== null && p.score === second).map(p => p.id),
      totalOperations: entries.filter(e => e.status === 'approved').length,
      totalUnits: [...activity.values()].reduce((s, n) => s + n, 0) };
  }
  const allIds = new Set([...(week.roster?.guide || []).map(u => u.id),
    ...(week.roster?.sar || []).map(u => u.id), ...earned.keys()]);
  const payments = [...allIds].filter(isId).map(id => {
    const amounts = earned.get(id) || { guide: 0, sar: 0, guideUnpaid: 0, sarUnpaid: 0 };
    return { id, ...amounts, total: amounts.guide + amounts.sar,
      unpaid: amounts.guideUnpaid + amounts.sarUnpaid };
  }).sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
  return { byDept, payments, period };
}
function warningKey(dept, period) { return `WEEKLY-REPORT:${period.start}:${dept}`; }
function syncWarnings(week, result, state) {
  week.warningApplied ||= { guide: {}, sar: {} };
  for (const dept of ['guide', 'sar']) {
    week.warningApplied[dept] ||= {};
    for (const person of result.byDept[dept].people) {
      const marker = warningKey(dept, result.period);
      const snapshot = warningStore.getWarnings(person.id);
      const history = snapshot.history || [];
      // In case the process failed between warningStore's write and our own state write.
      let applied = week.warningApplied[dept][person.id];
      if (applied === undefined) {
        const prior = history.filter(h => String(h.reason || '').startsWith(marker));
        applied = prior.length ? prior.at(-1).reason === `${marker}:applied` : false;
      }
      if (applied === person.needsWarning) {
        week.warningApplied[dept][person.id] = applied;
        continue;
      }
      const delta = person.needsWarning ? 1 : -1;
      const next = Math.max(0, snapshot[dept] + delta);
      if (next !== snapshot[dept]) {
        warningStore.setWarnings({
          userId: person.id, actorId: state.botUserId,
          guide: dept === 'guide' ? next : snapshot.guide,
          sar: dept === 'sar' ? next : snapshot.sar,
          reason: `${marker}:${person.needsWarning ? 'applied' : 'reversed'}`,
          expectedRevision: snapshot.revision,
          expectedGuide: snapshot.guide, expectedSar: snapshot.sar,
        });
      }
      week.warningApplied[dept][person.id] = person.needsWarning;
      saveState(state);
    }
  }
}
function mention(id) { return isId(id) ? `<@${id}>` : '(unknown)'; }
function makeLink(entry) {
  if (entry.manual) return null;
  if ([entry.guildId, entry.channelId, entry.messageId].every(isId)) {
    return `https://discord.com/channels/${entry.guildId}/${entry.channelId}/${entry.messageId}`;
  }
  return null;
}
// Page by both line count and actual description length. Never silently
// slice away staff rows or verified log entries when an export is absent.
function paginateBlocks(blocks, maxChars, maxItems = Infinity, separator = '\n') {
  const pages = [];
  let page = [], length = 0;
  for (const block of blocks) {
    let rest = String(block);
    const parts = [];
    while (rest.length > maxChars) {
      const cut = Math.max(rest.lastIndexOf(' ', maxChars), rest.lastIndexOf('\n', maxChars));
      const end = cut > 0 ? cut : maxChars;
      parts.push(rest.slice(0, end));
      rest = rest.slice(end).trimStart();
    }
    parts.push(rest);
    for (const part of parts) {
      const added = part.length + (page.length ? separator.length : 0);
      if (page.length && (page.length >= maxItems || length + added > maxChars)) {
        pages.push(page.join(separator));
        page = [];
        length = 0;
      }
      length += part.length + (page.length ? separator.length : 0);
      page.push(part);
    }
  }
  if (page.length) pages.push(page.join(separator));
  return pages.length ? pages : [''];
}

function compactMentions(ids, limit = 8) {
  if (!ids.length) return 'None';
  return ids.slice(0, limit).map(mention).join(', ') +
    (ids.length > limit ? ', and ' + (ids.length - limit) + ' others (see quota pages)' : '');
}

function summaryPages(dept, result) {
  const data = result.byDept[dept];
  const header = [
    '**Period:** ' + result.period.start + ' – ' + result.period.end,
    '**Quota:** ' + points(data.target) + ' ' + (dept === 'guide' ? 'expedition points' : 'rescued attendees'),
    '**Key:** 🏅 First · 🎗️ Second · 🪙 Met quota · ❌ Warning · 🛡️ Excused',
    '**' + (dept === 'guide' ? 'Guide(s)' : 'S&R staff') + ' of the Week:** ' + compactMentions(data.topIds),
    '**Runner-up:** ' + compactMentions(data.secondIds),
    '', '**Staff quota results**',
  ].join('\n');
  const lines = data.people.length ? data.people.map(p =>
    p.award + (p.needsWarning && p.award !== '❌' ? ' ❌' : '') + ' ' +
    mention(p.id) + ' — **' + points(p.score) + ' / ' + points(data.target) + '**' +
    (p.permanentlyExcused ? ' (indefinite exemption)' : p.excused ? ' (excused)' : '')) : ['No active department staff found.'];
  const warnings = data.people.filter(p => p.needsWarning).map(p => p.id);
  const final = [
    '', '**' + (dept === 'guide' ? 'Expeditions hosted' : 'S&R operations') + ':** ' + data.totalOperations,
    ...(dept === 'sar' ? ['**Rescued attendees:** ' + data.totalUnits] : []),
    '**Warnings for this period:** ' + compactMentions(warnings, 12),
    '**Next report:** ' + nextDateAfterReport(result.period.publishDate) + ' at ' +
      cutoffTime() + ' (' + SCHEDULE.timezone + ')',
  ].join('\n');
  const rosterPages = paginateBlocks(lines, 2650 - header.length - final.length - 2);
  return rosterPages.map(rows => header + '\n' + rows + '\n' + final);
}
function formatLog(e, number, dept) {
  const link = makeLink(e);
  const url = e.manual ? `📝 Manual · added by ${mention(e.approvedBy)}` :
    link ? `[Open log](${link})` : `Log ID: ${escapeText(e.messageId || 'unknown')} (link unavailable)`;
  const removed = e.status === 'removed';
  if (dept === 'guide') {
    const coHosts = (e.coHostIds || []).map(mention).join(', ') || 'N/A';
    return `**#${number}** ${removed ? '🚫 REMOVED' : '✅'} ${e.date} · ${url}\n` +
      `Guide: ${mention(e.guideId)} · Co-Host: ${coHosts} · ${escapeText(e.mountain || 'No route').slice(0, 120)}` +
      (e.verifiedClimberCount != null && ['manual_verified_count', 'verified_inclusive_count'].includes(e.attendeeCountStatus)
        ? ` · Climbers: ${e.verifiedClimberCount} · Eligible: ${e.eligibleAttendeeCount}` : '') +
      (bonusItems(e).length ? ` · Bonus: ${money(bonusItems(e)[0].robux)}` : '') +
      (e.attendeeBonusStatus === 'monthly_limit_reached' ? ' · Monthly bonus limit reached' : '') +
      (e.manual ? `\nReason: ${escapeText(e.manualReason).slice(0, 120)}` : '');
  }
  const kind = e.byType || {};
  return `**#${number}** ${removed ? '🚫 REMOVED' : '✅'} ${e.date} · ${url}\n` +
    `S&R: ${mention(e.onDutyId)} · ${escapeText(e.place || 'Unspecified location').slice(0, 60)} · Heal ${kind.heal?.length || 0} / Guide ${kind.guide?.length || 0} / Supply ${kind.supply?.length || 0}` +
    ` · ${money(e.totalRobux)}` + (e.manual ? `\nReason: ${escapeText(e.manualReason).slice(0, 120)}` : '');
}
function makeButtons(weekKey, dept, page, pages) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`${PREFIX}:page:${weekKey}:${dept}:-1`)
      .setLabel('← Previous').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
    new ButtonBuilder().setCustomId(`${PREFIX}:page:${weekKey}:${dept}:1`)
      .setLabel('Next →').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
  );
  if (dept !== 'payments') {
    row.addComponents(new ButtonBuilder().setCustomId(`${PREFIX}:manage:${weekKey}:${dept}`)
      .setLabel('Manage log').setStyle(ButtonStyle.Secondary));
  }
  return [row];
}
function render(dept, result, week, page = 0) {
  const isPayment = dept === 'payments';
  const data = isPayment ? result.payments : result.byDept[dept].entries;
  const summaries = isPayment ? null : summaryPages(dept, result);
  const logPages = isPayment ? null : paginateBlocks(
    data.map((entry, i) => formatLog(entry, i + 1, dept)), 2900, SETTINGS.pageSize, '\n\n');
  const pages = isPayment ? Math.max(1, Math.ceil(data.length / SETTINGS.pageSize))
    : Math.max(summaries.length, logPages.length);
  page = Math.min(Math.max(0, page), pages - 1);
  let embeds;
  let attachment = null;
  if (isPayment) {
    const gross = data.reduce((n, p) => n + p.total, 0);
    const due = data.reduce((n, p) => n + p.unpaid, 0);
    const list = data.slice(page * SETTINGS.pageSize, (page + 1) * SETTINGS.pageSize)
      .map(p => `${mention(p.id)} — **${money(p.total)}** (Guide ${money(p.guide)}, S&R ${money(p.sar)}; unpaid from these logs: ${money(p.unpaid)})`);
    embeds = [new EmbedBuilder().setColor(0x3498db).setTitle('💰 Staff weekly payment report')
      .setDescription(`**Period:** ${result.period.start} – ${result.period.end}\n` +
        `**Earned from approved logs:** ${money(gross)}\n` +
        `**Still unpaid from these logs:** ${money(due)}\n` +
        '*Includes approved Discord and manual log base payouts and eligible Guide attendee bonuses. Separate balance adjustments are not included.*')
      .setFooter({ text: 'No automatic payout is performed.' }),
    new EmbedBuilder().setColor(0x3498db).setTitle(`Staff payments · Page ${page + 1}/${pages}`)
      .setDescription(list.join('\n') || 'No staff to display.')];
    attachment = `STAFF PAYMENTS ${result.period.start} – ${result.period.end}\n` +
      data.map(p => `${p.id} | Guide ${p.guide} | S&R ${p.sar} | Total ${p.total} | Unpaid log-derived ${p.unpaid}`).join('\n');
  } else {
    const title = dept === 'guide' ? '🧭 Guide weekly quota report' : '⛑️ S&R weekly quota report';
    // A shared page control makes both full rosters and all logs reachable.
    // Hold the shorter section at its last page instead of showing blanks.
    const staffPage = Math.min(page, summaries.length - 1);
    const logPage = Math.min(page, logPages.length - 1);
    embeds = [new EmbedBuilder().setColor(0x20a461)
      .setTitle(title + (summaries.length > 1 ? ' · Staff ' + (staffPage + 1) + '/' + summaries.length : ''))
      .setDescription(summaries[staffPage]),
    new EmbedBuilder().setColor(0x3498db)
      .setTitle('Verified logs · Page ' + (logPage + 1) + '/' + logPages.length)
      .setDescription(logPages[logPage] || 'No approved logs recorded for this week.')
      .setFooter({ text: data.length ? '#1–#' + data.length + ' · Numbering remains stable after removals.' : 'No logs.' })];
    // Guide and S&R reports intentionally have no file attachment.
  }
  return { page, payload: {
    embeds, components: makeButtons(week.period.start, dept, page, pages),
    allowedMentions: { parse: [] },
  }, attachment };
}
function reportPayload(dept, rendered, period, editing = false) {
  if (dept !== 'payments') {
    // Explicitly remove previous attachments when editing old quota reports.
    return editing ? { ...rendered.payload, attachments: [] } : rendered.payload;
  }
  const files = [new AttachmentBuilder(Buffer.from(rendered.attachment + '\n', 'utf8'),
    { name: 'payments_report_' + period.start + '.txt' })];
  return { ...rendered.payload, ...(editing ? { attachments: [] } : {}), files };
}
function reportChannel(dept) {
  return dept === 'guide' ? SETTINGS.guideChannelId :
    dept === 'sar' ? SETTINGS.sarChannelId : SETTINGS.paymentChannelId;
}
function cleanReason(s) {
  const value = String(s || '').trim();
  if (!value || value.length > 300) throw Error('A reason of 1–300 characters is required.');
  return value;
}

function startWeeklyStaffReports(client, { listener, pollMs = SETTINGS.pollMs, now = () => new Date() } = {}) {
  if (!client || typeof client.on !== 'function') throw Error('Pass a discord.js Client.');
  if (!listener || typeof listener.revokeLog !== 'function') {
    throw Error('Use updated startStaffLogListener(client) and pass its result as { listener }.');
  }
  if (client.__weeklyStaffReportsStarted) return client.__weeklyStaffReportsStarted;
  const pending = new Map();
  const menus = new Map();
  let busy = Promise.resolve();
  let lastRefreshedWeek = null;
  const serial = action => {
    const job = busy.then(action);
    busy = job.catch(() => {});
    return job;
  };
  function getState() {
    const state = readState();
    state.weeks ||= {};
    return state;
  }
  async function getGuild() {
    const channel = await client.channels.fetch(SETTINGS.guideChannelId);
    if (!channel || !channel.guild) throw Error('Guide report channel not found in a guild.');
    return channel.guild;
  }
  async function newRoster(guild) {
    // Exact department roles, like /staffprofile. GuildMembers intent is required.
    const members = await guild.members.fetch();
    if (!members || typeof members.values !== 'function') throw Error('Could not enumerate guild members.');
    const toList = role => [...members.values()]
      .filter(m => !m.user?.bot && m.roles?.cache?.has(role))
      .map(m => ({ id: m.id, name: String(m.displayName || m.user.username).slice(0, 80) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { guide: toList(SETTINGS.guideRoleId), sar: toList(SETTINGS.sarRoleId) };
  }
  function getWeek(state, period) {
    const existing = state.weeks[period.start];
    if (existing && existing.period.publishDate !== period.publishDate) {
      throw Error('Weekly report key collision; previous report data was preserved.');
    }
    return state.weeks[period.start] ||= {
      period, roster: null, warningApplied: { guide: {}, sar: {} }, posts: {},
    };
  }
  async function publishForDate(publishDate) {
    const state = getState();
    // Always reuse a stored report period (including old Saturday-Friday
    // reports) when refreshing or resuming it. Never recalculate old strikes
    // against a newly configured calendar.
    const existing = Object.values(state.weeks).find(w => w.period?.publishDate === publishDate);
    const previous = savedPeriods(state).filter(p => p.publishDate < publishDate).at(-1) || null;
    const period = existing?.period || reportingPeriod(publishDate, previous);
    const week = existing || getWeek(state, period);
    const guild = await getGuild();
    state.botUserId = client.user?.id;
    if (!isId(state.botUserId)) throw Error('Client user is not ready.');
    if (!week.roster) {
      week.roster = await newRoster(guild);
      saveState(state);
    }
    const calculate = () => {
      const logs = readObject('stafflogs.json', () => ({ staff: {}, guideExpeditions: {}, sarRescues: {} }));
      const result = buildWeek(logs, week);
      // Serialize warning writes with live log writes to avoid stale JSON overwrites.
      syncWarnings(week, result, state);
      return { result, signature: bonusSignature(logs.guideExpeditions, week.period) };
    };
    const { result, signature } = typeof listener.withLedgerLock === 'function'
      ? await listener.withLedgerLock(calculate) : calculate();
    for (const dept of ['guide', 'sar', 'payments']) {
      const channel = await client.channels.fetch(reportChannel(dept));
      if (!channel || typeof channel.send !== 'function') throw Error(`Report channel unavailable: ${dept}`);
      const old = week.posts[dept];
      const rendered = render(dept, result, week, old?.page || 0);
      if (old?.messageId) {
        try {
          const msg = await channel.messages.fetch(old.messageId);
          await msg.edit(reportPayload(dept, rendered, period, true));
          old.page = rendered.page;
          continue;
        } catch (err) {
          // Do not create duplicates merely because a channel temporarily denies edits.
          if (err.code !== 10008) throw err; // 10008 = Unknown Message
        }
      }
      const msg = await channel.send(reportPayload(dept, rendered, period));
      week.posts[dept] = { channelId: channel.id, messageId: msg.id, page: rendered.page };
      saveState(state);
    }
    week.needsRefresh = false;
    week.attendeeBonusSignature = signature;
    saveState(state);
    return { week, result };
  }
  async function check() {
    const state = getState();
    const time = now();
    const configuredKey = scheduleKey();
    if (!state.nextPublishDate || state.scheduleKey !== configuredKey) {
      // Preserve an in-progress report after an interrupted publish. For an
      // old schedule with completed reports, advance to the next full week.
      const queued = savedPeriods(state).find(p => p.publishDate === state.nextPublishDate);
      const last = savedPeriods(state).at(-1);
      if (!queued) {
        state.nextPublishDate = last
          ? nextDateAfterReport(last.publishDate)
          : nextCutoffDate(state.nextPublishDate || localClock(time).day);
      }
      state.scheduleKey = configuredKey;
      saveState(state);
    }

    // Roll over derived /staffprofile counts and current-week unpaid amounts
    // even if no Discord log is submitted after the cutoff, or sending a
    // report fails. The listener serializes this with log approvals.
    const activeWeek = currentPeriod(time).start;
    if (lastRefreshedWeek !== activeWeek) {
      if (typeof listener.refreshStatisticsQueued === 'function') {
        await listener.refreshStatisticsQueued(time);
      } else if (typeof listener.refreshStatistics === 'function') {
        await listener.refreshStatistics(time);
      }
      lastRefreshedWeek = activeWeek;
    }

    let iterations = 0;
    while (iterations++ < 12) {
      const date = state.nextPublishDate;
      const stored = savedPeriods(state).find(p => p.publishDate === date) || null;
      if (!dueFor(date, now(), stored)) break;
      await publishForDate(date);
      // Re-read to retain freshly saved report IDs, warnings and roster.
      const latest = getState();
      latest.nextPublishDate = nextDateAfterReport(date);
      saveState(latest);
      state.nextPublishDate = latest.nextPublishDate;
      state.weeks = latest.weeks;
    }
    // Refresh a previously published week if a late approval or correction
    // moved an unpaid monthly bonus into or out of that week. The signature
    // lives in report state; the listener never races this state writer.
    const latest = getState();
    const logs = readObject('stafflogs.json', () => ({ guideExpeditions: {} }));
    for (const week of Object.values(latest.weeks)) {
      const changedBonus = Boolean(week.period && week.posts?.payments?.messageId &&
        (week.attendeeBonusSignature || '[]') !== bonusSignature(logs.guideExpeditions, week.period));
      if (week.needsRefresh || changedBonus) {
        if (typeof listener.refreshStatisticsQueued === 'function') await listener.refreshStatisticsQueued(now());
        await publishForDate(week.period.publishDate);
      }
    }
  }
  async function authorized(interaction) {
    if (!interaction.inGuild?.()) return false;
    const guild = interaction.guild;
    if (!guild) return false;
    const member = await guild.members.fetch({ user: interaction.user.id, force: true });
    const required = await guild.roles.fetch(SETTINGS.seniorRoleId);
    if (!required) return false;
    return member.roles.cache.has(required.id) || (typeof member.roles.highest.comparePositionTo === 'function'
      ? member.roles.highest.comparePositionTo(required) >= 0 : member.roles.highest.position >= required.position);
  }
  function parseCustomId(id) {
    const x = String(id || '').split(':');
    if (x[0] !== PREFIX) return null;
    return x;
  }
  function findReport(state, weekKey, dept, messageId) {
    const week = state.weeks?.[weekKey];
    if (!week || !['guide', 'sar', 'payments'].includes(dept)) return null;
    const post = week.posts?.[dept];
    if (!post || post.messageId !== messageId) return null;
    return { week, post };
  }
  function inputRow(id, label, { placeholder, required = true, max = 100, paragraph = false } = {}) {
    const input = new TextInputBuilder().setCustomId(id).setLabel(label)
      .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(required).setMaxLength(max);
    if (placeholder) input.setPlaceholder(placeholder);
    return new ActionRowBuilder().addComponents(input);
  }
  function additionModal(token, dept, period) {
    const modal = new ModalBuilder().setCustomId(PREFIX + ':addform:' + token)
      .setTitle(dept === 'guide' ? 'Add Guide expedition' : 'Add S&R operation');
    const timeLabel = 'Date/time (' + (period.timezone || SCHEDULE.timezone) + ')';
    const timeField = inputRow('dateTime', timeLabel.slice(0, 45), {
      placeholder: period.start + ' 18:30 (YYYY-MM-DD HH:MM)', max: 16,
    });
    const reason = inputRow('reason', 'Reason / route / supporting evidence', {
      placeholder: 'Explain why this missing log is being added.', max: 300, paragraph: true,
    });
    if (dept === 'guide') {
      modal.addComponents(
        inputRow('member', 'Guide (Discord ID or roster name)'),
        inputRow('cohosts', 'Co-host IDs/names, comma separated', { required: false, max: 300, placeholder: 'Leave blank if none' }),
        timeField,
        inputRow('climbers', 'Total climbers INCLUDING host/co-hosts', { max: 4, placeholder: 'e.g. 8' }),
        reason,
      );
    } else {
      modal.addComponents(
        inputRow('member', 'S&R member (Discord ID or roster name)'),
        timeField,
        inputRow('counts', 'Heal, Lost/Guide, Supply (unique counts)', { placeholder: 'e.g. 2, 1, 0 — highest type per person only', max: 40 }),
        inputRow('place', 'Place of operation', { required: false, max: 100 }),
        reason,
      );
    }
    return modal;
  }
  function additionPreview(entry, dept) {
    const lines = [
      '**Confirm manual ' + (dept === 'guide' ? 'Guide expedition' : 'S&R operation') + '?**',
      'Date/time: ' + entry.date + ' ' + entry.time,
    ];
    if (dept === 'guide') {
      lines.push('Guide: ' + mention(entry.guideId), 'Co-host(s): ' + (entry.coHostIds.map(mention).join(', ') || 'None'),
        'Total climbers: ' + entry.verifiedClimberCount + ' · Eligible attendees: ' + entry.eligibleAttendeeCount,
        'Quota: +1 host / +0.5 per co-host',
        'Base Robux: ' + entry.basePayments.map(p => mention(p.userId) + ' ' + money(p.robux)).join(', '),
        'Estimated attendee bonus: ' + (bonusItems(entry).length
          ? money(bonusItems(entry)[0].robux) : entry.attendeeBonusStatus === 'monthly_limit_reached'
            ? '0 R$ (monthly limit reached)' : '0 R$') +
          ' (rechecked at confirmation; earlier unpaid awards may be reallocated).');
    } else {
      lines.push('S&R: ' + mention(entry.onDutyId),
        'Heal ' + entry.byType.heal.length + ' / Lost/Guide ' + entry.byType.guide.length + ' / Supply ' + entry.byType.supply.length,
        'Quota: +' + entry.recipients.length + ' · Robux: ' + money(entry.totalRobux),
        'Counts must be unique people, highest-paying rescue type only.');
    }
    lines.push('Reason: ' + escapeText(entry.manualReason),
      '', 'Only add activity not already credited. Confirm to recalculate the selected weekly report and earnings.');
    return lines.join('\n');
  }
  function matchingSession(map, token, interaction) {
    const session = map.get(token);
    if (!session || session.expires < Date.now() || session.by !== interaction.user.id ||
        session.guildId !== (interaction.guildId || interaction.guild?.id)) return null;
    return session;
  }
  function currentReport(session) {
    return findReport(getState(), session.weekKey, session.dept, session.reportId);
  }
  function confirmationRow(token, kind) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + ':confirm:' + token)
        .setLabel(kind === 'add' ? 'Confirm addition' : 'Confirm removal')
        .setStyle(kind === 'add' ? ButtonStyle.Success : ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(PREFIX + ':cancel:' + token).setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary),
    );
  }
  async function onInteraction(interaction) {
    const x = parseCustomId(interaction.customId);
    if (!x) return;
    try {
      // Expired menus/confirmations cannot accumulate indefinitely.
      for (const map of [menus, pending]) {
        for (const [key, item] of map) if (item.expires < Date.now()) map.delete(key);
      }
      if (interaction.isButton() && x[1] === 'page') {
        const [, , weekKey, dept, direction] = x;
        if (!['-1', '1'].includes(direction)) throw Error('Invalid page direction.');
        await interaction.deferUpdate();
        await serial(async () => {
          const state = getState();
          const match = findReport(state, weekKey, dept, interaction.message?.id);
          if (!match) throw Error('This is an outdated report.');
          const logs = readObject('stafflogs.json', () => ({ staff: {}, guideExpeditions: {}, sarRescues: {} }));
          const result = buildWeek(logs, match.week);
          const visible = render(dept, result, match.week, (match.post.page || 0) + Number(direction));
          await interaction.editReply(dept === 'payments' ? visible.payload : { ...visible.payload, attachments: [] });
          match.post.page = visible.page;
          saveState(state);
        });
        return;
      }
      if (interaction.isButton() && x[1] === 'manage') {
        const [, , weekKey, dept] = x;
        if (!['guide', 'sar'].includes(dept) || !findReport(getState(), weekKey, dept, interaction.message?.id)) {
          return interaction.reply({ content: 'This quota report is no longer available.', flags: MessageFlags.Ephemeral });
        }
        if (!(await authorized(interaction))) {
          return interaction.reply({ content: 'Only Senior staff or higher may manage logs.', flags: MessageFlags.Ephemeral });
        }
        const token = crypto.randomBytes(9).toString('hex');
        menus.set(token, { weekKey, dept, reportId: interaction.message.id, by: interaction.user.id,
          guildId: interaction.guildId || interaction.guild?.id, stage: 'menu', expires: Date.now() + 300_000 });
        return interaction.reply({
          content: '**Manage ' + (dept === 'guide' ? 'Guide' : 'S&R') + ' logs**\nChoose whether to add a missing operation or remove an invalid log.',
          components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(PREFIX + ':add:' + token).setLabel('Add log').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(PREFIX + ':remove:' + token).setLabel('Remove log').setStyle(ButtonStyle.Danger),
          )], flags: MessageFlags.Ephemeral,
        });
      }
      if (interaction.isButton() && ['add', 'remove'].includes(x[1])) {
        const token = x[2], mode = x[1];
        const session = matchingSession(menus, token, interaction);
        const match = session && currentReport(session);
        if (!session || session.stage !== 'menu' || !match || !(await authorized(interaction))) {
          return interaction.reply({ content: 'This menu expired or you no longer have permission.', flags: MessageFlags.Ephemeral });
        }
        if (session.stage !== 'menu') throw Error('This menu has already been used.');
        session.stage = mode;
        if (mode === 'add') {
          if (typeof listener.previewManualLog !== 'function' || typeof listener.addManualLog !== 'function') {
            throw Error('The staff log listener needs to be updated before adding logs.');
          }
          return interaction.showModal(additionModal(token, session.dept, match.week.period));
        }
        const modal = new ModalBuilder().setCustomId(PREFIX + ':removeform:' + token).setTitle('Remove verified log');
        modal.addComponents(
          inputRow('number', 'Log number (from report)', { placeholder: 'e.g. 12', max: 6 }),
          inputRow('reason', 'Removal reason', { paragraph: true, max: 300 }),
        );
        return interaction.showModal(modal);
      }
      if (interaction.isModalSubmit() && ['addform', 'removeform'].includes(x[1])) {
        const token = x[2], kind = x[1] === 'addform' ? 'add' : 'remove';
        const session = matchingSession(menus, token, interaction);
        if (!session || session.stage !== kind || !currentReport(session)) {
          return interaction.reply({ content: 'This form expired or the report is no longer available.', flags: MessageFlags.Ephemeral });
        }
        menus.delete(token);
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!(await authorized(interaction))) return interaction.editReply('Permission denied.');
        const task = { ...session, kind, expires: Date.now() + 120_000 };
        const field = name => interaction.fields.getTextInputValue(name).trim();
        let content;
        if (kind === 'add') {
          const fields = { member: field('member'), dateTime: field('dateTime'), reason: field('reason') };
          if (session.dept === 'guide') {
            fields.cohosts = field('cohosts');
            fields.climbers = field('climbers');
          } else {
            fields.counts = field('counts');
            fields.place = field('place');
          }
          task.input = { department: session.dept, weekKey: session.weekKey,
            fields, actorId: interaction.user.id, operationId: token };
          const entry = listener.previewManualLog(task.input);
          content = additionPreview(entry, session.dept);
        } else {
          const numberRaw = field('number');
          if (!/^[1-9]\d{0,5}$/.test(numberRaw)) throw Error('Enter a positive log number.');
          const match = currentReport(session);
          if (!match) throw Error('Weekly report not found.');
          const logs = readObject('stafflogs.json', () => ({ staff: {}, guideExpeditions: {}, sarRescues: {} }));
          const entry = weeklyLogs(logs, session.dept, match.week.period)[Number(numberRaw) - 1];
          if (!entry || entry.status !== 'approved') throw Error('That log does not exist or is already removed.');
          task.messageId = entry.messageId;
          task.number = Number(numberRaw);
          task.reason = cleanReason(field('reason'));
          content = '**Remove ' + session.dept.toUpperCase() + ' log #' + numberRaw + '?**\n' +
            (makeLink(entry) || (entry.manual ? 'Manual entry · ' + entry.date + ' ' + entry.time + ' · ' + mention(entry.guideId || entry.onDutyId) : entry.messageId)) +
            '\nReason: ' + escapeText(task.reason) + '\n\nThis will recalculate affected quotas and unpaid payouts.';
        }
        pending.set(token, task);
        return interaction.editReply({ content, components: [confirmationRow(token, kind)], allowedMentions: { parse: [] } });
      }
      if (interaction.isButton() && ['confirm', 'cancel'].includes(x[1])) {
        const token = x[2];
        const task = matchingSession(pending, token, interaction);
        if (!task) return interaction.reply({ content: 'This confirmation expired or belongs to another staff member.', flags: MessageFlags.Ephemeral });
        pending.delete(token);
        if (x[1] === 'cancel') return interaction.update({ content: 'Cancelled. No changes saved.', components: [] });
        await interaction.deferUpdate();
        await serial(async () => {
          // Recheck permissions immediately before writing, after waiting for the queue.
          if (!(await authorized(interaction))) throw Error('Permission denied. Nothing was changed.');
          const state = getState();
          const match = findReport(state, task.weekKey, task.dept, task.reportId);
          if (!match) throw Error('Report is no longer available.');
          const week = match.week;
          if (task.kind === 'add') {
            // Validate again before recording the refresh marker. If a write
            // is interrupted, the scheduler retries from the durable ledger.
            listener.previewManualLog(task.input);
          } else {
            const current = readObject('stafflogs.json', () => ({ staff: {}, guideExpeditions: {}, sarRescues: {} }));
            const entry = weeklyLogs(current, task.dept, week.period).find(e => e.messageId === task.messageId);
            if (!entry || entry.status !== 'approved') throw Error('Log is already removed or no longer valid.');
          }
          week.needsRefresh = true;
          saveState(state);
          if (task.kind === 'add') await listener.addManualLog(task.input);
          else await listener.revokeLog({ department: task.dept, messageId: task.messageId,
            actorId: interaction.user.id, reason: task.reason });
          try {
            await publishForDate(week.period.publishDate);
          } catch (refreshError) {
            throw Error('Log was ' + (task.kind === 'add' ? 'added' : 'removed') +
              ' and earnings recalculated, but report refresh failed. The scheduler will retry. ' + refreshError.message);
          }
        });
        return interaction.editReply({
          content: (task.kind === 'add' ? '✅ Added manual ' + task.dept.toUpperCase() + ' log. '
            : '✅ Removed ' + task.dept.toUpperCase() + ' log #' + task.number + '. ') +
            'Weekly quotas, warnings and payment reports were recalculated.', components: [],
        });
      }
    } catch (error) {
      console.error('[weeklyReports] Interaction failed:', error);
      if (x[1] === 'page' && (interaction.deferred || interaction.replied)) {
        // Do not replace a public report with an error or strip its buttons.
        await interaction.followUp({ content: `Operation failed: ${String(error.message).slice(0, 300)}`,
          flags: MessageFlags.Ephemeral }).catch(() => {});
      } else if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: `Operation failed: ${String(error.message).slice(0, 300)}`, components: [] }).catch(() => {});
      } else {
        await interaction.reply({ content: `Operation failed: ${String(error.message).slice(0, 300)}`,
          flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
  }
  client.on('interactionCreate', onInteraction);
  const tick = () => serial(check).catch(err => console.error('[weeklyReports] Weekly publish failed:', err));
  void tick();
  const timer = setInterval(tick, pollMs);
  const result = { check: tick, publishForDate: date => serial(() => publishForDate(date)),
    stop: () => { clearInterval(timer); client.off('interactionCreate', onInteraction); } };
  client.__weeklyStaffReportsStarted = result;
  return result;
}
module.exports = { startWeeklyStaffReports, buildWeek, reportingPeriod, nextCutoffDate, nextSaturday, render, reportPayload };
