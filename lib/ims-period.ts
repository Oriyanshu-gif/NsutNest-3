/**
 * The academic year / semester IMS is currently showing.
 *
 * Attendance lives behind two dropdowns, and the pair the student signed in
 * with goes stale the moment the semester rolls over: the portal keeps listing
 * the old option, so reusing the cached pair would happily show last semester's
 * attendance forever. These helpers pick the current period from the portal's
 * own text first and fall back to the calendar, and they stay free of network
 * and HTML dependencies so they can be checked on their own.
 */

export type PeriodOption = { value: string; label: string; rawValue?: string };

/** "2026-27", "2026-2027" and "2026/27" all normalise to "2026-2027". */
export function academicYearKey(text: string): string | null {
  const match = text.match(/\b(20\d{2})\s*[-/–]\s*(20\d{2}|\d{2})\b/);
  if (!match) return null;
  const start = Number(match[1]);
  let end = Number(match[2]);
  if (match[2].length === 2) end += Math.floor(start / 100) * 100;
  if (end < start) end += 100;
  return `${start}-${end}`;
}

/** "3", "3rd", "Semester 3", "Sem 3" all give "3". */
export function semesterNumber(text: string): string | null {
  const match = text.trim().match(/^(?:(?:semester|sem\.?)\s*)?([1-8])(?:st|nd|rd|th)?(?:\s*(?:semester|sem\.?))?$/i);
  return match?.[1] ?? null;
}

function kolkataParts(now: Date) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(now);
  return {
    year: Number(parts.find(part => part.type === 'year')?.value),
    month: Number(parts.find(part => part.type === 'month')?.value),
  };
}

/** Only a single, unqualified "Academic Year: 2026-27" style mention counts. */
export function currentAcademicYear(text: string): string | null {
  const pattern = /\b(?:current\s+)?(?:academic\s+year|academic\s+session|fin(?:ancial)?\s+year|AY)\s*[:(/\-]?\s*(20\d{2}\s*[-/–]\s*(?:20)?\d{2})/gi;
  const years = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const key = academicYearKey(match[1]);
    if (key) years.add(key);
  }
  return years.size === 1 ? [...years][0] : null;
}

export function currentSemester(text: string): { value: number | null; ambiguous: boolean } {
  const direct = [...text.matchAll(/\bcurrent\s+semester\s*(?::|=|is)?\s*(?:sem(?:ester)?\s*)?([1-8])(?:st|nd|rd|th)?\b/gi)].map(match => Number(match[1]));
  const record = [...text.matchAll(/\bsemester\s*(?:(?:no\.?|number)\s*)?[:=]\s*([1-8])(?:st|nd|rd|th)?\b/gi)].map(match => Number(match[1]));
  const candidates = direct.length ? direct : record;
  const unique = [...new Set(candidates)];
  return { value: unique.length === 1 ? unique[0] : null, ambiguous: unique.length > 1 };
}

/**
 * Semester from the roll number and today's date, for when the portal does not
 * say. Odd semesters run August-December, even ones January-April, and the
 * May-July break belongs to neither, so nothing is guessed then.
 */
export function expectedSemester(roll: string, now = new Date()): number | null {
  const admissionYearText = roll.trim().match(/^(\d{4})/);
  if (!admissionYearText) return null;
  const admissionYear = Number(admissionYearText[1]);
  const { year, month } = kolkataParts(now);
  if (!year || !month) return null;
  if (month >= 5 && month <= 7) return null;

  const isOddSemester = month >= 8;
  const cycleYear = isOddSemester ? year : year - 1;
  const semester = 2 * (cycleYear - admissionYear) + (isOddSemester ? 1 : 2);
  return semester >= 1 && semester <= 8 ? semester : null;
}

export function expectedAcademicYear(text: string, now = new Date()): string | null {
  const activeYear = currentAcademicYear(text);
  if (activeYear) return activeYear;

  const { year, month } = kolkataParts(now);
  if (!year || !month || (month >= 5 && month <= 7)) return null;
  const startYear = month >= 8 ? year : year - 1;
  return `${startYear}-${startYear + 1}`;
}

export function resolveYear<T extends PeriodOption>(options: T[], text: string, now = new Date()): T | null {
  const key = expectedAcademicYear(text, now);
  const matches = key ? options.filter(option => (academicYearKey(option.label) ?? academicYearKey(option.value)) === key) : [];
  return matches.length === 1 ? matches[0] : null;
}

export function resolveSemester<T extends PeriodOption>(options: T[], text: string, roll: string, now = new Date()): T | null {
  const actual = currentSemester(text);
  if (actual.ambiguous) return null;
  const number = actual.value ?? expectedSemester(roll, now);
  const matches = number ? options.filter(option => Number(semesterNumber(option.label) ?? semesterNumber(option.value)) === number) : [];
  return matches.length === 1 ? matches[0] : null;
}
