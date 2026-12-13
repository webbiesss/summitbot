'use strict';

// The only component in this package that WRITES JSON is this inactivity store.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SCHEDULE, localClock, addDays } = require('./weeklySchedule');
const dataDir = process.env.SUMMITBOT_STAFF_DATA_DIR || path.join(__dirname, '..', 'data');
const dbFile = path.join(dataDir, 'staffinactivitynotices.json');

function load() {
  try {
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    if (!db || !Array.isArray(db.notices)) {
      throw new Error('Expected an object with a notices array');
    }
    if (db.permanentExemptions === undefined) db.permanentExemptions = [];
    if (!Array.isArray(db.permanentExemptions)) {
      throw new Error('Expected a permanentExemptions array');
    }
    return db;
  } catch (err) {
    if (err.code === 'ENOENT') return { schemaVersion: 1, notices: [], permanentExemptions: [] };
    throw new Error(`Cannot load staffinactivitynotices.json: ${err.message}`);
  }
}

function save(db) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const tmp = `${dbFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, dbFile);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function checkDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function durationDays(startDate, endDate) {
  return Math.round((Date.parse(`${endDate}T00:00:00Z`) -
    Date.parse(`${startDate}T00:00:00Z`)) / 86400000) + 1;
}

function validateForm(startDate, endDate, reason) {
  const start = String(startDate || '').trim();
  const end = String(endDate || '').trim();
  const cleanReason = String(reason || '').trim();
  if (!checkDate(start) || !checkDate(end)) {
    throw new Error('Enter both dates as YYYY-MM-DD (for example 2026-12-21).');
  }
  if (end < start) throw new Error('The end date must be on or after the start date.');
  if (!cleanReason || cleanReason.length > 500) {
    throw new Error('A reason between 1 and 500 characters is required.');
  }
  return { startDate: start, endDate: end, reason: cleanReason };
}

function listForUser(userId) {
  return load().notices.filter((item) => item.userId === userId);
}

function noticeStatus(item, today) {
  if (item.endDate < today) return 'expired';
  if (item.removedAt) return item.startDate > today ? 'removed-future' : 'removed-current';
  return item.startDate > today ? 'future' : 'current';
}

function createNotice(userId, actorId, data) {
  const form = validateForm(data.startDate, data.endDate, data.reason);
  const db = load();
  const timestamp = new Date().toISOString();
  const notice = {
    id: crypto.randomUUID(), userId, ...form,
    createdBy: actorId, createdAt: timestamp,
    editedBy: null, editedAt: null,
    removedBy: null, removedAt: null,
    revision: 1,
    history: [{ action: 'created', by: actorId, at: timestamp }],
  };
  db.notices.push(notice);
  save(db);
  return notice;
}

function updateNotice(userId, noticeId, actorId, data, expectedRevision) {
  const form = validateForm(data.startDate, data.endDate, data.reason);
  const db = load();
  const notice = db.notices.find((n) => n.id === noticeId && n.userId === userId);
  if (!notice) throw new Error('The inactivity notice no longer exists.');
  if (notice.removedAt) throw new Error('A removed inactivity notice cannot be edited.');
  if (notice.revision !== expectedRevision) {
    throw new Error('This notice changed while you were editing it. Reopen it and try again.');
  }
  const old = { startDate: notice.startDate, endDate: notice.endDate, reason: notice.reason };
  const timestamp = new Date().toISOString();
  Object.assign(notice, form, {
    editedBy: actorId, editedAt: timestamp,
    revision: notice.revision + 1,
  });
  if (!Array.isArray(notice.history)) notice.history = [];
  notice.history.push({ action: 'edited', by: actorId, at: timestamp, previous: old });
  save(db);
  return notice;
}

function removeNotice(userId, noticeId, actorId) {
  const db = load();
  const notice = db.notices.find((n) => n.id === noticeId && n.userId === userId);
  if (!notice) throw new Error('The inactivity notice no longer exists.');
  if (notice.removedAt) throw new Error('This notice was already removed.');
  const timestamp = new Date().toISOString();
  notice.removedBy = actorId;
  notice.removedAt = timestamp;
  notice.revision += 1;
  if (!Array.isArray(notice.history)) notice.history = [];
  notice.history.push({ action: 'removed', by: actorId, at: timestamp });
  save(db);
  return notice;
}

// Indefinite exemptions are deliberately separate from dated notices.
// Keep every interval so later report refreshes use the policy in force
// during that reporting period, not the person's current toggle state.
function getPermanentExemption(userId, db = load()) {
  const history = (db.permanentExemptions || []).filter(n => n.userId === userId);
  const last = history.at(-1);
  return {
    enabled: Boolean(last && !last.disabledAt),
    revision: history.reduce((n, item) => n + (item.disabledAt ? 2 : 1), 0),
    enabledAt: last?.enabledAt || null,
    enabledBy: last?.enabledBy || null,
    disabledAt: last?.disabledAt || null,
    disabledBy: last?.disabledBy || null,
  };
}

// Explicit desired state + revision protects against double-clicks and two
// senior staff acting on stale profile views. The command checks permissions.
function setPermanentExemption({ userId, actorId, enabled, expectedRevision, now = new Date() }) {
  if (!/^\d{17,20}$/.test(String(userId)) || !/^\d{17,20}$/.test(String(actorId))) {
    throw Error('Invalid staff or editor Discord user ID.');
  }
  if (typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw Error('Invalid exemption state.');
  }
  const db = load();
  const current = getPermanentExemption(userId, db);
  if (current.revision !== expectedRevision || current.enabled === enabled) {
    throw Error('The exemption changed since you opened this profile. Refresh and try again.');
  }
  const timestamp = now.toISOString();
  if (timestamp < (current.disabledAt || current.enabledAt || '')) {
    throw Error('Exemption changes must be in chronological order.');
  }
  if (enabled) {
    db.permanentExemptions.push({
      userId, enabledAt: timestamp, enabledBy: actorId,
      disabledAt: null, disabledBy: null,
    });
  } else {
    const active = db.permanentExemptions.findLast(n => n.userId === userId && !n.disabledAt);
    active.disabledAt = timestamp;
    active.disabledBy = actorId;
  }
  save(db);
  return getPermanentExemption(userId, db);
}

// Match the weekly scheduler's local, half-open cutoff interval. Like a
// dated inactivity notice, any overlap excuses the whole week. Ending the
// exemption therefore resumes strikes with the next fully non-exempt week.
function isPermanentExemptForPeriod(userId, period, db = load()) {
  const timezone = period.timezone || SCHEDULE.timezone;
  const start = (period.startLocal || period.start + 'T00:00') + ':00.000';
  const end = (period.endLocal || addDays(period.end, 1) + 'T00:00') + ':00.000';
  const stamp = value => {
    const date = new Date(value);
    // Preserve seconds and milliseconds at the exact minute cutoff.
    return localClock(date, timezone).stamp + date.toISOString().slice(16, 23);
  };
  return (db.permanentExemptions || []).some(item => {
    if (item.userId !== userId || (item.disabledAt && item.disabledAt === item.enabledAt)) return false;
    const enabledAt = stamp(item.enabledAt);
    const disabledAt = item.disabledAt ? stamp(item.disabledAt) : null;
    return enabledAt < end && (disabledAt === null || disabledAt > start);
  });
}

// Overlap with ANY day exempts the ENTIRE week.
// This function DOES NOT add/remove warnings or perform any weekly processing.
function isExemptFromWeeklyWarning(userId, weekStart, weekEnd) {
  if (!checkDate(weekStart) || !checkDate(weekEnd) || weekStart > weekEnd) {
    throw new Error('Invalid ISO week date range.');
  }
  const db = load();
  return db.notices.some((n) => n.userId === userId && !n.removedAt &&
    n.startDate <= weekEnd && n.endDate >= weekStart) ||
    isPermanentExemptForPeriod(userId, { start: weekStart, end: weekEnd }, db);
}

module.exports = {
  load, listForUser, noticeStatus, durationDays, validateForm,
  createNotice, updateNotice, removeNotice, isExemptFromWeeklyWarning,
  getPermanentExemption, setPermanentExemption, isPermanentExemptForPeriod,
};