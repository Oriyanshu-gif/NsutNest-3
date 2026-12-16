import { NextRequest, NextResponse } from 'next/server';
import { load } from 'cheerio';
import {
  findLink,
  pageText,
  readImsFrames,
  readImsSession,
  requestIms,
  rotateImsSession,
  sessionMatchesId,
  type ImsHttpPage,
  type ImsHttpSession,
  clearImsSession,
  readImsSessionFrom,
} from '../../../../lib/ims-http';
import { isCaptchaFailure, loginFailureMessage, safeUpstreamError } from '../../../../lib/ims-auth-errors';
import { rateLimit, requestKey } from '../../../../lib/rate-limit';
import {
  confirmationResponse,
  findOption,
  loadAttendancePages,
  readControls,
  submitAttendance,
} from '../../../../lib/ims-attendance-flow';
import { resolveSemester, resolveYear } from '../../../../lib/ims-period';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** A sign-in drives several real portal pages; the default limit cuts it short. */
export const maxDuration = 60;

/**
 * Login attempts are the expensive, abuse-prone part of the flow: each one drives
 * a real portal login. A short window stops credential-stuffing bursts while
 * still leaving room for a mistyped CAPTCHA or password.
 */
const LOGIN_LIMIT = { limit: 12, windowMs: 5 * 60_000 };

/**
 * Saves the authenticated My Profile link while the post-login pages are already
 * in hand. Without it the profile route would have to rediscover the link from
 * frames later; the link is session-encrypted and cannot be constructed.
 */
function rememberProfileLink(session: ImsHttpSession, pages: ImsHttpPage[]) {
  if (session.profileUrl) return;
  try {
    const link = findLink(pages, /^(?:my\s+)?(?:student\s+)?profile$/i);
    if (link) session.profileUrl = link.url;
  } catch {
    // A malformed profile link must not break the attendance login.
  }
}

async function navigateAfterLogin(session: ImsHttpSession, loginResponse: ImsHttpPage) {
  // Stop the post-login walk once both links the session needs are on screen:
  // crawling the remaining frames only delays the CAPTCHA-to-attendance path.
  let pages = await readImsFrames(
    session, loginResponse.url, undefined, 24, loginResponse,
    current => Boolean(findLink(current, /^My Activities$/i)) && Boolean(findLink(current, /^(?:my\s+)?(?:student\s+)?profile$/i)),
  );
  rememberProfileLink(session, [{ url: loginResponse.url, html: loginResponse.html }, ...pages]);
  const activities = findLink(pages, /^My Activities$/i);
  if (!activities) throw new Error('Login succeeded, but the IMS My Activities link was not found in its returned pages.');
  session.activitiesUrl = activities.url;

  const activitiesPage = await requestIms(session, activities.url, { referer: activities.page.url });
  // Fast path: My Attendance link is often directly on activitiesPage without needing to crawl its subframes
  let attendance = findLink([activitiesPage], /^My Attendance$/i);
  if (!attendance) {
    pages = await readImsFrames(session, activitiesPage.url, activities.page.url, 12, activitiesPage, current => Boolean(findLink(current, /^My Attendance$/i)));
    rememberProfileLink(session, pages);
    attendance = findLink(pages, /^My Attendance$/i);
  } else {
    rememberProfileLink(session, [activitiesPage]);
  }
  if (!attendance) throw new Error('The IMS attendance link is not available after opening My Activities.');

  const attendancePage = await requestIms(session, attendance.url, { referer: attendance.page.url });
  // Fast path: If the attendance dropdown controls are directly on attendancePage, skip walking subframes
  if (readControls([attendancePage])) {
    pages = [attendancePage];
  } else {
    pages = await readImsFrames(session, attendancePage.url, attendance.page.url, 12, attendancePage, current => Boolean(readControls(current)));
  }
  rememberProfileLink(session, pages);
  session.navigationUrls = [...new Set([attendancePage.url, ...pages.map(page => page.url)])];
  return pages;
}

