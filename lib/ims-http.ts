import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { load } from 'cheerio';
import type { NextRequest, NextResponse } from 'next/server';

export const IMS_BASE_URL = 'https://www.imsnsit.org/imsnsit/';
export const IMS_COOKIE_NAME = 'nsutnest_ims';
/**
 * The same session token, for callers that cannot hold a cross-site cookie: the
 * bundled Android app serves its pages from https://localhost, so a
 * SameSite cookie is never sent on its way back to this server.
 */
export const IMS_TOKEN_HEADER = 'x-ims-session';
export const IMS_SESSION_SECONDS = 180;

export type ImsHttpSession = {
  id: string;
  cookies: Record<string, string>;
  stage: 'login' | 'attendance';
  loginUrl: string;
  loginAction?: string;
  loginMethod?: 'get' | 'post';
  loginFields?: Record<string, string>;
  navigationUrls?: string[];
  /** Authenticated My Profile link, captured at login for the profile route. */
  profileUrl?: string;
  /** Authenticated My Activities link, captured at login for timetable discovery. */
  activitiesUrl?: string;
  studentRoll?: string;
  /** The frame that carries the attendance form, so a refresh can skip the crawl. */
  attendanceControlsUrl?: string;
  academicYearValue?: string;
  semesterValue?: string;
};

export type ImsHttpPage = { url: string; html: string };

const SEALED_PREFIX = 'v1.';
const MISSING_SECRET = 'IMS_SESSION_SECRET is not set; refusing to handle IMS session cookies.';
let warnedMissingSecret = false;

/**
 * The cookie carries the student's live IMS cookies, so it is sealed with
 * AES-256-GCM instead of being a readable, forgeable JSON blob. The key comes
 * from IMS_SESSION_SECRET. Production fails closed without it: an unsigned
 * cookie would let anyone forge a signed-in session. Local dev keeps the
 * readable format so `next dev` works with no setup.
 */
const isProduction = () => process.env.NODE_ENV === 'production';

function sessionKey(): Buffer | null {
  const secret = process.env.IMS_SESSION_SECRET;
  return secret ? createHash('sha256').update(secret).digest() : null;
}

function seal(json: string): string | null {
  const key = sessionKey();
  if (!key) {
    if (isProduction()) {
      if (!warnedMissingSecret) {
        warnedMissingSecret = true;
        console.error('[ims] IMS_SESSION_SECRET is not set; refusing to mint IMS session cookies.');
      }
      throw new Error(MISSING_SECRET);
    }
    return null;
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return SEALED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function unseal(value: string): string | null {
  const key = sessionKey();
  if (!key) return null;
  const raw = Buffer.from(value.slice(SEALED_PREFIX.length), 'base64url');
  if (raw.length < 29) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function decodeCookie(value: string): ImsHttpSession | null {
  try {
    // Only sealed tokens are trusted whenever a key exists, and always in
    // production: a hand-written base64 blob must not be able to name its own
    // session id or portal cookies.
    const sealed = value.startsWith(SEALED_PREFIX);
    if (!sealed && (sessionKey() || isProduction())) return null;
    const json = sealed ? unseal(value) : Buffer.from(value, 'base64url').toString('utf8');
    if (!json) return null;
    const session = JSON.parse(json) as ImsHttpSession;
    if (!session.id || !session.cookies || !session.loginUrl || !['login', 'attendance'].includes(session.stage)) return null;
    return session;
  } catch {
    return null;
  }
}

export function readImsSession(value?: string): ImsHttpSession | null {
  return value ? decodeCookie(value) : null;
}

/** Cookie on the web, header from the app; both carry the same token. */
export function readImsSessionFrom(request: NextRequest): ImsHttpSession | null {
  return readImsSession(
    request.cookies.get(IMS_COOKIE_NAME)?.value ?? request.headers.get(IMS_TOKEN_HEADER) ?? undefined,
  );
}

export function setImsSession<T extends NextResponse>(response: T, session: ImsHttpSession): T {
  const value = encodeImsSession(session);
  response.cookies.set(IMS_COOKIE_NAME, value, imsCookieOptions());
  response.headers.set(IMS_TOKEN_HEADER, value);
  return response;
}

export function clearImsSession<T extends NextResponse>(response: T): T {
  response.cookies.set(IMS_COOKIE_NAME, '', { ...imsCookieOptions(), maxAge: 0 });
  response.headers.set(IMS_TOKEN_HEADER, '');
  return response;
}

export function encodeImsSession(session: ImsHttpSession): string {
  const json = JSON.stringify(session);
  const value = seal(json) ?? Buffer.from(json).toString('base64url');
  if (value.length > 3500) throw new Error('The temporary IMS session is too large to store safely. Refresh the CAPTCHA and try again.');
  return value;
}

/**
 * Ties a request body to the IMS session in the HttpOnly cookie. The session id
 * is random, so a body carrying someone else's id cannot drive this session.
 */
export function sessionMatchesId(session: ImsHttpSession | null, sessionId?: string): session is ImsHttpSession {
  return Boolean(session && sessionId && session.id === sessionId);
}

/**
 * Reissues the session id when the flow gains privilege (login succeeded).
 * Fixed session identifiers across an authentication boundary are what session
 * fixation attacks rely on; rotating on the transition removes that gap. The new
 * id is what the next response hands back, and the cookie is re-signed with it.
 */
export function rotateImsSession(session: ImsHttpSession): ImsHttpSession {
  session.id = randomUUID();
  return session;
}

export function imsCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict' as const,
    path: '/api/ims',
    maxAge: 12 * 60 * 60,
  };
}

function cookieHeaders(headers: Headers) {
  const extended = headers as Headers & { getSetCookie?: () => string[] };
  if (extended.getSetCookie) return extended.getSetCookie();
  const value = headers.get('set-cookie');
  return value ? value.split(/,(?=\s*[^;,=\s]+=)/) : [];
}

function captureCookies(headers: Headers, cookies: Record<string, string>) {
  for (const header of cookieHeaders(headers)) {
    const pair = header.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator > 0) cookies[pair.slice(0, separator).trim()] = pair.slice(separator + 1).trim();
  }
}

