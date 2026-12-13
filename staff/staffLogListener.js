'use strict';

/**
 * SummitBot staff log listener (discord.js v14)
 * -----------------------------------------------
 * Reads Guide logs, credits a log ONCE after an authorized approval reaction,
 * and writes to data/stafflogs.json + data/staffpayments.json.
 * Also reads NEW S&R logs; no S&R historical scan is performed.
 *
 * No slash commands, scheduler, messages, or automated announcements.
 * Invoke: startStaffLogListener(client);
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SCHEDULE, weekStart, counterContext, entryWeek, isWithin } = require('./weeklySchedule');
const { buildManualEntry, findMatchingEvent } = require('./manualStaffLogs');
const { DEFAULT_RATE, DEFAULT_LIMIT, parseInclusiveClimbers, allocateGuideBonuses, bonusItems } = require('./guideAttendeeBonus');

const DEFAULT_CONFIG = Object.freeze({
  guideChannelId: '795373221322686466',
  sarChannelId: '1539274200227909792',
  // Members holding this role or higher may approve another person's log.
  minimumApprovalRoleId: '1528783820097196083',
  // Keep self-approval restricted to HRs even if ordinary approval is delegated.
  minimumSelfApprovalRoleId: '1528783820097196083',
  approvalEmojis: ['1546161163304304771','🖊️','✅','👍', '852920746941612042','653206565146591232'], // Worldian_Tickmark custom emoji ID.
  allowAuthorToApproveOwnLog: true, // Only if the self-approval role check also passes.
  timezone: SCHEDULE.timezone,
  guideHostPoints: 1,
  guideCoHostPoints: 0.5,
  guideHostBaseRobux: 5,
  guideCoHostBaseRobux: 3,
  // Per host, first three expeditions with positive verified inclusive attendance each Pacific calendar month.
  guideAttendeeBonusRobux: DEFAULT_RATE,
  guideAttendeeBonusExpeditionsPerMonth: DEFAULT_LIMIT,
  // Historical import is intentionally statistics-only, never payable.
  // If a Guide name is not a Discord mention, add an exact name -> Discord user ID.
  // Example: { 'RobloxUsername': '123456789012345678' }
  nameToUserId: {},
  dataDir: process.env.SUMMITBOT_STAFF_DATA_DIR || path.join(__dirname, '..', 'data'),
});

function validDate(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function isoDate(y, m, d) {
  return validDate(y, m, d)
    ? `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    : null;
}

function parseEventDate(raw) {
  const s = String(raw || '').trim();
  let match = s.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (match) return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));

  // Existing World Expeditions logs use DAY/MONTH/YEAR, e.g. 8/11/2026.
  match = s.match(/\b(\d{1,2})[\/.](\d{1,2})[\/.](20\d{2})\b/);
  if (match) return isoDate(Number(match[3]), Number(match[2]), Number(match[1]));

  const months = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  };
  match = s.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(20\d{2})\b/i);
  if (match && months[match[2].toLowerCase()]) {
    return isoDate(Number(match[3]), months[match[2].toLowerCase()], Number(match[1]));
  }
  return null;
}

function field(content, expression) {
  const lines = String(content || '').replace(/\*\*/g, '').split(/\r?\n/);
  for (const original of lines) {
    const line = original.trim().replace(/^[-•]\s*/, '');
    const match = line.match(expression);
    if (match) return match[1].trim();
  }
  return '';
}

function parseGuideLog(content) {
  const guide = field(content, /^Guide\s*:\s*(.*)$/i);
  const coHosts = field(content, /^Co[\s-]*Hosts?\s*:\s*(.*)$/i);
  const dateTimeRaw = field(content, /^Date\s*(?:\/|&|and)\s*Time\s*:\s*(.*)$/i);
  const mountain = field(content, /^(?:Mountain\s*\/\s*Route|Mountain|Route)\s*:\s*(.*)$/i);
  const verifiedClimbers = field(content, /^Verified\s+(?:Climbers|Attendees)\s*:\s*(.*)$/i);
  const climbersRaw = field(content, /^Climbers\s*(?:\(\s*n\s*\))?\s*:\s*(.*)$/i);
  const result = field(content, /^Expedition\s+Result\s*:\s*(.*)$/i);
  const date = parseEventDate(dateTimeRaw);
  const timeMatch = dateTimeRaw.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  const time = timeMatch ? `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}` : null;

  if (!guide && !coHosts && !dateTimeRaw && !mountain) return null;
  const issues = [];
  if (!guide || /^(?:n\/?a|none|-)$/i.test(guide)) issues.push('Missing Guide.');
  if (!date) issues.push('Missing or unrecognized Date / Time (DD/MM/YYYY or 5th November, 2026).');
  if (!mountain) issues.push('Missing Mountain / Route.');

  return { guideRaw: guide, coHostsRaw: coHosts, dateTimeRaw, date, time,
    mountain, result, verifiedClimbersRaw: verifiedClimbers, climbersRaw, issues };
}

/**
 * Historical-only parser. Old logs do not need dates, mountains, attendance or
 * results to award ALL-TIME Guide/Co-Host counts. No live payouts use this.
 * Only messages with a Guide/Co-Host field are considered expedition logs.
 */
function parseHistoricalGuideLog(content) {
  const guide = field(content, /^Guide\s*:\s*(.*)$/i);
  const coHosts = field(content, /^Co[\s-]*Hosts?\s*:\s*(.*)$/i);
  if (!guide && !coHosts) return null;
  const issues = [];
  if (!guide || /^(?:n\/?a|none|-)$/i.test(guide)) issues.push('Missing Guide.');
  return {
    guideRaw: guide,
    coHostsRaw: coHosts,
    // These fields exist for compatibility with the event ledger, but the
    // historical parser intentionally NEVER reads them from the message.
    dateTimeRaw: null, date: null, time: null, mountain: null,
    result: null, verifiedClimbersRaw: null, issues,
  };
}

function localDate(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const v = (type) => parts.find((p) => p.type === type).value;
  return `${v('year')}-${v('month')}-${v('day')}`;
}

function emptyLogs() { return { schemaVersion: 1, staff: {}, guideExpeditions: {} }; }
function emptyPayments() { return { schemaVersion: 1, staff: {} }; }

function loadJson(filename, fallback, dataDir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, filename), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected JSON object');
    return data;
  } catch (err) {
    if (err.code === 'ENOENT') return fallback();
    throw new Error(`${filename}: ${err.message}`);
  }
}

