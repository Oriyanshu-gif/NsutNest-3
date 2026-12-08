import { NextRequest, NextResponse } from 'next/server';
import { load } from 'cheerio';
import { subjectCodesFromTables, subjectNamesFromPages } from './ims-attendance-html';
import { parseAttendance } from './ims-attendance-parse';
import {
  pageText,
  readImsFrames,
  readImsSession,
  requestIms,
  type ImsHttpPage,
  type ImsHttpSession,
  clearImsSession,
  readImsSessionFrom,
  setImsSession,
} from './ims-http';
import { safeUpstreamError } from './ims-auth-errors';
import { academicYearKey, semesterNumber, resolveSemester, resolveYear } from './ims-period';

export { academicYearKey, semesterNumber } from './ims-period';

/**
 * The attendance submission flow and the cookie-only refresh handler.
 *
 * These live outside `app/api/.../route.ts` because Next.js only permits HTTP
 * method exports in a route file; the refresh route reuses this code.
 */

export type SelectOption = { value: string; label: string; rawValue: string };
export type SelectControl = { index: number; name: string; meta: string; options: SelectOption[] };
export type AttendanceControls = { page: ImsHttpPage; academicYear: SelectControl; semester: SelectControl };

export function readControls(pages: ImsHttpPage[]): AttendanceControls | null {
  for (const page of pages) {
    const $ = load(page.html);
    const selects = $('select').toArray().map((element, index) => {
      const select = $(element);
      const id = select.attr('id') ?? '';
      const name = select.attr('name') ?? '';
      const labelText = id ? $(`label[for="${id.replace(/"/g, '\\"')}"]`).text() : '';
      const meta = `${id} ${name} ${select.attr('aria-label') ?? ''} ${labelText}`.replace(/\s+/g, ' ').trim();
      const options = select.find('option:not(:disabled)').toArray()
        .map(option => {
          const item = $(option);
          const label = item.text().replace(/\s+/g, ' ').trim();
          const rawValue = item.attr('value') ?? '';
          return { value: rawValue || label, rawValue, label };
        })
        .filter(option => option.label && !/^(?:select|choose|please select)\b|^--+|^all$/i.test(option.label));
      return { index, name, meta, options };
    });
    const explicitYear = selects.filter(select => /academic.?year|academic.?session|\bay\b|year|session/i.test(select.meta));
    const explicitSemester = selects.filter(select => /semester|\bsem\b|sem(?:ester)?(?:id|no|value|code)/i.test(select.meta));
    const yearShaped = selects.filter(select => select.options.some(option => academicYearKey(option.label) || academicYearKey(option.value)));
    const semesterShaped = selects.filter(select => select.options.length > 0 && select.options.every(option => semesterNumber(option.label) || semesterNumber(option.value)));
    const year = explicitYear.length === 1 ? explicitYear[0] : explicitYear.length === 0 && yearShaped.length === 1 ? yearShaped[0] : null;
    const semester = explicitSemester.length === 1 ? explicitSemester[0] : explicitSemester.length === 0 && semesterShaped.length === 1 ? semesterShaped[0] : null;
    if (year && semester && year.index !== semester.index) return { page, academicYear: year, semester };
  }
  return null;
}

/**
 * Collects the pages that carry the attendance dropdowns.
 *
 * `navigationUrls` holds every page and frame reached during login, so loading
 * all of them walks dozens of portal responses for nothing. The attendance form
 * is normally in the first URL's frames, so stop as soon as the controls are on
 * screen — that keeps a refresh to a couple of requests instead of a batch that
 * outlives the serverless timeout and looks like a dead button to the student.
 */
export async function loadAttendancePages(session: ImsHttpSession, maxPages = 12) {
  if (!session.navigationUrls?.length) throw new Error('The IMS attendance session is missing. Refresh the CAPTCHA and try again.');
  const pages: ImsHttpPage[] = [];
  const add = (page: ImsHttpPage) => {
    if (!pages.some(existing => existing.url === page.url)) pages.push(page);
  };
  const done = () => Boolean(readControls(pages)) || looksSignedOut(pages);

  // The form page learned during sign-in or the last refresh: one request
  // instead of a frame crawl. A portal that moved it falls through below.
  if (session.attendanceControlsUrl) {
    try {
      const page = await requestIms(session, session.attendanceControlsUrl, { referer: session.navigationUrls[0] });
      add({ url: page.url, html: page.html });
      if (done()) return pages;
    } catch {
      // Stale link; the crawl below rediscovers it.
    }
  }

  // The pages reached during sign-in already include the attendance form. Ask
  // for them together: walking each one's frames in turn was the whole wait.
  const known = session.navigationUrls.slice(0, 4);
  const direct = await Promise.allSettled(
    known.map(url => requestIms(session, url, { referer: session.navigationUrls?.[0] ?? session.loginUrl })),
  );
  for (const result of direct) {
    if (result.status === 'fulfilled') add({ url: result.value.url, html: result.value.html });
  }
  if (done()) return pages;

  for (const url of session.navigationUrls) {
    // Stop the frame walk the moment the dropdowns (or the portal's login form)
    // are in hand, so a refresh is a couple of requests, not dozens.
    const loaded = await readImsFrames(
      session,
      url,
      undefined,
      maxPages,
      undefined,
      current => Boolean(readControls(current)) || looksSignedOut(current),
    );
    for (const page of loaded) add(page);
    if (done()) break;
  }
  return pages;
}

