// Repeating "feed the starter" calendar events. The server makes the file; the browser checks the schedule.
// Times have no time zone, so an event stays at the same clock time through daylight saving and travel.

const pad = n => String(n).padStart(2, '0');
const parse = s => { const t = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s ?? '') ? Date.parse(s + ':00Z') : NaN; return Number.isFinite(t) ? t : null; };
const stamp = t => { const d = new Date(t); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`; };

/** A reason the schedule can't be made, or null. Calendars repeat by the day, so shorter gaps must fit evenly into one. */
export function scheduleError(hours, start) {
  if (!(hours > 0 && Number.isInteger(hours) && hours <= 24 * 365)) return 'Enter how often to repeat, as a whole number.';
  if (hours % 24 && 24 % hours) return 'Calendars repeat by the day. Choose whole days, or 1, 2, 3, 4, 6, 8 or 12 hours.';
  return parse(start) == null ? 'Enter when to start.' : null;
}
const rule = hours => `RRULE:FREQ=DAILY;INTERVAL=${Math.max(1, hours / 24)}`;
const details = s => [s.often && `Usual feeding: ${s.often}`, s.containerG > 0 && `Empty container: ${s.containerG} g`].filter(Boolean).join('\n');

/** An iCalendar file. Several feedings a day become one daily event each. With no end in the rule, they repeat forever. */
export function feedingCalendar(s, hours, start, now = Date.now()) {
  const text = x => x.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[;,]/g, '\\$&');
  // Lines may hold 75 bytes; longer ones continue after a space.
  const fold = line => {
    let out = '', size = 0;
    for (const ch of line) { const n = new TextEncoder().encode(ch).length; if (size + n > 74) { out += '\r\n '; size = 1; } out += ch; size += n; }
    return out;
  };
  const events = Array.from({ length: Math.max(1, 24 / hours) }, (_, i) => {
    const at = parse(start) + i * hours * 36e5;
    return ['BEGIN:VEVENT', `UID:${s.id}-${i}@sourdough-calculator`, `SEQUENCE:${Math.floor(now / 6e4)}`, `DTSTAMP:${stamp(now)}Z`, `DTSTART:${stamp(at)}`, `DTEND:${stamp(at + 9e5)}`, rule(hours),
      `SUMMARY:${text(`Feed ${s.name}`)}`, details(s) && `DESCRIPTION:${text(details(s))}`, 'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${text(`Feed ${s.name}`)}`, 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT'];
  });
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sourdough Calculator//EN', 'CALSCALE:GREGORIAN', ...events.flat(), 'END:VCALENDAR'].filter(Boolean).map(fold).join('\r\n') + '\r\n';
}
