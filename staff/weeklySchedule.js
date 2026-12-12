'use strict';

// Edit these three cutoff values to change both weekly reports and the
// verified-log quota/payment counters. Day: 0 = Sunday ... 6 = Saturday.
// America/Vancouver automatically follows Pacific standard/daylight time.
const SCHEDULE = Object.freeze({
  timezone: 'America/Vancouver',
  cutoffDay: 6,
  cutoffHour: 23,
  cutoffMinute: 0,
});

const pad = n => String(n).padStart(2, '0');
const formatters = new Map();

function validateSchedule(schedule) {
  if (!Number.isInteger(schedule.cutoffDay) || schedule.cutoffDay < 0 || schedule.cutoffDay > 6 ||
      !Number.isInteger(schedule.cutoffHour) || schedule.cutoffHour < 0 || schedule.cutoffHour > 23 ||
      !Number.isInteger(schedule.cutoffMinute) || schedule.cutoffMinute < 0 || schedule.cutoffMinute > 59) {
    throw Error('Invalid weekly cutoff: use day 0-6, hour 0-23 and minute 0-59.');
  }
  return schedule;
}

function scheduleKey(schedule = SCHEDULE) {
  validateSchedule(schedule);
  return [schedule.timezone, schedule.cutoffDay, schedule.cutoffHour, schedule.cutoffMinute].join('|');
}

function localClock(date, timezone = SCHEDULE.timezone) {
  if (!formatters.has(timezone)) {
    formatters.set(timezone, new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  const parts = formatters.get(timezone).formatToParts(date);
  const get = type => parts.find(p => p.type === type).value;
  const day = get('year') + '-' + get('month') + '-' + get('day');
  const time = get('hour') + ':' + get('minute');
  return { day, time, stamp: day + 'T' + time };
}

function addDays(day, count) {
  const date = new Date(day + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function weekday(day) {
  return new Date(day + 'T12:00:00Z').getUTCDay();
}

function cutoffTime(schedule = SCHEDULE) {
  validateSchedule(schedule);
  return pad(schedule.cutoffHour) + ':' + pad(schedule.cutoffMinute);
}

function nextCutoffDate(day, schedule = SCHEDULE) {
  validateSchedule(schedule);
  return addDays(day, (schedule.cutoffDay - weekday(day) + 7) % 7);
}

function nextDateAfterReport(publishDate, schedule = SCHEDULE) {
  // If the weekday changes, allow a longer transition instead of closing
  // a second quota period only a day or two after the previous report.
  return nextCutoffDate(addDays(publishDate, 7), schedule);
}

function reportingPeriod(publishDate, previous = null, schedule = SCHEDULE) {
  const time = cutoffTime(schedule);
  const endLocal = publishDate + 'T' + time;
  const normalStart = addDays(publishDate, -7) + 'T' + time;
  let startLocal = normalStart;
  let legacyStartDate = null;

  if (previous) {
    if (previous.endLocal) {
      if (previous.timezone !== schedule.timezone) {
        throw Error('Changing the weekly report timezone requires an explicit data migration.');
      }
      startLocal = previous.endLocal;
    } else {
      // Old Saturday-Friday reports use inclusive calendar dates, not
      // cutoff timestamps. Preserve them and include their first unreported day.
      legacyStartDate = addDays(previous.end, 1);
      startLocal = legacyStartDate + 'T00:00';
    }
  }
  if (startLocal >= endLocal) throw Error('Weekly reporting period is not positive.');

  const startDay = startLocal.slice(0, 10);
  const start = startLocal.endsWith('T00:00') ? startDay : addDays(startDay, 1);
  const end = time === '00:00' ? addDays(publishDate, -1) : publishDate;
  return {
    start, end, publishDate, startLocal, endLocal,
    timezone: schedule.timezone,
    ...(legacyStartDate ? { legacyStartDate } : {}),
  };
}

function currentPeriod(now = new Date(), schedule = SCHEDULE) {
  const clock = localClock(now, schedule.timezone);
  let date = nextCutoffDate(clock.day, schedule);
  if (date === clock.day && clock.time >= cutoffTime(schedule)) date = addDays(date, 7);
  return reportingPeriod(date, null, schedule);
}

function dueFor(publishDate, now = new Date(), period = null, schedule = SCHEDULE) {
  const timezone = period?.timezone || schedule.timezone;
  // A partly published legacy report must finish using its original schedule.
  const end = period?.endLocal || publishDate + 'T' + (period ? '09:00' : cutoffTime(schedule));
  return localClock(now, timezone).stamp >= end;
}

// Convert explicit offsets in expedition Date / Time fields to Pacific time.
// Unspecified or unrecognized zones use the configured timezone. Date-only
// records stay on their recorded calendar date (at 00:00).
const offsetPattern = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?([0-5]\d))?(?!\d)/i;
const namedOffsets = {
  UTC: 0, GMT: 0, PST: -480, PDT: -420, MST: -420, MDT: -360,
  EST: -300, EDT: -240, CET: 60, CEST: 120, EET: 120, EEST: 180,
};

function eventClock(entry, timezone = SCHEDULE.timezone) {
  if (!entry || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date || '')) return null;
  const raw = String(entry.dateTimeRaw || '');
  const offsetMatch = raw.match(offsetPattern);
  const withoutOffset = raw.replace(offsetPattern, '');
  const match = withoutOffset.match(/(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)\b(?:\s*([ap])\.?m\.?)?/i);
  let time = null;
  if (match) {
    let hour = Number(match[1]);
    if (match[3] && hour >= 1 && hour <= 12) {
      hour = hour % 12 + (match[3].toLowerCase() === 'p' ? 12 : 0);
    }
    time = pad(hour) + ':' + match[2];
  } else if (!offsetMatch && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(entry.time || '')) {
    time = entry.time;
  }
  if (!time) return { day: entry.date, time: '00:00', stamp: entry.date + 'T00:00' };

  let offset = null;
  if (offsetMatch && Number(offsetMatch[2]) <= 14) {
    offset = (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3] || 0)) *
      (offsetMatch[1] === '-' ? -1 : 1);
  } else if (!offsetMatch) {
    const named = raw.match(/\b(UTC|GMT|PST|PDT|MST|MDT|EST|EDT|CET|CEST|EET|EEST)\b/i);
    if (named) offset = namedOffsets[named[1].toUpperCase()];
  }

  const stamp = entry.date + 'T' + time;
  if (offset === null) return { day: entry.date, time, stamp };
  const instant = Date.parse(stamp + ':00Z') - offset * 60_000;
  return Number.isFinite(instant) ? localClock(new Date(instant), timezone) : null;
}