export async function POST(request: NextRequest) {
  const limited = rateLimit(`ims-attendance:${requestKey(request)}`, LOGIN_LIMIT);
  if (!limited.allowed) {
    return NextResponse.json(
      { error: `Too many sign-in attempts. Wait ${limited.retryAfterSeconds} seconds and try again.` },
      { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(limited.retryAfterSeconds) } },
    );
  }

  let body: {
    sessionId?: string;
    roll?: string;
    password?: string;
    captcha?: string;
    academicYear?: string;
    semester?: string;
    confirmChoices?: boolean;
  };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request.' }, { status: 400 }); }
  const session = readImsSessionFrom(request);
  // Binding the body to the cookie's random session id stops a request from
  // driving someone else's half-finished login.
  if (!sessionMatchesId(session, body.sessionId)) {
    return NextResponse.json({ error: 'This CAPTCHA session expired. Refresh the CAPTCHA and try again.' }, { status: 400 });
  }

  try {
    if (session.stage === 'login') {
      if (!body.roll?.trim() || !body.password || !body.captcha?.trim()) {
        return NextResponse.json({ error: 'Enter your IMS ID, password and CAPTCHA.' }, { status: 400 });
      }
      const fields = session.loginFields;
      if (!fields || !session.loginAction) throw new Error('The IMS login form expired. Refresh the CAPTCHA and try again.');
      const names = Object.keys(fields);
      const userName = names.find(name => /roll|user.?id|username|student.?id|userid|enrol|^uid$/i.test(name))
        ?? names.find(name => !/pass|pwd|cap|rand|^f$|^fy$|^comp$/i.test(name));
      const passwordName = names.find(name => /pass(word)?|passwd|pwd/i.test(name));
      const capName = names.find(name => /^cap(tcha)?$/i.test(name)) ?? names.find(name => /security.?number|captcha/i.test(name)) ?? 'cap';
      if (!userName || !passwordName) throw new Error('Could not identify the IMS login fields.');
      const submission = new URLSearchParams(fields);
      submission.set(userName, body.roll.trim());
      submission.set(passwordName, body.password);
      submission.set(capName, body.captcha.trim());
      submission.set('login', 'Login');
      submission.set('logintype', 'student');
      const loginPage = await requestIms(session, session.loginAction, {
        method: session.loginMethod === 'get' ? 'GET' : 'POST',
        referer: session.loginUrl,
        body: submission,
      });
      const loginHtml = load(loginPage.html);
      const loginFormStillVisible = loginHtml('input[type=password]').length > 0;
      if (loginFormStillVisible) {
        const errorText = loginHtml('[role=alert], .error, .error-message, .errormsg, font[color=red]')
          .toArray().map(element => loginHtml(element).text().replace(/\s+/g, ' ').trim())
          .filter(text => text && !/to activate your login account,?\s*please click on generate new password/i.test(text))
          .join(' ');
        const message = loginFailureMessage(errorText);
        // Tells the client a misread CAPTCHA is worth another automatic try.
        const response = NextResponse.json({ error: message, captchaFailed: isCaptchaFailure(errorText) }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
        clearImsSession(response);
        return response;
      }

      session.studentRoll = body.roll.trim();
      // Authentication is complete. These form fields are no longer used, and
      // dropping them leaves room in the session cookie for the My Profile link.
      delete session.loginFields;
      delete session.loginAction;
      delete session.loginMethod;
      const profileText = pageText(loginPage.html);
      const pages = await navigateAfterLogin(session, { url: loginPage.url, html: loginPage.html });
      const controls = readControls(pages);
      if (!controls) throw new Error('Could not identify the academic-year and semester dropdowns returned by IMS.');
      const portalText = `${profileText}\n${pages.map(page => pageText(page.html)).join('\n')}`;
      const year = resolveYear(controls.academicYear.options, portalText);
      const semester = resolveSemester(controls.semester.options, portalText, body.roll);
      session.stage = 'attendance';
      // Fresh id across the authentication boundary (session-fixation defence).
      // The confirmation response below hands the new id back to the client.
      rotateImsSession(session);
      session.academicYearValue = year?.value;
      session.semesterValue = semester?.value;
      if (!year || !semester) {
        const missing = [!year && 'academic year', !semester && 'semester'].filter(Boolean).join(' and ');
        return confirmationResponse(
          session,
          controls,
          year,
          semester,
          `IMS did not identify the current ${missing} unambiguously. Confirm ${missing} using the options shown by the portal.`,
        );
      }
      return await submitAttendance(session, controls, year, semester);
    }

    // A session that logged in as one student must not be reused for another.
    if (session.studentRoll && body.roll && body.roll.trim().toUpperCase() !== session.studentRoll.toUpperCase()) {
      return NextResponse.json(
        { error: 'This sign-in session belongs to a different IMS account. Refresh the CAPTCHA and sign in again.' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    if (!body.confirmChoices) return NextResponse.json({ error: 'Confirm the academic year and semester choices to continue.' }, { status: 400 });
    const pages = await loadAttendancePages(session);
    const controls = readControls(pages);
    if (!controls) throw new Error('The IMS academic-year and semester dropdowns are no longer available. Refresh the login session and try again.');
    const year = findOption(controls.academicYear, body.academicYear || session.academicYearValue || '');
    const semester = findOption(controls.semester, body.semester || session.semesterValue || '');
    if (!year || !semester) {
      return confirmationResponse(
        session,
        controls,
        year,
        semester,
        'Choose an academic year and semester from the options currently shown by NSUT IMS.',
      );
    }
    session.academicYearValue = year.value;
    session.semesterValue = semester.value;
    return await submitAttendance(session, controls, year, semester);
  } catch (error) {
    const safe = safeUpstreamError(error);
    const response = NextResponse.json({
      error: safe.message,
    }, { status: safe.status, headers: { 'Cache-Control': 'no-store' } });
    clearImsSession(response);
    return response;
  }
}
