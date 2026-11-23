/**
 * Build data/datesheet.json + public/data/datesheet.json from the official
 * NSUT "Revised Final Date Sheet" text extracted from the COE PDF.
 *
 * Source: scripts/data/datesheet-final-2026-odd.txt
 *   F. No. 220(298)/Mid & End 2026-27/2026/Exam/NSUT/1067, dated 19/11/2026
 *
 * Usage: node scripts/build-datesheet.mjs
 */
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const RAW_PATH = path.join(ROOT, 'scripts', 'data', 'datesheet-final-2026-odd.txt');

const NOTICE = {
  title: 'Final Date Sheet End Sem (ODD) Sem 2026-27',
  noticeNumber: 'F. No. 220(298)/Mid & End 2026-27/2026/Exam/NSUT/1067',
  noticeDate: '19/11/2026',
};

const SHIFT_TIMINGS = {
  'Shift 1': '10:00 AM - 01:00 PM',
  'Shift 2': '02:00 PM - 05:00 PM',
};

const DEGREES = [
  'Integrated BBA-MBA IEV',
  'BACHELOR OF ARCHITECTURE',
  'BACHELOR OF DESIGN',
  'MASTER OF SCIENCE',
  'MASTER OF ARTS',
  'BBA (HONOURS)',
  'M.Tech (FULL TIME)',
  'B.Tech.',
  'MBA',
  'Ph.D',
];

// One row: <degree> <sem> <subject code> <subject name> <DD-MM-YYYY> <Shift N>
const ROW_RE = new RegExp(
  `(${DEGREES.map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})` +
    '\\s+(\\d{1,2})\\s+([A-Z][A-Z0-9]{2,})\\s+(.+?)\\s+(\\d{2}-\\d{2}-\\d{4})\\s+Shift\\s+([12])',
  'g',
);

const raw = fs.readFileSync(RAW_PATH, 'utf-8').replace(/\s+/g, ' ');

const entries = [];
const seen = new Set();

for (const match of raw.matchAll(ROW_RE)) {
  const [, degree, sem, code, name, date, shift] = match;
  const semester = Number(sem);
  const [d, m, y] = date.split('-');
  const isoDate = `${y}-${m}-${d}`;
  const key = `${degree}|${semester}|${code}|${isoDate}|${shift}`;
  if (seen.has(key)) continue;
  seen.add(key);
  entries.push({
    degree,
    semester,
    code,
    name: name.trim().replace(/\s+([,;:])/g, '$1'),
    date,
    isoDate,
    shift: `Shift ${shift}`,
    time: SHIFT_TIMINGS[`Shift ${shift}`],
  });
}

if (entries.length < 500) {
  throw new Error(`Only ${entries.length} exams parsed — the source text looks wrong (expected 600+).`);
}
for (const entry of entries) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.isoDate) || !entry.time) {
    throw new Error(`Bad row parsed: ${JSON.stringify(entry)}`);
  }
}

const byCode = {};
for (const entry of entries) {
  (byCode[entry.code] ||= []).push(entry);
}

const payload = {
  ...NOTICE,
  shiftTimings: SHIFT_TIMINGS,
  totalExams: entries.length,
  totalUniqueCodes: Object.keys(byCode).length,
  exams: entries,
  byCode,
};

const outPaths = [path.join(ROOT, 'data', 'datesheet.json'), path.join(ROOT, 'public', 'data', 'datesheet.json')];
for (const outPath of outPaths) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf-8');
  console.log(`Wrote ${entries.length} exams to ${path.relative(ROOT, outPath)}`);
}

// Quick sanity summary: degrees/semesters covered, date span, duplicate codes.
const degrees = {};
for (const entry of entries) {
  (degrees[entry.degree] ||= new Set()).add(entry.semester);
}
const dates = entries.map((e) => e.isoDate).sort();
console.log(
  Object.entries(degrees)
    .map(([degree, sems]) => `${degree}: sem ${[...sems].sort((a, b) => a - b).join(',')}`)
    .join('\n'),
);
console.log(`Dates: ${dates[0]} .. ${dates[dates.length - 1]} · unique codes: ${payload.totalUniqueCodes}`);
