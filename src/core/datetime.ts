/**
 * Convert an epoch-ms timestamp to the "YYYY-MM-DDTHH:mm" string that
 * <input type="datetime-local"> expects, in the user's local timezone.
 */
export function toLocalInputValue(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Parse a "YYYY-MM-DDTHH:mm" local-time string to epoch ms. Returns null on
 * malformed input.
 */
export function fromLocalInputValue(value: string): number | null {
  if (!value) return null;
  const d = new Date(value);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** `YYYY-MM-DD` for `<input type="date">` from epoch ms (local calendar day). */
export function toDateInputValue(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Parse `YYYY-MM-DD` to epoch ms at local midnight (matches ledger date filters). */
export function fromDateInputValue(value: string): number | null {
  if (!value) return null;
  const [y, mo, d] = value.split("-").map(Number);
  if (!y || !mo || !d) return null;
  const ms = new Date(y, mo - 1, d).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Move `ts` by whole calendar days, keeping the local time of day. Days last
 * 23 or 25 hours when clocks change, so never add multiples of 24 hours.
 */
export function addLocalDays(ts: number, days: number): number {
  const d = new Date(ts);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

const UTC_DAY_MS = 86_400_000;

/**
 * Entries created before this moment may be date-only and stored at 00:00 UTC.
 * The time-model package must set it to its release time once new entries
 * record their real day; entries created later are then taken literally.
 */
export const DATE_ONLY_AT_UTC_MIDNIGHT_UNTIL = Number.POSITIVE_INFINITY;

/**
 * The moment to use when deciding which day, week or rate an entry belongs to.
 *
 * Entries logged by date alone are stored at exactly 00:00 UTC of that date,
 * which is the evening before anywhere west of Greenwich. Such a timestamp
 * means "that date", so it is read at 10:30 UTC: still the same date from
 * UTC-10:30 to UTC+13:29, whatever zone this code runs in. Every other
 * timestamp is a real moment and is returned unchanged.
 *
 * Known limit until the cutoff is set: work that really started at exactly
 * 00:00 UTC (7 PM or 8 PM in New York) looks the same, and counts as the next day.
 */
export function calendarMoment(ts: number, createdAt = 0, until: number = DATE_ONLY_AT_UTC_MIDNIGHT_UNTIL): number {
  return ts % UTC_DAY_MS === 0 && createdAt < until ? ts + 10.5 * 3_600_000 : ts;
}