function saveJson(filename, data, dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, filename);
  const temp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function hashContent(content) {
  return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

function messageLink(message) {
  return message.url ||
    `https://discord.com/channels/${message.guildId}/${message.channelId}/${message.id}`;
}

function getSnowflake(raw) {
  const m = String(raw).trim().match(/^(?:<@!?([0-9]{17,20})>|([0-9]{17,20}))$/);
  return m ? (m[1] || m[2]) : null;
}

function namesFromRaw(value) {
  const raw = String(value || '').trim();
  if (!raw || /^(?:n\/?a|none|no|-)$/i.test(raw)) return [];
  return raw.split(/\s*,\s*|\s+\band\b\s+/i).map((s) => s.trim()).filter(Boolean);
}

async function resolveUser(raw, message, config) {
  const mentionId = getSnowflake(raw);
  if (mentionId) return { id: mentionId, source: 'mention' };
  const name = String(raw).trim().replace(/^@/, '').replace(/^[`*_]+|[`*_]+$/g, '');
  if (!name) return { id: null, error: 'Blank staff name.' };

  const alias = Object.entries(config.nameToUserId || {})
    .find(([key]) => key.toLowerCase() === name.toLowerCase());
  if (alias && /^[0-9]{17,20}$/.test(alias[1])) return { id: alias[1], source: 'alias' };

  // The guild member cache may contain matches for ordinary text names. Never
  // guess if more than one member matches. Discord mentions are preferred.
  const cache = message.guild?.members?.cache;
  const matches = cache ? [...cache.values()].filter((member) =>
    [member.user?.username, member.user?.globalName, member.displayName]
      .filter(Boolean).some((value) => value.toLowerCase() === name.toLowerCase())) : [];
  if (matches.length === 1) return { id: matches[0].id, source: 'exact-name' };
  if (matches.length > 1) return { id: null, error: `Ambiguous staff name: ${raw}` };
  return { id: null, error: `Cannot resolve ${raw}; use a real Discord @mention or nameToUserId.` };
}

async function resolveParticipants(parsed, message, config) {
  const issues = [...parsed.issues];
  const host = await resolveUser(parsed.guideRaw, message, config);
  if (!host.id) issues.push(host.error);
  const coHostIds = [];
  for (const raw of namesFromRaw(parsed.coHostsRaw)) {
    const coHost = await resolveUser(raw, message, config);
    if (!coHost.id) issues.push(coHost.error);
    else if (!coHostIds.includes(coHost.id)) coHostIds.push(coHost.id);
  }
  if (host.id && coHostIds.includes(host.id)) issues.push('Guide cannot also be a Co-Host.');
  return { hostId: host.id, coHostIds, issues };
}

function approvalConfig(options = {}) {
  const config = { ...DEFAULT_CONFIG, ...options };
  // Preserve old callers that provided seniorRoleId, unless they supply
  // the newer explicit settings.
  if (options.seniorRoleId !== undefined) {
    config.minimumApprovalRoleId = options.minimumApprovalRoleId ?? options.seniorRoleId;
    config.minimumSelfApprovalRoleId = options.minimumSelfApprovalRoleId ?? options.seniorRoleId;
  }
  config.approvalEmojis = [...config.approvalEmojis].map(String);
  return config;
}

function hasRoleOrHigher(member, requiredId) {
  if (!member?.roles?.cache || !requiredId) return false;
  if (member.roles.cache.has(requiredId)) return true;
  const required = member.guild?.roles?.cache?.get(requiredId);
  const highest = member.roles.highest;
  if (!required || !highest) return false;
  // Discord resolves ties in position with role ID ordering.
  return typeof highest.comparePositionTo === 'function'
    ? highest.comparePositionTo(required) >= 0
    : highest.position >= required.position;
}

async function canApprove(message, user, config) {
  if (!user?.id || user.bot || !message?.guild || message.author?.bot) return false;
  const self = user.id === message.author?.id;
  if (self && !config.allowAuthorToApproveOwnLog) return false;
  let member;
  try { member = await message.guild.members.fetch(user.id); }
  catch (_) { return false; }
  if (!hasRoleOrHigher(member, config.minimumApprovalRoleId)) return false;
  return !self || hasRoleOrHigher(member, config.minimumSelfApprovalRoleId);
}

function ensureLogObject(db) {
  db.staff ||= {};
  db.guideExpeditions ||= {};
  db.sarRescues ||= {};
  return db;
}

// A permanent cutover boundary makes all older, newly discovered messages
// historical, even when somebody adds a verification reaction months later.
function initializeCutover(logs, now = new Date(), preservePending = false) {
  ensureLogObject(logs);
  logs.guideListener ||= {};
  if (!logs.guideListener.historicalCutoffAt) {
    logs.guideListener.historicalCutoffAt = now.toISOString();
    if (preservePending) {
      // Pending entries already seen by the PREVIOUS live listener are not
      // silently reclassified as historical during an upgrade.
      for (const entry of Object.values(logs.guideExpeditions)) {
        if (['pending', 'needs_review'].includes(entry?.status)) {
          entry.paymentEligibility ||= 'live';
        }
      }
    }
  }
  return logs.guideListener.historicalCutoffAt;
}

function classificationForMessage(message, logs) {
  const stored = logs.guideExpeditions[message.id];
  if (stored?.paymentEligibility) return stored.paymentEligibility;
  const cutoff = Date.parse(logs.guideListener?.historicalCutoffAt || '');
  const created = message.createdTimestamp || message.createdAt?.getTime?.() || 0;
  return created && Number.isFinite(cutoff) && created < cutoff ? 'historical' : 'live';
}

function identityKey(name, message, config) {
  const token = String(name || '').trim().replace(/^[`*_]+|[`*_]+$/g, '');
  const id = getSnowflake(token);
  if (id) return `id:${id}`;
  const lower = token.replace(/^@/, '').toLowerCase();
  const alias = Object.entries(config.nameToUserId || {})
    .find(([key]) => key.toLowerCase() === lower);
  if (alias) return `id:${alias[1]}`;
  const members = message.guild?.members?.cache;
  const matched = members ? [...members.values()].filter((member) =>
    [member.user?.username, member.user?.globalName, member.displayName]
      .some((v) => v && v.toLowerCase() === lower)) : [];
  if (matched.length === 1) return `id:${matched[0].id}`;
  return `name:${lower}`;
}

function parseAttendees(parsed, message, config, hostId, coHostIds) {
  const inclusive = parseInclusiveClimbers(parsed.climbersRaw, hostId, coHostIds);
  if (inclusive) return inclusive;
  const raw = String(parsed.verifiedClimbersRaw || '').trim();
  if (!raw || /^(?:n\/?a|none|unknown|see (?:attached|screenshot|image)|\[.*\])$/i.test(raw)) {
    return { verifiedClimberCount: null, eligibleAttendeeCount: null,
      eligibleAttendees: [], attendeeCountStatus: 'missing', attendeeCountNotes: 'No identifiable attendee roster.' };
  }
  if (/^\d+$/.test(raw)) {
    return { verifiedClimberCount: Number(raw), eligibleAttendeeCount: null,
      eligibleAttendees: [], attendeeCountStatus: 'needs_review',
      attendeeCountNotes: 'Only a total was given; host/co-host cannot reliably be excluded.' };
  }
  const names = namesFromRaw(raw).filter((n) => !/^(?:n\/?a|none|unknown)$/i.test(n));
  if (!names.length) {
    return { verifiedClimberCount: null, eligibleAttendeeCount: null,
      eligibleAttendees: [], attendeeCountStatus: 'missing', attendeeCountNotes: 'No readable attendee names.' };
  }
  const blocked = new Set([`id:${hostId}`, ...coHostIds.map((id) => `id:${id}`)]);
  const people = new Map();
  for (const rawName of names) {
    const key = identityKey(rawName, message, config);
    if (!people.has(key)) people.set(key, rawName);
  }
  const attendees = [...people.entries()].filter(([key]) => !blocked.has(key));
  // Names may be plain Roblox names and not resolvable to Discord IDs.
  // Keep legacy roster evidence auditable; an inclusive numeric count is required for automatic bonuses.
  return { verifiedClimberCount: people.size, eligibleAttendeeCount: attendees.length,
    eligibleAttendees: attendees.map(([key, name]) => ({ key, name })),
    attendeeCountStatus: 'parsed_unverified',
    attendeeCountNotes: 'Extracted from reported roster; confirm before paying attendee bonuses.' };
}


// ==========================================
// LIVE S&R LOG SUPPORT (NO HISTORICAL SCRAPE)
// ==========================================

const SAR_ROBUX = Object.freeze({ heal: 3, guide: 10, supply: 1 });
const SAR_EMPTY = /^(?:n\/?a|none|no|nil|0|-)$/i;

function sarLine(raw) {
  return String(raw || '').replace(/\*\*/g, '').trim().replace(/^[-•]\s*/, '');
}

function sarNames(raw) {
  const value = sarLine(raw);
  if (!value || SAR_EMPTY.test(value)) return [];
  const parts = value.split(/\s*(?:[,;]|\s+&\s+|\s+and\s+)\s*/i)
    .map((item) => item.trim()).filter(Boolean);
  // The form's example "Player 3 & 4" means Player 3 and Player 4.
  // We intentionally expand this shorthand ONLY for the word "Player";
  // arbitrary Roblox names are never guessed from an isolated digit.
  const expanded = [];
  for (const part of parts) {
    if (/^\d+$/.test(part) && /^Player\s*\d+$/i.test(expanded.at(-1) || '')) {
      expanded.push(`${expanded.at(-1).replace(/\d+$/, '')}${part}`);
    } else {
      expanded.push(part);
    }
  }
  return expanded.filter((part) => !SAR_EMPTY.test(part));
}

function sarIdentity(name) {
  // Names used in S&R reports are often Roblox names, not Discord mentions.
  // Treat spelling case-insensitively, including "Player1" vs "Player 1".
  return sarLine(name).replace(/^@/, '').replace(/[\s`*_]/g, '').toLowerCase();
}

function parseSarLog(content) {
  const lines = String(content || '').split(/\r?\n/).map(sarLine);
  const get = (pattern) => {
    for (const line of lines) {
      const found = line.match(pattern);
      if (found) return found[1].trim();
    }
    return '';
  };
  const onDutyRaw = get(/^On[\s-]*Duty\s+S\s*&\s*R\s*:\s*(.*)$/i);
  const coSarRaw = get(/^Co[\s-]*S\s*&\s*R\s*:\s*(.*)$/i);
  const activeGuideRaw = get(/^Active\s+Guide\s*:\s*(.*)$/i);
  const dateTimeRaw = get(/^Date\s*(?:\/|&|and)\s*Time\s*:\s*(.*)$/i);
  const place = get(/^Place\s+of\s+Operation\s*:\s*(.*)$/i);
  const attendeeRaw = get(/^Verified\s+Rescued\s+Attendees\s*(?:\(\s*n\s*\))?\s*:\s*(.*)$/i);
  const deathCountRaw = get(/^Death\s+Counts?\s*(?:\([^)]*\))?\s*:\s*(.*)$/i);
  const deathsRaw = get(/^Deaths\s*:\s*(.*)$/i);
  const otherCasualtiesRaw = get(/^Other\s+types\s+of\s+casualties\s+not\s+mentioned\s*(?:\([^)]*\))?\s*:\s*(.*)$/i);
  const notes = get(/^Special\s+Notes\s*:\s*(.*)$/i);

  const types = {
    heal: get(/^(?:Hea(?:l)?th[\s-]*Loss\s*\/\s*Injury|Heal)\s*:\s*(.*)$/i),
    guide: get(/^Lost\s*:\s*(.*)$/i),
    supply: get(/^Hunger\s*\/\s*Energy\s*\/\s*Thirst\s+loss\s*:\s*(.*)$/i),
  };

  // Reject unrelated chat messages even if they are posted in the S&R channel.
  const recognized = lines.some((line) =>
    /^(?:On[\s-]*Duty\s+S\s*&\s*R|Co[\s-]*S\s*&\s*R|Verified\s+Rescued\s+Attendees\s*\(?n?\)?|Hea(?:l)?th[\s-]*Loss\s*\/\s*Injury|Lost|Hunger\s*\/\s*Energy\s*\/\s*Thirst\s+loss)\s*:/i.test(line));
  if (!recognized) return null;

  const issues = [];
  if (!onDutyRaw || SAR_EMPTY.test(onDutyRaw)) issues.push('Missing On-Duty S&R.');
  const eventDate = parseEventDate(dateTimeRaw);
  if (!eventDate) issues.push('Missing or invalid Date/Time.');
  if (!place || SAR_EMPTY.test(place)) issues.push('Missing Place of Operation.');

  const attendeeCount = /^\d+$/.test(attendeeRaw) ? Number(attendeeRaw) : null;
  if (attendeeCount === null || !Number.isSafeInteger(attendeeCount)) {
    issues.push('Verified rescued Attendees(n) must be a non-negative integer.');
  }

  const byType = { heal: [], guide: [], supply: [] };
  const recipients = new Map();
  for (const kind of Object.keys(SAR_ROBUX)) {
    const seenInType = new Set();
    for (const name of sarNames(types[kind])) {
      const key = sarIdentity(name);
      if (!key || seenInType.has(key)) continue;
      seenInType.add(key);
      byType[kind].push(name);
      const existing = recipients.get(key) || {
        key, name, types: [], highestType: null, robux: 0,
      };
      existing.types.push(kind);
      if (SAR_ROBUX[kind] > existing.robux) {
        existing.highestType = kind;
        existing.robux = SAR_ROBUX[kind];
      }
      recipients.set(key, existing);
    }
  }

  const rescuedPlayers = [...recipients.values()];
  if (Number.isSafeInteger(attendeeCount) && rescuedPlayers.length !== attendeeCount) {
    issues.push(`Verified count (${attendeeCount}) differs from unique named recipients (${rescuedPlayers.length}).`);
  }
  const timeMatch = dateTimeRaw.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  return {
    onDutyRaw, coSarRaw, activeGuideRaw, dateTimeRaw, date: eventDate,
    time: timeMatch ? `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}` : null,
    place, attendeeRaw, attendeeCount, deathCountRaw,
    deathCount: /^\d+$/.test(deathCountRaw) ? Number(deathCountRaw) : null,
    deathsRaw,
    otherCasualtiesRaw, notes, byType, recipients: rescuedPlayers,
    totalRobux: rescuedPlayers.reduce((total, person) => total + person.robux, 0),
    issues,
  };
}

function makeSarEntry(message, parsed) {
  return {
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    messageUrl: messageLink(message),
    postedBy: message.author?.id || null,
    postedAt: message.createdAt?.toISOString?.() || new Date().toISOString(),
    contentHash: hashContent(message.content),
    status: 'pending',
    date: parsed.date,
    time: parsed.time,
    dateTimeRaw: parsed.dateTimeRaw,
    place: parsed.place,
    onDutyRaw: parsed.onDutyRaw,
    coSarRaw: parsed.coSarRaw,
    activeGuideRaw: parsed.activeGuideRaw,
    onDutyId: null,
    coSarIds: [],
    attendeeCount: parsed.attendeeCount,
    byType: parsed.byType,
    recipients: parsed.recipients,
    totalRobux: parsed.totalRobux,
    deathCountRaw: parsed.deathCountRaw,
    deathCount: parsed.deathCount,
    deathsRaw: parsed.deathsRaw,
    otherCasualtiesRaw: parsed.otherCasualtiesRaw,
    notes: parsed.notes,
    parseIssues: [...parsed.issues],
    approvedBy: null,
    approvedAt: null,
    paymentStatus: 'unpaid',
    editedAfterApproval: false,
    deletedAfterApproval: false,
  };
}

function updateSarCountersAndPayments(logs, payments, config, now = new Date()) {
  ensureLogObject(logs);
  logs.sarRescues ||= {};
  payments.staff ||= {};
  const today = localDate(now, config.timezone);
  const context = counterContext(loadJson('weeklyStaffReports.json', () => ({ weeks: {} }), config.dataDir), now);
  const thisWeek = context.currentWeek;
  const thisMonth = today.slice(0, 7);
  const stats = new Map();

  function get(id) {
    if (!stats.has(id)) stats.set(id, {
      rescues: { week: 0, month: 0, allTime: 0 },
      byType: { heal: 0, guide: 0, supply: 0 },
      robuxByWeek: {}, unpaidByWeek: {}, allTimeRobux: 0,
    });
    return stats.get(id);
  }

  for (const entry of Object.values(logs.sarRescues)) {
    if (entry?.status !== 'approved' || !entry.onDutyId || !entry.date) continue;
    const week = entryWeek(entry, context);
    const month = entry.date.slice(0, 7);
    // Only the On-Duty S&R is credited. Co-S&R is recorded but NOT paid;
    // a co-S&R payout/split policy has not been provided.
    const data = get(entry.onDutyId);
    const count = entry.recipients?.length || 0;
    data.rescues.allTime += count;
    if (week === thisWeek) data.rescues.week += count;
    if (month === thisMonth) data.rescues.month += count;
    for (const kind of Object.keys(SAR_ROBUX)) {
      data.byType[kind] += entry.byType?.[kind]?.length || 0;
    }
    const value = Number(entry.totalRobux) || 0;
    data.allTimeRobux += value;
    data.robuxByWeek[week] = (data.robuxByWeek[week] || 0) + value;
    if (entry.paymentStatus === 'unpaid') {
      data.unpaidByWeek[week] = (data.unpaidByWeek[week] || 0) + value;
    }
  }

  const ids = new Set([
    ...stats.keys(),
    ...Object.entries(logs.staff).filter(([, data]) => data?.sar?.listenerManaged).map(([id]) => id),
    ...Object.entries(payments.staff).filter(([, data]) => data?.sarListener).map(([id]) => id),
  ]);
  for (const id of ids) {
    const calculated = get(id);
    logs.staff[id] ||= {};
    const sar = logs.staff[id].sar ||= {};
    sar.rescues = calculated.rescues;
    sar.byType = calculated.byType;
    // One S&R quota point per uniquely rescued attendee. This matches
    // the weekly quota report and the existing 1-rescue weekly target.
    sar.weeklyPoints = calculated.rescues.week;
    sar.listenerManaged = true;
    sar.period = { weekStart: thisWeek, month: thisMonth };
    // Do not invent weekly quota points or overwrite manually recorded warnings.
    sar.warnings ??= 0;

    payments.staff[id] ||= {};
    const payment = payments.staff[id];
    const previous = Number(payment.sarListener?.currentWeekContribution || 0);
    const current = calculated.unpaidByWeek[thisWeek] || 0;
    payment.currentWeekDue = Number(
      ((Number(payment.currentWeekDue) || 0) - previous + current).toFixed(2)
    );
    payment.robuxPaid ??= 0;
    payment.sarListener = {
      currentWeekContribution: current,
      baseRobuxAllTime: calculated.allTimeRobux,
      baseRobuxByWeek: calculated.robuxByWeek,
      unpaidBaseRobuxByWeek: calculated.unpaidByWeek,
      period: { weekStart: thisWeek, month: thisMonth },
    };
  }
}

function approvedEntry(message, parsed, participants, approvedBy, config, paymentEligibility, source) {
  const entry = makePending(message, parsed);
  const attendee = parseAttendees(parsed, message, config,
    participants.hostId, participants.coHostIds);
  Object.assign(entry, attendee);
  entry.status = 'approved';
  entry.guideId = participants.hostId;
  entry.coHostIds = participants.coHostIds;
  entry.approvedBy = approvedBy;
  entry.approvedAt = new Date().toISOString();
  entry.verificationSource = source;
  entry.paymentEligibility = paymentEligibility;
  entry.guideHostPoints = config.guideHostPoints;
  entry.guideCoHostPoints = config.guideCoHostPoints;
  entry.baseHostRobux = paymentEligibility === 'historical' ? 0 : config.guideHostBaseRobux;
  entry.baseCoHostRobux = paymentEligibility === 'historical' ? 0 : config.guideCoHostBaseRobux;
  entry.attendeeBonusStatus = paymentEligibility === 'historical' ? 'not_payable_historical' : 'not_calculated';
  // No payout entries (even with zero amounts) for historical imports.
  entry.basePayments = paymentEligibility === 'historical' ? [] : [
    { userId: entry.guideId, role: 'host', robux: config.guideHostBaseRobux, status: 'unpaid' },
    ...entry.coHostIds.map((id) => ({ userId: id, role: 'cohost',
      robux: config.guideCoHostBaseRobux, status: 'unpaid' })),
  ];
  return entry;
}

function updateCountersAndPayments(logs, payments, config, now = new Date()) {
  // Approved expedition ledger is the source of truth. Rebuilding is idempotent.
  ensureLogObject(logs);
  allocateGuideBonuses(logs.guideExpeditions, config);
  payments.staff ||= {};
  const today = localDate(now, config.timezone);
  const context = counterContext(loadJson('weeklyStaffReports.json', () => ({ weeks: {} }), config.dataDir), now);
  const currentWeek = context.currentWeek;
  const currentMonth = today.slice(0, 7);
  const stats = new Map();

  function person(id) {
    if (!stats.has(id)) stats.set(id, {
      hosted: { week: 0, month: 0, allTime: 0 },
      coHosted: { week: 0, month: 0, allTime: 0 },
      guideBaseByWeek: {}, guideBaseByMonth: {}, unpaidBaseByWeek: {}, allTimeBase: 0,
      bonusByWeek: {}, bonusByMonth: {}, unpaidBonusByWeek: {}, allTimeBonus: 0, bonusCountByMonth: {},
    });
    return stats.get(id);
  }

  for (const expedition of Object.values(logs.guideExpeditions)) {
    if (expedition.status !== 'approved' || !expedition.guideId) continue;
    const historical = expedition.paymentEligibility === 'historical' ||
      expedition.historicalImport === true;
    // A historical expedition can have NO event date. It still counts toward
    // all-time hosting/cohosting, but never weekly/monthly quota or payment.
    if (!historical && !expedition.date) continue;
    const w = historical ? null : entryWeek(expedition, context);
    const m = historical ? null : expedition.date.slice(0, 7);
    const credit = (id, key, pointsRobux, payoutRole) => {
      const s = person(id);
      s[key].allTime += 1;
      if (historical) return; // No current-week/month credit or Robux for history.
      if (w === currentWeek) s[key].week += 1;
      if (m === currentMonth) s[key].month += 1;
      s.guideBaseByWeek[w] = (s.guideBaseByWeek[w] || 0) + pointsRobux;
      s.guideBaseByMonth[m] = (s.guideBaseByMonth[m] || 0) + pointsRobux;
      s.allTimeBase += pointsRobux;
      // A future /staffpayments command can mark entries "paid" or "cleared"
      // without deleting the source log; they will not be credited again.
      const payout = expedition.basePayments?.find((item) =>
        item.userId === id && item.role === payoutRole);
      if (pointsRobux > 0 && (!payout || payout.status === 'unpaid')) {
        s.unpaidBaseByWeek[w] = (s.unpaidBaseByWeek[w] || 0) + pointsRobux;
      }
    };
    credit(expedition.guideId, 'hosted',
      expedition.paymentEligibility === 'historical' ? 0 :
        (expedition.basePayments?.find((p) => p.userId === expedition.guideId && p.role === 'host')?.robux
          ?? config.guideHostBaseRobux), 'host');
    for (const id of expedition.coHostIds || []) {
      credit(id, 'coHosted', expedition.paymentEligibility === 'historical' ? 0 :
        (expedition.basePayments?.find((p) => p.userId === id && p.role === 'cohost')?.robux
          ?? config.guideCoHostBaseRobux), 'cohost');
    }
    for (const bonus of bonusItems(expedition)) {
      const s = person(bonus.userId);
      s.bonusByWeek[w] = (s.bonusByWeek[w] || 0) + bonus.robux;
      s.bonusByMonth[bonus.month] = (s.bonusByMonth[bonus.month] || 0) + bonus.robux;
      s.bonusCountByMonth[bonus.month] = (s.bonusCountByMonth[bonus.month] || 0) + 1;
      s.allTimeBonus += bonus.robux;
      if (bonus.status === 'unpaid') s.unpaidBonusByWeek[w] = (s.unpaidBonusByWeek[w] || 0) + bonus.robux;
    }
  }

  // Retain warnings and S&R fields. Only Guide summary fields are rebuilt.
  const updatedIds = new Set([
    ...stats.keys(),
    ...Object.entries(logs.staff).filter(([, v]) => v?.guide?.listenerManaged).map(([id]) => id),
  ]);
  for (const id of updatedIds) {
    const s = stats.get(id) || person(id);
    logs.staff[id] ||= {};
    const guide = logs.staff[id].guide ||= {};
    guide.hosted = s.hosted;
    guide.coHosted = s.coHosted;
    guide.weeklyPoints = Number((s.hosted.week * config.guideHostPoints +
      s.coHosted.week * config.guideCoHostPoints).toFixed(2));
    guide.warnings ??= 0;
    guide.listenerManaged = true;
    guide.period = { weekStart: currentWeek, month: currentMonth };

    payments.staff[id] ||= {};
    const payment = payments.staff[id];
    const oldContribution = Number(payment.guideListener?.currentWeekContribution || 0);
    const newContribution = (s.unpaidBaseByWeek[currentWeek] || 0) + (s.unpaidBonusByWeek[currentWeek] || 0);
    // Subtract our LAST contribution before adding the newly rebuilt one.
    // This avoids duplicate credits on restarts and preserves other payout sources.
    payment.currentWeekDue = Number(((Number(payment.currentWeekDue) || 0) -
      oldContribution + newContribution).toFixed(2));
    payment.robuxPaid ??= 0; // Never mark money as paid here.
    payment.guideListener = {
      currentWeekContribution: newContribution,
      baseRobuxAllTime: s.allTimeBase,
      baseRobuxByWeek: s.guideBaseByWeek,
      baseRobuxByMonth: s.guideBaseByMonth,
      unpaidBaseRobuxByWeek: s.unpaidBaseByWeek,
      period: { weekStart: currentWeek, month: currentMonth },
      attendeeBonus: 'calculated',
      attendeeBonusRobuxAllTime: s.allTimeBonus,
      attendeeBonusRobuxByWeek: s.bonusByWeek,
      attendeeBonusRobuxByMonth: s.bonusByMonth,
      unpaidAttendeeBonusRobuxByWeek: s.unpaidBonusByWeek,
      bonusExpeditionsByMonth: s.bonusCountByMonth,
      totalRobuxAllTime: s.allTimeBase + s.allTimeBonus,
      finalized: false,
    };
  }
}

function persistDerived(logs, config, now) {
  const payments = loadJson('staffpayments.json', emptyPayments, config.dataDir);
  updateCountersAndPayments(logs, payments, config, now);
  updateSarCountersAndPayments(logs, payments, config, now);
  // These are two JSON files, not one atomic transaction. An interrupted write
  // can be repaired by calling refreshStatistics / restarting the bot.
  saveJson('stafflogs.json', logs, config.dataDir);
  saveJson('staffpayments.json', payments, config.dataDir);
}

function inChannelOrThread(message, channelId) {
  return message?.channelId === channelId || message?.channel?.parentId === channelId;
}

function makePending(message, parsed) {
  return {
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    messageUrl: messageLink(message),
    postedBy: message.author?.id || null,
    postedAt: message.createdAt?.toISOString?.() || new Date().toISOString(),
    status: parsed ? 'pending' : 'unrecognized',
    date: parsed?.date || null,
    time: parsed?.time || null,
    dateTimeRaw: parsed?.dateTimeRaw || null,
    mountain: parsed?.mountain || null,
    guideRaw: parsed?.guideRaw || null,
    coHostsRaw: parsed?.coHostsRaw || null,
    verifiedClimbersRaw: parsed?.verifiedClimbersRaw || null,
    climbersRaw: parsed?.climbersRaw || null,
    result: parsed?.result || null,
    verifiedClimberCount: null,
    eligibleAttendeeCount: null,
    eligibleAttendees: [],
    attendeeCountStatus: 'not_parsed',
    parseIssues: parsed?.issues || [],
    contentHash: hashContent(message.content),
    guideId: null,
    coHostIds: [],
    approvedBy: null,
    approvedAt: null,
    editedAfterApproval: false,
    deletedAfterApproval: false,
  };
}

// Shared validation and ledger update for a verified live reaction or an
// explicit offline recovery. The caller is responsible for permission checks
// and persisting only after this function returns.
// Do not pay a subsequently verified Discord log twice when an HR has
// already manually entered that same staff member's timed operation.
function flagManualDuplicate(entry, entries, department, config) {
  const duplicate = findMatchingEvent(entries, entry, department, { manualOnly: true, timezone: config.timezone });
  if (!duplicate) return false;
  entry.status = 'needs_review';
  entry.approvedBy = null;
  entry.approvedAt = null;
  entry.manualDuplicateId = duplicate.messageId;
  entry.parseIssues.push('Possible duplicate of manual log ' + duplicate.messageId +
    '; remove the manual correction before approving this log if it is the same operation.');
  return true;
}

async function applyVerifiedLog(message, reviewerId, logs, config, source) {
  if (inChannelOrThread(message, config.sarChannelId)) {
    // An S&R log MUST have been captured via messageCreate after cutover.
    // This blocks older messages that receive a fresh reaction later.
    const existing = logs.sarRescues[message.id];
    if (!existing || ['approved', 'deleted', 'removed'].includes(existing.status)) return;
    const parsed = parseSarLog(message.content);
    if (!parsed) return;
    const entry = makeSarEntry(message, parsed);
    const onDuty = await resolveUser(parsed.onDutyRaw, message, config);
    if (!onDuty.id) entry.parseIssues.push(onDuty.error);
    else entry.onDutyId = onDuty.id;

    for (const raw of sarNames(parsed.coSarRaw)) {
      const coSar = await resolveUser(raw, message, config);
      if (!coSar.id) entry.parseIssues.push(coSar.error);
      else if (!entry.coSarIds.includes(coSar.id)) entry.coSarIds.push(coSar.id);
    }
    if (entry.onDutyId && entry.coSarIds.includes(entry.onDutyId)) {
      entry.parseIssues.push('On-Duty S&R cannot also be Co-S&R.');
    }
    if (entry.parseIssues.length) {
      entry.status = 'needs_review';
      logs.sarRescues[message.id] = entry;
      return entry;
    }
    entry.status = 'approved';
    entry.approvedBy = reviewerId;
    entry.approvedAt = new Date().toISOString();
    entry.verificationSource = source;
    flagManualDuplicate(entry, logs.sarRescues, 'sar', config);
    logs.sarRescues[message.id] = entry;
    return entry;
  }

  if (!inChannelOrThread(message, config.guideChannelId)) return;
  if (['approved', 'deleted', 'removed'].includes(logs.guideExpeditions[message.id]?.status)) return;
  const eligibility = classificationForMessage(message, logs);
  const parsed = eligibility === 'historical'
    ? parseHistoricalGuideLog(message.content) : parseGuideLog(message.content);
  if (!parsed) return;
  const participants = await resolveParticipants(parsed, message, config);
  const entry = makePending(message, parsed);
  entry.parseIssues = participants.issues;
  if (participants.issues.length) {
    entry.status = 'needs_review';
    entry.paymentEligibility = eligibility;
    logs.guideExpeditions[message.id] = entry;
    return entry;
  }

  const approved = approvedEntry(message, parsed, participants, reviewerId, config,
    eligibility, source);
  flagManualDuplicate(approved, logs.guideExpeditions, 'guide', config);
  logs.guideExpeditions[message.id] = approved;
  return approved;
}

function startStaffLogListener(client, options = {}) {
  if (!client || typeof client.on !== 'function') throw Error('Pass a discord.js Client.');
  const config = approvalConfig(options);
  fs.mkdirSync(config.dataDir, { recursive: true });
  // Create files if missing. Never overwrite existing records at startup.
  for (const [file, fallback] of [['stafflogs.json', emptyLogs], ['staffpayments.json', emptyPayments]]) {
    if (!fs.existsSync(path.join(config.dataDir, file))) {
      saveJson(file, fallback(), config.dataDir);
    }
  }

  function refreshStatistics(now = new Date()) {
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    persistDerived(logs, config, now);
  }
  // Freeze the historical/live boundary on the first startup. Never move it
  // forward during subsequent restarts. No messages will be sent.
  const initialLogs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
  initializeCutover(initialLogs, new Date(), true);
  // Permanent S&R cutover. Only messageCreate events seen after this timestamp
  // are stored. Existing channel history is never fetched or scanned.
  initialLogs.sarListener ||= {};
  initialLogs.sarListener.startedAt ||= new Date().toISOString();
  persistDerived(initialLogs, config);


  async function onMessageCreate(message) {
    if (!message?.guildId || message.author?.bot) return;
    if (inChannelOrThread(message, config.sarChannelId)) {
      const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
      const cutoff = Date.parse(logs.sarListener?.startedAt || '');
      const created = message.createdTimestamp || message.createdAt?.getTime?.() || 0;
      if (!created || !Number.isFinite(cutoff) || created < cutoff) return;
      if (logs.sarRescues[message.id]) return;
      const parsed = parseSarLog(message.content);
      if (!parsed) return;
      logs.sarRescues[message.id] = makeSarEntry(message, parsed);
      saveJson('stafflogs.json', logs, config.dataDir);
      return;
    }
    if (!inChannelOrThread(message, config.guideChannelId)) return;
    const parsed = parseGuideLog(message.content);
    if (!parsed) return;
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    const existing = logs.guideExpeditions[message.id];
    // A previously processed message is never re-created, including revoked logs.
    if (existing) return;
    const pending = makePending(message, parsed);
    pending.paymentEligibility = classificationForMessage(message, logs);
    logs.guideExpeditions[message.id] = pending;
    saveJson('stafflogs.json', logs, config.dataDir);
  }

  async function onReactionAdd(reaction, user) {
    if (user?.bot) return;
    const emoji = String(reaction?.emoji?.id || reaction?.emoji?.name || '');
    if (!config.approvalEmojis.includes(emoji)) return;
    if (reaction.partial) {
      try { await reaction.fetch(); } catch (err) {
        console.error('[staffLogListener] Could not fetch reaction:', err);
        return;
      }
    }
    const candidate = reaction.message;
    if (!candidate || (!inChannelOrThread(candidate, config.guideChannelId) &&
      !inChannelOrThread(candidate, config.sarChannelId))) return;
    let message;
    try { message = typeof candidate.fetch === 'function' ? await candidate.fetch() : candidate; }
    catch (err) {
      console.error('[staffLogListener] Could not fetch staff log:', err);
      return;
    }
    if (!message.guild || !message.guildId || message.author?.bot) return;
    if (!(await canApprove(message, user, config))) return;
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    const entry = await applyVerifiedLog(message, user.id, logs, config, 'live_reaction');
    if (!entry) return;
    if (entry.status === 'approved') persistDerived(logs, config);
    else {
      saveJson('stafflogs.json', logs, config.dataDir);
      console.warn('[staffLogListener] Log ' + message.id + ' needs review: ' + entry.parseIssues.join(' '));
    }
  }

  async function onMessageUpdate(_oldMessage, newMessage) {
    if (inChannelOrThread(newMessage, config.sarChannelId)) {
      let message = newMessage;
      if (message.partial) {
        try { message = await message.fetch(); } catch (_) { return; }
      }
      const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
      const previous = logs.sarRescues[message.id];
      if (!previous || ['deleted', 'removed'].includes(previous.status)) return;
      if (previous.status === 'approved') {
        if (hashContent(message.content) === previous.contentHash) return;
        previous.editedAfterApproval = true;
        previous.lastEditedAt = new Date().toISOString();
      } else {
        const parsed = parseSarLog(message.content);
        logs.sarRescues[message.id] = parsed ? makeSarEntry(message, parsed) :
          { ...previous, status: 'unrecognized', contentHash: hashContent(message.content) };
      }
      saveJson('stafflogs.json', logs, config.dataDir);
      return;
    }
    if (!inChannelOrThread(newMessage, config.guideChannelId)) return;
    let message = newMessage;
    if (message.partial) {
      try { message = await message.fetch(); } catch (_) { return; }
    }
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    const previous = logs.guideExpeditions[message.id];
    if (!previous || previous.status === 'removed') return;
    if (previous.status === 'approved') {
      if (hashContent(message.content) !== previous.contentHash) {
        previous.editedAfterApproval = true;
        previous.lastEditedAt = new Date().toISOString();
      } else return;
    } else {
      const eligibility = previous.paymentEligibility || classificationForMessage(message, logs);
      const parsed = eligibility === 'historical'
        ? parseHistoricalGuideLog(message.content) : parseGuideLog(message.content);
      if (parsed) {
        const pending = makePending(message, parsed);
        pending.paymentEligibility = eligibility;
        pending.historicalImport = previous.historicalImport || false;
        logs.guideExpeditions[message.id] = pending;
      }
      else logs.guideExpeditions[message.id] = { ...previous, status: 'unrecognized' };
    }
    saveJson('stafflogs.json', logs, config.dataDir);
  }

  async function onMessageDelete(message) {
    if (inChannelOrThread(message, config.sarChannelId)) {
      const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
      const entry = logs.sarRescues[message.id];
      if (!entry || entry.status === 'removed') return;
      if (entry.status === 'approved') entry.deletedAfterApproval = true;
      else entry.status = 'deleted';
      entry.deletedAt = new Date().toISOString();
      saveJson('stafflogs.json', logs, config.dataDir);
      return;
    }
    if (!inChannelOrThread(message, config.guideChannelId)) return;
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    const entry = logs.guideExpeditions[message.id];
    if (!entry || entry.status === 'removed') return;
    if (entry.status === 'approved') entry.deletedAfterApproval = true;
    else entry.status = 'deleted';
    entry.deletedAt = new Date().toISOString();
    saveJson('stafflogs.json', logs, config.dataDir);
  }

  // Senior corrections use this same write queue as message/reaction handlers.
  // Records are retained as removed for audit; both departments' derived
  // statistics and unpaid balances are immediately recalculated.
  async function revokeLog({ department, messageId, actorId, reason }) {
    if (!['guide', 'sar'].includes(department)) throw Error('Invalid department.');
    if (!/^\d{17,20}$/.test(String(actorId))) throw Error('Invalid editor ID.');
    const explanation = String(reason || '').trim();
    if (!explanation || explanation.length > 300) {
      throw Error('A removal reason between 1 and 300 characters is required.');
    }
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    const entries = department === 'guide' ? logs.guideExpeditions : logs.sarRescues;
    const entry = entries?.[messageId];
    if (!entry || entry.status !== 'approved') throw Error('Log no longer exists or is not approved.');
    if (department === 'guide' && entry.paymentEligibility !== 'live') {
      throw Error('Historical Guide imports cannot be removed through weekly reports.');
    }
    entry.status = 'removed';
    entry.removedAt = new Date().toISOString();
    entry.removedBy = actorId;
    entry.removalReason = explanation;
    persistDerived(logs, config);
    return { ...entry };
  }

  // Both preview and commit validate the archived roster and period.
  // The commit shares the live listener's queue and never writes an
  // independent payment adjustment that could be counted twice.
  function prepareManualLog(input) {
    const reportState = loadJson('weeklyStaffReports.json', () => ({ weeks: {} }), config.dataDir);
    const week = reportState.weeks?.[input.weekKey];
    if (!week || !week.posts?.[input.department]?.messageId) throw Error('Selected weekly report is unavailable.');
    const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
    const entry = buildManualEntry({ ...input, week, config, sarRates: SAR_ROBUX });
    const entries = input.department === 'guide' ? logs.guideExpeditions : logs.sarRescues;
    if (entries[entry.messageId]) throw Error('This manual submission was already recorded.');
    const duplicate = findMatchingEvent(entries, entry, input.department, { timezone: config.timezone });
    if (duplicate) throw Error('An approved log already exists for this staff member and event minute: ' + duplicate.messageId);
    return { logs, entries, entry };
  }

  function previewManualLog(input) {
    const { logs, entries, entry } = prepareManualLog(input);
    entries[entry.messageId] = entry;
    if (input.department === 'guide') allocateGuideBonuses(logs.guideExpeditions, config);
    return entry;
  }

  function addManualLog(input) {
    const { logs, entries, entry } = prepareManualLog(input);
    entries[entry.messageId] = entry;
    persistDerived(logs, config);
    return entry;
  }

  function safe(handler) {
    return (...args) => Promise.resolve().then(() => handler(...args)).catch((err) =>
      console.error('[staffLogListener]', err));
  }
  let pendingOperation = Promise.resolve();
  const serial = (handler) => (...args) => {
    const operation = pendingOperation.then(() => handler(...args));
    pendingOperation = operation.catch(() => {});
    return operation;
  };
  const handlers = {
    onMessageCreate: serial(onMessageCreate),
    onReactionAdd: serial(onReactionAdd),
    onMessageUpdate: serial(onMessageUpdate),
    onMessageDelete: serial(onMessageDelete),
  };
  client.on('messageCreate', safe(handlers.onMessageCreate));
  client.on('messageReactionAdd', safe(handlers.onReactionAdd));
  client.on('messageUpdate', safe(handlers.onMessageUpdate));
  client.on('messageDelete', safe(handlers.onMessageDelete));

  return { ...handlers, refreshStatistics, refreshStatisticsQueued: serial(refreshStatistics),
    revokeLog: serial(revokeLog), previewManualLog, addManualLog: serial(addManualLog),
    withLedgerLock: serial(async action => action()), config };
}


// Read reaction users from Discord, not from an incomplete cache. A historical
// log only qualifies if the configured emoji was added by an authorized reviewer.
async function findAuthorizedVerifier(message, config) {
  for (const reaction of message.reactions?.cache?.values?.() || []) {
    const emoji = String(reaction.emoji?.id || reaction.emoji?.name || '');
    if (!config.approvalEmojis.includes(emoji)) continue;
    let after;
    while (true) {
      const users = await reaction.users.fetch({ limit: 100, ...(after ? { after } : {}) });
      if (!users.size) break;
      for (const user of users.values()) {
        if (await canApprove(message, user, config)) return user.id;
      }
      if (users.size < 100) break;
      const next = [...users.keys()].reduce((smallest, id) => BigInt(id) > BigInt(smallest) ? id : smallest);
      if (after && BigInt(next) <= BigInt(after)) throw Error('Reaction pagination stalled.');
      after = next;
    }
  }
  return null;
}

async function* historyMessages(channel) {
  if (!channel.messages?.fetch) throw new Error(`Cannot read messages in ${channel.id}`);
  let before;
  while (true) {
    const page = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}), cache: false });
    if (!page.size) break;
    for (const msg of page.values()) yield msg;
    // Discord returns newest first; use the oldest ID as cursor.
    before = [...page.keys()].reduce((smallest, id) =>
      BigInt(id) < BigInt(smallest) ? id : smallest);
    if (page.size < 100) break;
  }
}

async function guideHistoryChannels(channel, { includePrivateThreads = false } = {}) {
  const found = new Map([[channel.id, channel]]);
  if (!channel.threads) return [...found.values()];
  const active = await channel.threads.fetchActive();
  for (const thread of active.threads.values()) found.set(thread.id, thread);
  for (const type of includePrivateThreads ? ['public', 'private'] : ['public']) {
    let before;
    while (true) {
      const page = await channel.threads.fetchArchived({ type, limit: 100,
        ...(before ? { before } : {}) });
      for (const thread of page.threads.values()) found.set(thread.id, thread);
      if (!page.hasMore || !page.threads.size) break;
      const stamps = [...page.threads.values()].map((thread) => thread.archiveTimestamp).filter(Number.isFinite);
      if (!stamps.length) throw new Error('Archived thread cursor unavailable; cannot guarantee full scan.');
      const oldest = Math.min(...stamps);
      if (before && oldest >= before.getTime()) throw new Error('Archived thread pagination stalled.');
      before = new Date(oldest);
    }
  }
  return [...found.values()];
}

/**
 * Explicit ONE-TIME import; never invoked by the listener or startup.
 * dryRun: true - reads Discord, does not change local data.
 * dryRun: false - writes expedition ledger, quota counters; NEVER Robux.
 * Pending logs without recognized senior approval are imported as pending,
 * not credited. Errors stop import; rerunning is safe (message ID dedupe).
 */
async function backfillGuideHistory(client, options = {}) {
  const config = approvalConfig(options);
  const dryRun = options.dryRun !== false;
  const channel = await client.channels.fetch(config.guideChannelId);
  if (!channel) throw new Error(`Guide channel ${config.guideChannelId} unavailable.`);
  const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
  const result = { scanned: 0, recognized: 0, imported: 0, updated: 0, alreadyPresent: 0,
    approved: 0, needsReview: 0, pending: 0, channels: 0, skippedLive: 0, dryRun };
  // During dry-run, use the same tentative cutoff but never save it.
  initializeCutover(logs, new Date(), false);
  const channels = await guideHistoryChannels(channel, options);
  result.channels = channels.length;
  for (const source of channels) {
    for await (const message of historyMessages(source)) {
      result.scanned++;
      if (message.author?.bot || !message.guildId) continue;
      const parsed = parseHistoricalGuideLog(message.content);
      if (!parsed) continue;
      result.recognized++;
      const existing = logs.guideExpeditions[message.id];
      if (existing) {
        result.alreadyPresent++;
        if (['approved', 'deleted', 'removed'].includes(existing.status)) continue;
      }
      // Re-running the historical importer must never turn a missed live
      // log into a statistics-only record. Use recoverStaffApprovals instead.
      if (classificationForMessage(message, logs) === 'live') {
        result.skippedLive++;
        continue;
      }
      const entry = makePending(message, parsed);
      entry.paymentEligibility = 'historical';
      entry.historicalImport = true;
      const verifier = await findAuthorizedVerifier(message, config);
      if (verifier) {
        const participants = await resolveParticipants(parsed, message, config);
        if (participants.issues.length) {
          entry.status = 'needs_review';
          entry.parseIssues = participants.issues;
          result.needsReview++;
        } else {
          Object.assign(entry, approvedEntry(message, parsed, participants, verifier,
            config, 'historical', 'historical_reaction'));
          entry.historicalImport = true;
          result.approved++;
        }
      } else {
        entry.status = parsed.issues.length ? 'needs_review' : 'pending';
        if (entry.status === 'needs_review') result.needsReview++;
        else result.pending++;
      }
      logs.guideExpeditions[message.id] = entry;
      if (existing) result.updated++;
      else result.imported++;
      // Incrementally checkpoint actual imports. A failed scan can be resumed
      // without duplicates. No payout JSON file is created or credited here.
      if (!dryRun && (result.imported + result.updated) % 100 === 0) saveJson('stafflogs.json', logs, config.dataDir);
    }
  }
  if (!dryRun) persistDerived(logs, config);
  return result;
}

/**
 * Offline reconciliation of existing, uncredited records. No channel history
 * sweep is performed, and historical S&R messages are never imported.
 * Stop the main bot before running this function in apply mode.
 */
async function recoverStaffApprovals(client, options = {}) {
  const config = approvalConfig(options);
  const dryRun = options.dryRun !== false;
  const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
  if (!logs.guideListener?.historicalCutoffAt) {
    throw Error('Existing staff ledger/cutover not found; run the main bot first.');
  }
  const reportState = loadJson('weeklyStaffReports.json', () => ({ weeks: {} }), config.dataDir);
  const result = { dryRun, examined: 0, approved: 0, historical: 0, live: 0,
    noValidReaction: 0, needsReview: 0, unavailable: 0, changed: 0,
    guide: 0, sar: 0, refreshedReports: [], recovered: [], issues: [] };
  const channels = new Map();
  const affected = new Set();
  for (const [department, entries, channelId] of [
    ['guide', logs.guideExpeditions, config.guideChannelId],
    ['sar', logs.sarRescues, config.sarChannelId],
  ]) {
    for (const [id, existing] of Object.entries(entries)) {
      if (!['pending', 'needs_review', 'unrecognized'].includes(existing?.status)) continue;
      result.examined++;
      // No guesses about old messages without a stored channel or content hash.
      if (!existing.channelId || !existing.guildId || !existing.contentHash) {
        result.unavailable++;
        result.issues.push({ department, id, reason: 'Missing stored message metadata.' });
        continue;
      }
      let message;
      try {
        if (!channels.has(existing.channelId)) {
          channels.set(existing.channelId, await client.channels.fetch(existing.channelId));
        }
        const channel = channels.get(existing.channelId);
        if (!channel?.messages?.fetch) throw Error('Channel unavailable.');
        message = await channel.messages.fetch({ message: id, force: true, cache: false });
        if (!message || message.id !== id || message.guildId !== existing.guildId ||
            !message.guild || message.author?.bot || !inChannelOrThread(message, channelId)) {
          throw Error('Message is not in the expected staff channel/guild.');
        }
      } catch (err) {
        result.unavailable++;
        result.issues.push({ department, id, reason: String(err.message || err) });
        continue;
      }
      if (hashContent(message.content) !== existing.contentHash) {
        result.changed++;
        result.issues.push({ department, id, reason: 'Content changed; request a fresh approval reaction.' });
        continue;
      }
      let verifier;
      try { verifier = await findAuthorizedVerifier(message, config); }
      catch (err) {
        result.unavailable++;
        result.issues.push({ department, id, reason: 'Cannot inspect reactions: ' + String(err.message || err) });
        continue;
      }
      if (!verifier) {
        result.noValidReaction++;
        continue;
      }

      const entry = await applyVerifiedLog(message, verifier, logs, config, 'recovered_reaction');
      if (!entry || entry.status !== 'approved') {
        // Preserve the existing ledger rather than changing unresolved records.
        entries[id] = existing;
        result.needsReview++;
        result.issues.push({ department, id, reason: entry?.parseIssues?.join(' ') || 'Unrecognized log.' });
        continue;
      }
      const historical = department === 'guide' && entry.paymentEligibility === 'historical';
      if (historical) {
        entry.historicalImport = existing.historicalImport === true;
        result.historical++;
      } else {
        result.live++;
        for (const [key, week] of Object.entries(reportState.weeks || {})) {
          if (week?.period && isWithin(entry, week.period)) {
            affected.add(key);
            week.needsRefresh = true;
          }
        }
      }
      result.approved++;
      result[department]++;
      result.recovered.push({ department, id, approvedBy: verifier, historical,
        selfApproved: message.author?.id === verifier });
    }
  }
  result.refreshedReports = [...affected];
  if (!dryRun && result.approved) {
    // Flag old reports first. If a later write fails, the next bot startup
    // can safely refresh those reports from whichever ledger is present.
    if (affected.size) saveJson('weeklyStaffReports.json', reportState, config.dataDir);
    persistDerived(logs, config);
  }
  return result;
}

/**
 * Explicit offline migration for already-approved live Guide messages whose
 * inclusive Climbers field was not captured by older versions. Never import
 * history, reapprove logs, trust edited content or reopen settled base pay.
 * Stop the main bot before applying to avoid competing JSON writers.
 */
async function recoverGuideAttendance(client, options = {}) {
  const config = approvalConfig(options);
  const dryRun = options.dryRun !== false;
  const logs = ensureLogObject(loadJson('stafflogs.json', emptyLogs, config.dataDir));
  const summary = { dryRun, examined: 0, recovered: 0, missing: 0, invalid: 0,
    changed: 0, unavailable: 0, settled: 0, recoveredLogs: [], bonusChanges: [] };
  const before = new Map(Object.values(logs.guideExpeditions).map(e =>
    [e.messageId, e.attendeeBonusPayment?.robux || 0]));
  const channels = new Map();
  for (const entry of Object.values(logs.guideExpeditions)) {
    if (!entry || entry.status !== 'approved' || entry.paymentEligibility !== 'live' ||
        entry.historicalImport || entry.manual || entry.attendeeCountStatus === 'verified_inclusive_count') continue;
    summary.examined++;
    const base = entry.basePayments?.find(p => p.role === 'host' && p.userId === entry.guideId);
    if (!base || base.status !== 'unpaid' || entry.attendeeBonusPayment) {
      summary.settled++;
      continue;
    }
    if (!entry.contentHash || !entry.channelId || !entry.guildId || entry.deletedAfterApproval) {
      summary.unavailable++;
      continue;
    }
    if (entry.editedAfterApproval) {
      summary.changed++;
      continue;
    }
    let message;
    try {
      if (!channels.has(entry.channelId)) channels.set(entry.channelId, await client.channels.fetch(entry.channelId));
      const channel = channels.get(entry.channelId);
      message = await channel.messages.fetch({ message: entry.messageId, force: true, cache: false });
      if (!message || message.id !== entry.messageId || message.guildId !== entry.guildId ||
          !inChannelOrThread(message, config.guideChannelId)) throw Error('Wrong message or channel.');
    } catch (error) {
      summary.unavailable++;
      continue;
    }
    if (hashContent(message.content) !== entry.contentHash) {
      summary.changed++;
      continue;
    }
    const parsed = parseGuideLog(message.content);
    if (!parsed?.climbersRaw) {
      summary.missing++;
      continue;
    }
    const count = parseInclusiveClimbers(parsed.climbersRaw, entry.guideId, entry.coHostIds || []);
    if (count?.attendeeCountStatus !== 'verified_inclusive_count') {
      summary.invalid++;
      continue;
    }
    Object.assign(entry, count, { climbersRaw: parsed.climbersRaw, attendanceRecoveredAt: new Date().toISOString() });
    summary.recovered++;
    summary.recoveredLogs.push({ messageId: entry.messageId, guideId: entry.guideId,
      totalClimbers: entry.verifiedClimberCount, eligibleAttendees: entry.eligibleAttendeeCount });
  }
  allocateGuideBonuses(logs.guideExpeditions, config);
  for (const entry of Object.values(logs.guideExpeditions)) {
    const previous = before.get(entry.messageId) || 0;
    const next = entry.attendeeBonusPayment?.robux || 0;
    if (previous !== next) summary.bonusChanges.push({
      messageId: entry.messageId, guideId: entry.guideId, date: entry.date, previous, next,
    });
  }
  if (!dryRun) persistDerived(logs, config);
  return summary;
}

module.exports = {
  startStaffLogListener,
  recoverGuideAttendance,
  recoverStaffApprovals,
  parseGuideLog,
  parseHistoricalGuideLog,
  parseEventDate,
  weekStart,
  updateCountersAndPayments,
  backfillGuideHistory,
  parseAttendees,
  parseSarLog,
  updateSarCountersAndPayments,
};