function cookieHeader(cookies: Record<string, string>) {
  return Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ');
}

function safeImsUrl(value: string, base: string): URL {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || !/(^|\.)imsnsit\.org$/i.test(url.hostname)) {
    throw new Error('The IMS portal returned an unexpected link. Refresh the CAPTCHA and try again.');
  }
  return url;
}

/**
 * A refused or dropped connection is usually momentary. One quick retry saves the
 * student from re-reading a CAPTCHA that never appeared; the second failure is
 * reported normally so an outage is not retried in a loop.
 */
async function fetchWithRetry(url: URL, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    const code = (error as { cause?: { code?: string } }).cause?.code ?? '';
    // A refused connection, a reset or a DNS hiccup is momentary and worth one
    // more try. A connect timeout means the host is unreachable, where a second
    // attempt only doubles how long the student waits for the CAPTCHA.
    if (!/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH/i.test(code)) throw error;
    await new Promise(resolve => setTimeout(resolve, 400));
    return await fetch(url, init);
  }
}

export async function requestIms(
  session: ImsHttpSession,
  path: string,
  options: { method?: 'GET' | 'POST'; referer?: string; body?: URLSearchParams } = {},
): Promise<{ url: string; html: string; contentType: string }> {
  let url = safeImsUrl(path, options.referer ?? IMS_BASE_URL);
  let method = options.method ?? 'GET';
  let body = options.body;
  if (method === 'GET' && body) {
    body.forEach((value, key) => url.searchParams.append(key, value));
    body = undefined;
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const headers = new Headers({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      Referer: options.referer ?? IMS_BASE_URL,
      Cookie: cookieHeader(session.cookies),
    });
    if (body) headers.set('Content-Type', 'application/x-www-form-urlencoded');
    const response = await fetchWithRetry(url, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(25000),
    });
    captureCookies(response.headers, session.cookies);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('The IMS portal returned an invalid redirect.');
      url = safeImsUrl(location, url.href);
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }
    if (!response.ok) throw new Error(`The IMS portal returned HTTP ${response.status}.`);
    return { url: url.href, html: await response.text(), contentType: response.headers.get('content-type') ?? '' };
  }
  throw new Error('The IMS portal redirected too many times.');
}

export async function requestImsImage(
  session: ImsHttpSession,
  path: string,
  referer: string,
): Promise<{ bytes: Buffer; contentType: string }> {
  let url = safeImsUrl(path, referer);
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await fetchWithRetry(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: referer,
        Cookie: cookieHeader(session.cookies),
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25000),
    });
    captureCookies(response.headers, session.cookies);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('The IMS portal returned an invalid CAPTCHA redirect.');
      url = safeImsUrl(location, url.href);
      continue;
    }
    if (!response.ok) throw new Error(`The IMS CAPTCHA returned HTTP ${response.status}.`);
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'image/jpeg',
    };
  }
  throw new Error('The IMS CAPTCHA redirected too many times.');
}

