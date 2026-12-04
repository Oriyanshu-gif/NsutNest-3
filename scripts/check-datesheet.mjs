/**
 * Self-check for the exam date sheet data — students plan exams from this, so
 * every row must match the official COE PDF text word for word.
 *
 * Re-parses scripts/data/datesheet-final-2026-odd.txt with an independent
 * token scanner (not the builder's regex) and asserts it agrees with
 * data/datesheet.json / public/data/datesheet.json.
 *
 * Usage: node scripts/check-datesheet.mjs
 */
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const EM_DASH = '';

const DEGREES = [
  ['Integrated', 'BBA-MBA', 'IEV'],
  ['BACHELOR', 'OF', 'ARCHITECTURE'],
  ['BACHELOR', 'OF', 'DESIGN'],
  ['MASTER', 'OF', 'SCIENCE'],
  ['MASTER', 'OF', 'ARTS'],
  ['BBA', '(HONOURS)'],
  ['M.Tech', '(FULL', 'TIME)'],
  ['B.Tech.'],
  ['MBA'],
  ['Ph.D'],
];

const raw = fs.readFileSync(path.join(ROOT, 'scripts', 'data', 'datesheet-final-2026-odd.txt'), 'utf-8');
const tokens = raw.split(/\s+/).filter(Boolean);

const isDate = (t) => /^\d{2}-\d{2}-\d{4}$/.test(t);

// Independent token scan: degree words → semester → code → name… → date → Shift N
const scanned = [];
const leftover = [];
for (let i = 0; i < tokens.length; i++) {
  const degreeTokens = DEGREES.find((words) => words.every((word, offset) => tokens[i + offset] === word));
  if (!degreeTokens) {
    leftover.push(tokens[i]);
    continue;
  }

  let j = i + degreeTokens.length;
  const sem = tokens[j];
  const code = tokens[j + 1];
  if (!/^\d{1,2}$/.test(sem ?? '') || !/^[A-Z][A-Z0-9]{2,}$/.test(code ?? '')) {
    leftover.push(tokens[i]);
    continue;
  }

  const nameParts = [];
  let k = j + 2;
  while (k < tokens.length && nameParts.length < 20 && !isDate(tokens[k])) nameParts.push(tokens[k++]);
  const shiftAfter = tokens[k + 1] === 'Shift' && /^[12]$/.test(tokens[k + 2] ?? '');
  if (!isDate(tokens[k] ?? '') || !shiftAfter) {
    leftover.push(tokens[i]);
    continue;
  }

  const [d, m, y] = tokens[k].split('-');
  scanned.push({
    degree: degreeTokens.join(' '),
    semester: Number(sem),
    code,
    name: nameParts.join(' '),
    isoDate: `${y}-${m}-${d}`,
    shift: `Shift ${tokens[k + 2]}`,
  });
  i = k + 2;
}

const key = (e) => `${e.degree}|${e.semester}|${e.code}|${e.name}|${e.isoDate}|${e.shift}`;

const files = ['data/datesheet.json', 'public/data/datesheet.json'];
for (const file of files) {
  const payload = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf-8'));

  const built = new Set(payload.exams.map(key));
  const reread = new Set(scanned.map(key));
  const missing = [...reread].filter((row) => !built.has(row));
  const extra = [...built].filter((row) => !reread.has(row));
  if (missing.length || extra.length) {
    throw new Error(
      `${file}: PDF has ${reread.size} rows, data has ${built.size}.\nMissing: ${missing.slice(0, 5).join(' ; ')}\nExtra: ${extra.slice(0, 5).join(' ; ')}`,
    );
  }

  // Every date in the notice must be a real day of the exam window, no duplicates dropped.
  const dateTokens = raw.match(/\d{2}-\d{2}-\d{4}/g) ?? [];
  if (payload.exams.length !== dateTokens.length) {
    throw new Error(`${file}: ${payload.exams.length} rows but the PDF has ${dateTokens.length} exam dates.`);
  }
  for (const exam of payload.exams) {
    const [y, m, d] = exam.isoDate.split('-').map(Number);
    const day = new Date(Date.UTC(y, m - 1, d));
    if (day.getUTCFullYear() !== y || day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d) {
      throw new Error(`${file}: ${exam.code} has an impossible date ${exam.isoDate}.`);
    }
    if (payload.shiftTimings[exam.shift] !== exam.time) {
      throw new Error(`${file}: ${exam.code} shift "${exam.shift}" has time "${exam.time}".`);
    }
    const indexed = payload.byCode[exam.code] ?? [];
    if (!indexed.some((row) => key(row) === key(exam))) {
      throw new Error(`${file}: ${exam.code} is missing from byCode.`);
    }
  }

  // Subject names must be plain names, never bled into page furniture.
  const junk = /Page \d+ of|Degree Course|Subj Code|Semester \d|Shift|F\. No\.|Controller/;
  const badName = payload.exams.find((exam) => junk.test(exam.name) || exam.name.length < 3);
  if (badName) throw new Error(`${file}: suspicious subject name "${badName.name}" for ${badName.code}.`);

  console.log(
    `${file}: ${payload.exams.length} rows, ${payload.totalUniqueCodes} codes, ` +
      `matches the PDF row for row. ${payload.title} · ${payload.noticeNumber} · ${payload.noticeDate}`,
  );
}

// Any text the scanner did not turn into a row must be page furniture only,
// never a subject code sitting next to a date.
for (let i = 0; i < leftover.length; i++) {
  const next = leftover.slice(i, i + 25);
  if (next.some(isDate) && next.some((t) => /^[A-Z][A-Z0-9]{3,}$/.test(t))) {
    throw new Error(`Scanner left an unused row-looking run of text: ${next.join(' ')}`);
  }
}

console.log(`Leftover text is page furniture only (${leftover.length} tokens, e.g. "${leftover.slice(0, 12).join(' ')}")${EM_DASH}`);
console.log('datesheet OK');
