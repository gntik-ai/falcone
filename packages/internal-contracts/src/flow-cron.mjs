// POSIX minute schedules. All matching happens in civil time; instants remain UTC.
const names = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
export function parseFlowCron(expression, timezone = 'UTC') {
  if (typeof timezone !== 'string' || /^[+-]/.test(timezone)) throw new Error('timezone must be an IANA time zone name');
  new Intl.DateTimeFormat('en', { timeZone: timezone }).format(0);
  const fields = typeof expression === 'string' ? expression.trim().toLowerCase().split(/\s+/) : [];
  if (fields.length !== 5) throw new Error('Cron schedules require five fields, at least one minute apart');
  const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const sets = fields.map((field, index) => {
    const [min, max] = bounds[index], values = new Set();
    const number = word => /^\d+$/.test(word) ? Number(word) : ((index === 3 && ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].includes(word)) || (index === 4 && ['sun','mon','tue','wed','thu','fri','sat'].includes(word))) ? names[word] : undefined;
    for (const part of field.split(',')) {
      const pieces = part.split('/');
      if (pieces.length > 2 || (pieces[1] !== undefined && !/^\d+$/.test(pieces[1]))) throw new Error('Invalid cron step');
      const step = pieces[1] === undefined ? 1 : Number(pieces[1]);
      const range = pieces[0].split('-');
      let lo = pieces[0] === '*' ? min : number(range[0]);
      let hi = pieces[0] === '*' ? max : range.length === 2 ? number(range[1]) : pieces[1] ? max : lo;
      if (range.length > 2 || !Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi || step < 1 || step > max - min + 1) throw new Error('Invalid cron field');
      for (; lo <= hi; lo += step) values.add(index === 4 && lo === 7 ? 0 : lo);
    }
    return values;
  });
  const parsed = { fields, sets, timezone };
  let possible = false;
  for (let day = Date.UTC(2024, 0, 1); day < Date.UTC(2032, 0, 1); day += 86400000) {
    if (matchesDay(parsed, new Date(day))) { possible = true; break; }
  }
  if (!possible) throw new Error('Cron has no possible calendar date');
  return parsed;
}
export function flowCatchupMs(value = '1m') {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  const ms = match ? Number(match[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[match[2]] : NaN;
  if (!Number.isFinite(ms) || ms < 1 || ms > 3600000) throw new Error('catchupWindow must be a positive duration of at most 1 hour');
  return Math.floor(ms);
}
const formatters = new Map();
function civil(instant, zone) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(zone, formatter);
  }
  const p = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
}
function matchesDay(parsed, d) {
  const s = parsed.sets, dom = s[2].has(d.getUTCDate()), dow = s[4].has(d.getUTCDay());
  const day = parsed.fields[2].startsWith('*') || parsed.fields[4].startsWith('*') ? dom && dow : dom || dow;
  return day && s[3].has(d.getUTCMonth() + 1);
}
function matches(parsed, wall) {
  const d = new Date(wall), s = parsed.sets;
  return s[0].has(d.getUTCMinutes()) && s[1].has(d.getUTCHours()) && matchesDay(parsed, d);
}
export function nextFlowCron(expression, timezone, after) {
  const parsed = parseFlowCron(expression, timezone);
  const start = Math.floor(+new Date(after) / 60000) * 60000;
  let previous = civil(start, timezone);
  // Eight years includes leap-day schedules across a non-leap century.
  for (let instant = start + 60000; instant <= start + 8 * 366 * 86400000; instant += 60000) {
    const wall = civil(instant, timezone);
    // On a forward jump, missing civil minutes coalesce at the next valid minute.
    if (wall > previous + 60000) {
      for (let missing = previous + 60000; missing < wall; missing += 60000) if (matches(parsed, missing)) return new Date(instant);
    }
    if (matches(parsed, wall)) {
      // A repeated civil minute belongs to its first occurrence only.
      const lookback = 36 * 3600000;
      const shift = (civil(instant - lookback, timezone) - (instant - lookback)) - (wall - instant);
      const repeated = shift > 0 && civil(instant - shift, timezone) === wall;
      if (!repeated) return new Date(instant);
    }
    previous = wall;
    // Skip nonmatching civil spans only when the UTC offset stays constant.
    const d = new Date(wall), minute = d.getUTCMinutes();
    let skip = 59 - minute;
    // Calendar arithmetic skips whole nonmatching civil days, including sparse yearly schedules.
    if (!matchesDay(parsed, d)) skip = 1439 - d.getUTCHours() * 60 - minute;
    if (matchesDay(parsed, d) && parsed.sets[1].has(d.getUTCHours())) {
      const nextMinute = [...parsed.sets[0]].filter(value => value > minute).sort((a, b) => a - b)[0];
      if (nextMinute !== undefined) skip = nextMinute - minute - 1;
    }
    if (skip > 0) {
      const target = civil(instant + skip * 60000, timezone);
      if (target === wall + skip * 60000) { instant += skip * 60000; previous = target; }
    }
  }
  throw new Error('Cron has no planned time in the next eight years');
}
