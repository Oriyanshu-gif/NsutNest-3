import assert from 'node:assert/strict';
import { academicYearKey, expectedSemester, resolveSemester, resolveYear } from '../lib/ims-period';

// The portal's dropdowns after the Sem 3 -> Sem 4 rollover still list the old pair.
const yearOptions = [
  { value: '2025-26', label: '2025-26' },
  { value: '2026-27', label: '2026-27' },
];
const semesterOptions = Array.from({ length: 8 }, (_, index) => ({ value: String(index + 1), label: `${index + 1}` }));
const roll = '2025UME4077';

assert.equal(academicYearKey('2026/27'), '2026-2027');

// December: odd semester, AY 2026-27.
assert.equal(expectedSemester(roll, new Date('2026-12-04T10:00:00+05:30')), 3);
assert.equal(resolveSemester(semesterOptions, '', roll, new Date('2026-12-04T10:00:00+05:30'))?.value, '3');
assert.equal(resolveYear(yearOptions, '', new Date('2026-12-04T10:00:00+05:30'))?.value, '2026-27');

// January: the calendar moves to Sem 4 without the cached session being touched.
assert.equal(expectedSemester(roll, new Date('2027-01-10T10:00:00+05:30')), 4);
assert.equal(resolveSemester(semesterOptions, '', roll, new Date('2027-01-10T10:00:00+05:30'))?.value, '4');

// The portal's own "Current Semester" beats the calendar.
const portalText = 'My Profile Current Semester : 5 Academic Year : 2027-28';
assert.equal(resolveSemester(semesterOptions, portalText, roll, new Date('2027-09-01T10:00:00+05:30'))?.value, '5');

// A contradictory portal text is left for the student to confirm.
assert.equal(resolveSemester(semesterOptions, 'Current Semester : 3 Current Semester : 4', roll, new Date('2027-01-10T10:00:00+05:30')), null);

// The May-July break has no semester of its own.
assert.equal(expectedSemester(roll, new Date('2027-06-15T10:00:00+05:30')), null);
assert.equal(resolveSemester(semesterOptions, '', roll, new Date('2027-06-15T10:00:00+05:30')), null);

console.log('ims period: ok');