function isWithin(entry, period) {
  if (!entry || typeof entry.date !== 'string') return false;
  if (!period.startLocal || !period.endLocal) {
    return entry.date >= period.start && entry.date <= period.end;
  }
  const clock = eventClock(entry, period.timezone);
  if (!clock) return false;
  const startsInPeriod = period.legacyStartDate
    ? entry.date >= period.legacyStartDate
    : clock.stamp >= period.startLocal;
  return startsInPeriod && clock.stamp < period.endLocal;
}

function weekStart(day, time = '00:00', schedule = SCHEDULE) {
  let date = nextCutoffDate(day, schedule);
  if (date === day && time >= cutoffTime(schedule)) date = addDays(date, 7);
  return reportingPeriod(date, null, schedule).start;
}

function savedPeriods(state) {
  return Object.values(state?.weeks || {}).map(w => w?.period)
    .filter(p => p?.start && p?.end && p?.publishDate)
    .sort((a, b) => a.publishDate.localeCompare(b.publishDate));
}

function counterContext(state, now = new Date(), schedule = SCHEDULE) {
  const periods = savedPeriods(state);
  const last = periods.at(-1);
  if (last) {
    const pending = reportingPeriod(nextDateAfterReport(last.publishDate, schedule), last, schedule);
    periods.push(pending);
  }
  const clock = localClock(now, schedule.timezone);
  const active = periods.find(p => p.startLocal && p.timezone === schedule.timezone &&
    clock.stamp >= p.startLocal && clock.stamp < p.endLocal);
  return { periods, currentWeek: (active || currentPeriod(now, schedule)).start, schedule };
}

function entryWeek(entry, context) {
  const saved = context.periods.find(p => isWithin(entry, p));
  if (saved) return saved.start;
  const clock = eventClock(entry, context.schedule.timezone);
  return clock ? weekStart(clock.day, clock.time, context.schedule) : null;
}

module.exports = {
  SCHEDULE, scheduleKey, localClock, addDays, cutoffTime, nextCutoffDate,
  nextDateAfterReport, reportingPeriod, currentPeriod, dueFor,
  eventClock, isWithin, weekStart, savedPeriods, counterContext, entryWeek,
};
