// Minimal five-field cron matching (minute hour day-of-month month weekday).
//
// Supports `*`, `*/n`, single values, `a-b` ranges, `a-b/n` steps and comma
// lists of those. Day-of-month and weekday follow the classic cron rule:
// when both are restricted, a match on either fires the job. Anything else
// (names, @daily, seconds) is refused so a schedule string is never
// silently interpreted differently than the operator wrote it.

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'weekday', min: 0, max: 7 },
];

export class CronError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CronError';
  }
}

function parseField(text, field) {
  const values = new Set();
  for (const part of text.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match) throw new CronError(`invalid ${field.name} field: ${part}`);
    const step = match[3] === undefined ? 1 : Number(match[3]);
    if (step < 1) throw new CronError(`invalid step in ${field.name} field: ${part}`);
    let low;
    let high;
    if (match[1] === '*') {
      low = field.min;
      high = field.max;
    } else {
      low = Number(match[1]);
      high = match[2] === undefined ? (match[3] === undefined ? low : field.max) : Number(match[2]);
    }
    if (low < field.min || high > field.max || low > high) {
      throw new CronError(`${field.name} value out of range (${field.min}-${field.max}): ${part}`);
    }
    for (let value = low; value <= high; value += step) {
      values.add(field.name === 'weekday' && value === 7 ? 0 : value);
    }
  }
  return { values, restricted: text !== '*' };
}

/** Parses a cron expression or throws CronError naming the bad field. */
export function parseCron(expression) {
  if (typeof expression !== 'string') throw new CronError('cron expression must be a string');
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError('cron expression must have five fields: minute hour day-of-month month weekday');
  }
  return parts.map((part, index) => parseField(part, FIELDS[index]));
}

/** Whether `date` (local time, minute precision) matches a parsed cron. */
export function cronMatches(parsed, date) {
  const [minute, hour, dayOfMonth, month, weekday] = parsed;
  if (!minute.values.has(date.getMinutes())) return false;
  if (!hour.values.has(date.getHours())) return false;
  if (!month.values.has(date.getMonth() + 1)) return false;
  const domHit = dayOfMonth.values.has(date.getDate());
  const dowHit = weekday.values.has(date.getDay());
  if (dayOfMonth.restricted && weekday.restricted) return domHit || dowHit;
  return domHit && dowHit;
}
