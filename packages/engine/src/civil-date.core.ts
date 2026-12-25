/**
 * Pure civil-date conversions (Howard Hinnant's days-from-civil algorithms)
 * so wire code never touches the Date global: clocks arrive as injected
 * epoch milliseconds, and HTTP-date headers parse without Date.parse.
 */

const MS_PER_DAY = 86_400_000;

const floorDiv = (a: number, b: number): number => Math.floor(a / b);

interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const civilFromDays = (daysSinceEpoch: number): CivilDate => {
  const z = daysSinceEpoch + 719_468;
  const era = floorDiv(z, 146_097);
  const doe = z - era * 146_097;
  const yoe = floorDiv(doe - floorDiv(doe, 1_460) + floorDiv(doe, 36_524) - floorDiv(doe, 146_096), 365);
  const doy = doe - (365 * yoe + floorDiv(yoe, 4) - floorDiv(yoe, 100));
  const mp = floorDiv(5 * doy + 2, 153);
  const day = doy - floorDiv(153 * mp + 2, 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day };
};

const daysFromCivil = (year: number, month: number, day: number): number => {
  const y = month <= 2 ? year - 1 : year;
  const era = floorDiv(y, 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = floorDiv(153 * mp + 2, 5) + day - 1;
  const doe = yoe * 365 + floorDiv(yoe, 4) - floorDiv(yoe, 100) + doy;
  return era * 146_097 + doe - 719_468;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** AWS SigV4 x-amz-date stamp (YYYYMMDDTHHMMSSZ) from injected epoch ms. */
export function formatAmzDateCore(nowMs: number): string {
  const days = floorDiv(nowMs, MS_PER_DAY);
  const dayMs = nowMs - days * MS_PER_DAY;
  const { year, month, day } = civilFromDays(days);
  const hour = floorDiv(dayMs, 3_600_000);
  const minute = floorDiv(dayMs - hour * 3_600_000, 60_000);
  const second = floorDiv(dayMs - hour * 3_600_000 - minute * 60_000, 1_000);
  return `${String(year).padStart(4, "0")}${pad2(month)}${pad2(day)}T${pad2(hour)}${pad2(minute)}${pad2(second)}Z`;
}

const MONTHS: Readonly<Record<string, number>> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const isLeapYear = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

interface HttpDateParts {
  readonly year: number;
  readonly monthName: string;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const partsOf = (
  day: string | undefined,
  monthName: string | undefined,
  year: number,
  hour: string | undefined,
  minute: string | undefined,
  second: string | undefined,
): HttpDateParts | null =>
  day === undefined || monthName === undefined || hour === undefined || minute === undefined || second === undefined
    ? null
    : { year, monthName, day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second) };

const matchHttpDate = (raw: string): HttpDateParts | null => {
  const imf = IMF_FIXDATE_RE.exec(raw);
  if (imf !== null) return partsOf(imf[1], imf[2], Number(imf[3]), imf[4], imf[5], imf[6]);
  const rfc850 = RFC850_DATE_RE.exec(raw);
  if (rfc850 !== null) {
    const twoDigitYear = Number(rfc850[3]);
    return partsOf(rfc850[1], rfc850[2], twoDigitYear >= 70 ? 1900 + twoDigitYear : 2000 + twoDigitYear, rfc850[4], rfc850[5], rfc850[6]);
  }
  const asctime = ASCTIME_DATE_RE.exec(raw);
  if (asctime !== null) return partsOf(asctime[2], asctime[1], Number(asctime[6]), asctime[3], asctime[4], asctime[5]);
  return null;
};

/**
 * HTTP-date (IMF-fixdate, RFC 850, asctime) to epoch ms; NaN when the
 * header is not a valid HTTP-date, matching the Retry-After fallback.
 */
export function parseHttpDateMsCore(raw: string): number {
  const parts = matchHttpDate(raw.trim());
  if (parts === null) return Number.NaN;
  const month = MONTHS[parts.monthName];
  if (month === undefined) return Number.NaN;
  const maxDay = month === 2 && isLeapYear(parts.year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  if (parts.day < 1 || parts.day > maxDay || parts.hour > 23 || parts.minute > 59 || parts.second > 60) return Number.NaN;
  const days = daysFromCivil(parts.year, month, parts.day);
  return days * MS_PER_DAY + parts.hour * 3_600_000 + parts.minute * 60_000 + parts.second * 1_000;
}