export async function readImsFrames(
  session: ImsHttpSession,
  url: string,
  referer = IMS_BASE_URL,
  maxPages = 24,
  initialPage?: ImsHttpPage,
  /** Called after each batch; returning true stops the walk early. */
  stopWhen?: (pages: ImsHttpPage[]) => boolean,
): Promise<ImsHttpPage[]> {
  const pages: ImsHttpPage[] = [];
  const queued: { url: string; referer: string }[] = [];
  const visited = new Set<string>();

  if (initialPage && (initialPage.url === url || !url)) {
    visited.add(initialPage.url);
    pages.push(initialPage);
    const $ = load(initialPage.html);
    $('frame[src], iframe[src]').each((_, element) => {
      const src = $(element).attr('src');
      if (!src || /^javascript:/i.test(src)) return;
      try {
        const frameUrl = safeImsUrl(src, initialPage.url).href;
        if (!visited.has(frameUrl)) queued.push({ url: frameUrl, referer: initialPage.url });
      } catch {
        // Frames hosted outside IMS are unrelated to the authenticated portal flow.
      }
    });
  } else {
    queued.push({ url, referer });
  }

  while (queued.length && pages.length < maxPages) {
    // Concurrently fetch queued frames in batches to avoid slow serial round-trips
    const batch = queued.splice(0, Math.min(6, maxPages - pages.length));
    const results = await Promise.allSettled(
      batch.map(item => requestIms(session, item.url, { referer: item.referer }))
    );

    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      const page = result.value;
      if (visited.has(page.url)) continue;
      visited.add(page.url);
      pages.push({ url: page.url, html: page.html });
      const $ = load(page.html);
      $('frame[src], iframe[src]').each((_, element) => {
        const src = $(element).attr('src');
        if (!src || /^javascript:/i.test(src)) return;
        try {
          const frameUrl = safeImsUrl(src, page.url).href;
          if (!visited.has(frameUrl) && !queued.some(q => q.url === frameUrl)) {
            queued.push({ url: frameUrl, referer: page.url });
          }
        } catch {
          // Frames hosted outside IMS are unrelated to the authenticated portal flow.
        }
      });
    }
    // Callers usually need one thing from these pages (a link or the form
    // dropdowns). Once it is on screen, walking more frames only adds delay.
    if (stopWhen?.(pages)) break;
  }
  return pages;
}

/**
 * Makes a portal printout safe to drop into a same-origin <iframe srcDoc>.
 *
 * Both the admit card and the profile printout are portal HTML rendered inside
 * this site, so a script in them would run with this site's origin and could
 * read the remembered IMS password from storage. Neither printout needs
 * scripting, so every executable hook is removed and the document pins its own
 * restrictive policy as a second line of defence.
 */
export function sanitizePrintableHtml(html: string, pageUrl: string, baseHref = IMS_BASE_URL): string {
  const $ = load(html);
  $('script, noscript, object, embed, applet, iframe, frame').remove();
  $('*').each((_, element) => {
    const attributes = (element as { attribs?: Record<string, string> }).attribs;
    if (!attributes) return;
    for (const name of Object.keys(attributes)) {
      // Inline handlers and javascript: URLs are script execution by another name.
      if (/^on/i.test(name)) delete attributes[name];
      else if (/^(?:href|src|action|formaction|xlink:href)$/i.test(name) && /^\s*(?:javascript|vbscript):/i.test(attributes[name])) {
        delete attributes[name];
      }
    }
  });
  // Any remaining relative link must point at IMS rather than at this site.
  let base = baseHref;
  try {
    const url = new URL(pageUrl);
    if (/^https:$/.test(url.protocol) && /(^|\.)imsnsit\.org$/i.test(url.hostname)) base = url.href;
  } catch {
    // Keep the default portal base when the page URL is unusable.
  }
  $('base').remove();
  $('head').prepend(
    `<base href="${base}"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline' https://www.imsnsit.org; base-uri https://www.imsnsit.org">`,
  );
  return $.html();
}

export function pageText(html: string) {
  const $ = load(html);
  $('script, style, noscript').remove();
  return $.root().text().replace(/\s+/g, ' ').trim();
}

export function pageForms(html: string) {
  const $ = load(html);
  return $('form').toArray().map(form => {
    const fields = new URLSearchParams();
    $(form).find('input, select, textarea').each((_, element) => {
      const name = $(element).attr('name');
      if (!name || $(element).is(':disabled')) return;
      const tag = element.tagName.toLowerCase();
      const type = ($(element).attr('type') ?? '').toLowerCase();
      if (tag === 'input' && ['button', 'reset', 'image', 'file', 'checkbox', 'radio'].includes(type)) return;
      if (tag === 'input' && ['submit', 'button'].includes(type)) return;
      if (tag === 'select') {
        const selected = $(element).find('option:selected').first();
        const option = selected.length ? selected : $(element).find('option').first();
        fields.append(name, option.attr('value') ?? option.text().trim());
        return;
      }
      fields.append(name, $(element).val()?.toString() ?? '');
    });
    return { action: $(form).attr('action') ?? '', method: ($(form).attr('method') ?? 'get').toLowerCase(), fields, html: $.html(form) };
  });
}

export function findLink(pages: ImsHttpPage[], pattern: RegExp): { url: string; page: ImsHttpPage } | null {
  for (const page of pages) {
    const $ = load(page.html);
    let found: string | null = null;
    $('a').each((_, anchor) => {
      if (found) return;
      const text = $(anchor).text().replace(/\s+/g, ' ').trim();
      if (!pattern.test(text)) return;
      const href = $(anchor).attr('href');
      if (href && !/^javascript:/i.test(href)) found = href;
    });
    if (found) return { url: safeImsUrl(found, page.url).href, page };
  }
  return null;
}