/** True when IMS replaced a page with its own login form (upstream session gone). */
export function looksSignedOut(pages: ImsHttpPage[]) {
  return pages.some(page => /<input[^>]+type=["']?password/i.test(page.html));
}

/**
 * Asks the browser to pick the academic year and semester itself.
 *
 * Used both after a fresh login and when a cached refresh finds the portal on a
 * different period, so the student confirms a pair instead of signing in again.
 */
export function confirmationResponse(
  session: ImsHttpSession,
  controls: AttendanceControls,
  academicYear: SelectOption | null,
  semester: SelectOption | null,
  message: string,
) {
  const response = NextResponse.json({
    needsConfirmation: true,
    sessionId: session.id,
    academicYearOptions: controls.academicYear.options.map(({ value, label }) => ({ value, label })),
    semesterOptions: controls.semester.options.map(({ value, label }) => ({ value, label })),
    suggested: { academicYear: academicYear?.value ?? '', semester: semester?.value ?? '' },
    required: { academicYear: !academicYear, semester: !semester },
    message,
  }, { headers: { 'Cache-Control': 'no-store' } });
  setImsSession(response, session);
  return response;
}

export function findOption(control: SelectControl, value: string) {
  return control.options.find(option => option.value === value || option.rawValue === value || option.label === value) ?? null;
}

function clean(value: string) { return value.replace(/\s+/g, ' ').trim(); }

function resultTables(pages: ImsHttpPage[]) {
  for (const page of pages) {
    const $ = load(page.html);
    const tables = $('table').toArray().map(table => $(table).find('tr').toArray().map(row => $(row).find('th, td').toArray().map(cell => $(cell).text().replace(/\u00a0/g, ' ').trim())));
    if (tables.some(table => table.some(row => clean(row[0] ?? '').toLowerCase() === 'days'))) return tables;
  }
  return [];
}

export async function submitAttendance(
  session: ImsHttpSession,
  controls: AttendanceControls,
  year: SelectOption,
  semester: SelectOption,
) {
  const $ = load(controls.page.html);
  const yearElement = $('select').eq(controls.academicYear.index);
  const form = yearElement.closest('form');
  if (!form.length) throw new Error('The IMS attendance dropdowns are not inside a form that can be submitted.');
  const fields = new URLSearchParams();
  form.find('input, select, textarea').each((_, element) => {
    const item = $(element);
    const name = item.attr('name');
    if (!name || item.is(':disabled')) return;
    if (element.tagName.toLowerCase() === 'select') {
      const selected = name === controls.academicYear.name ? year : name === controls.semester.name ? semester : null;
      const option = selected
        ? selected
        : (() => {
            const selectedOption = item.find('option:selected').first();
            const fallback = selectedOption.length ? selectedOption : item.find('option').first();
            const label = fallback.text().trim();
            const value = fallback.attr('value') ?? '';
            return { value: value || label, rawValue: value, label };
          })();
      fields.append(name, option.rawValue || option.value);
      return;
    }
    const type = (item.attr('type') ?? '').toLowerCase();
    if (['button', 'reset', 'image', 'file', 'checkbox', 'radio'].includes(type)) return;
    if (type === 'submit') return;
    fields.append(name, item.val()?.toString() ?? '');
  });
  const submit = form.find('input[type=submit], input[type=button], button[type=submit], button:not([type])').first();
  const submitName = submit.attr('name');
  if (submitName) fields.append(submitName, submit.attr('value') ?? submit.text().trim());
  // Remember the form page so the next refresh skips the frame crawl.
  session.attendanceControlsUrl = controls.page.url;
  const action = new URL(form.attr('action') || controls.page.url, controls.page.url).href;
  const method = (form.attr('method') ?? 'get').toLowerCase();
  const page = await requestIms(session, action, {
    method: method === 'post' ? 'POST' : 'GET',
    referer: controls.page.url,
    body: fields,
  });
  // Fast path: in IMS, the attendance table is almost always returned in the direct response.
  // Checking it first avoids re-requesting page.url and crawling subframes.
  let tables = resultTables([{ url: page.url, html: page.html }]);
  let resultPages = [{ url: page.url, html: page.html }];
  if (!tables.length) {
    const pages = await readImsFrames(session, page.url, controls.page.url, 12, page);
    resultPages = [{ url: page.url, html: page.html }, ...pages];
    tables = resultTables(resultPages);
  }
  if (!tables.length) throw new Error('The IMS response did not contain attendance tables. The portal may require browser-side form logic or its layout may have changed.');
  const subjectCodes = subjectCodesFromTables(tables);
  const pageNames = subjectNamesFromPages(resultPages, tables, subjectCodes);
  const result = parseAttendance(tables, year.label, session.studentRoll, pageNames);
  if (!result.subjects.length || !result.subjects.some(subject => subject.held > 0 || subject.percent > 0)) {
    throw new Error('IMS opened, but no cumulative attendance rows could be parsed. The portal table layout may have changed.');
  }
  const response = NextResponse.json({
    ...result,
    academicYear: year.label,
    selectedSemester: semester.label,
  }, { headers: { 'Cache-Control': 'no-store' } });
  setImsSession(response, session);
  return response;
}

/** Reuse the IMS authenticated cookies; no password or CAPTCHA on a valid session. */
export async function refreshImsAttendance(request: NextRequest) {
  const session = readImsSessionFrom(request);
  if (!session || session.stage !== 'attendance' || !session.studentRoll || !session.navigationUrls?.length) {
    // Not an error the student caused: the saved session is simply gone, so the
    // client only has to offer the CAPTCHA. `needsLogin` is what drives that.
    return NextResponse.json(
      { error: 'Your IMS session ended. Enter the CAPTCHA to refresh attendance.', needsLogin: true },
      { status: 401 },
    );
  }
  try {
    const pages = await loadAttendancePages(session);
    // IMS answers an expired session with its login form.
    if (looksSignedOut(pages)) {
      const response = NextResponse.json({ error: 'Your IMS session expired.', needsLogin: true }, { status: 401 });
      clearImsSession(response);
      return response;
    }
    const controls = readControls(pages);
    if (!controls) {
      // No dropdowns means this cached session cannot be driven any further, so
      // the client is told to start a fresh sign-in rather than left with a
      // button that silently does nothing.
      const response = NextResponse.json({ error: 'The saved IMS session can no longer be used.', needsLogin: true }, { status: 401 });
      clearImsSession(response);
      return response;
    }
    // The portal's own "current academic year / semester" wins over the pair
    // cached with the session: after a rollover IMS still lists the old option,
    // so trusting the cache would keep serving last semester's attendance.
    const portalText = pages.map(page => pageText(page.html)).join('\n');
    const year = resolveYear(controls.academicYear.options, portalText)
      ?? findOption(controls.academicYear, session.academicYearValue || '');
    const semester = resolveSemester(controls.semester.options, portalText, session.studentRoll ?? '')
      ?? findOption(controls.semester, session.semesterValue || '');
    if (!year || !semester) {
      // The portal moved to a period NSUT Nest cannot identify on its own: offer
      // the choices instead of forcing a whole new login.
      return confirmationResponse(session, controls, year, semester, 'IMS reports a different attendance period. Confirm the academic year and semester.');
    }
    const previousYear = findOption(controls.academicYear, session.academicYearValue || '');
    const previousSemester = findOption(controls.semester, session.semesterValue || '');
    const changed = previousYear?.value !== year.value || previousSemester?.value !== semester.value;
    session.academicYearValue = year.value;
    session.semesterValue = semester.value;
    try {
      return await submitAttendance(session, controls, year, semester);
    } catch (error) {
      // A new semester can be listed before IMS publishes any attendance rows for
      // it. In that window the previous period is still the useful answer.
      const emptyNewPeriod = /no cumulative attendance rows/i.test((error as Error)?.message ?? '');
      if (!changed || !emptyNewPeriod || !previousYear || !previousSemester) throw error;
      session.academicYearValue = previousYear.value;
      session.semesterValue = previousSemester.value;
      return await submitAttendance(session, controls, previousYear, previousSemester);
    }
  } catch (error) {
    const safe = safeUpstreamError(error);
    return NextResponse.json({ error: safe.message, needsLogin: true }, { status: 401 });
  }
}
