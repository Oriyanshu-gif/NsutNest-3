/**
 * Streams one IMS notice document.
 *
 * imsnsit.org serves its notice files only to requests that carry a Referer from
 * its own notice page, and refuses every direct link otherwise. So notices link
 * here, and this route repeats the request server-side with that Referer in place.
 */
import { NextResponse } from "next/server";
import { IMS_ATTACH_PREFIX, IMS_NOTICES_URL, USER_AGENT } from "../../../lib/notices";
import { rateLimit, requestKey } from "../../../lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Shared by every visitor, so the budget only has to stop bulk scraping. */
const FILE_LIMIT = { limit: 60, windowMs: 60_000 };

/** A notice is a PDF or a scan; anything else is not a document we proxy. */
const DOCUMENT_TYPE = /^(?:application\/pdf|image\/(?:png|jpe?g|gif|webp)|text\/plain)\b/i;
const INLINE_TYPE = /^(?:application\/pdf|image\/)/i;
const MAX_BYTES = 20_000_000;
const MAX_REDIRECTS = 3;

/**
 * A redirect the portal issues must stay on the portal. Without this check the
 * proxy could be walked off imsnsit.org and made to fetch an arbitrary host.
 */
function nextHop(location: string, base: string): string | null {
  try {
    const url = new URL(location, base);
    return url.protocol === "https:" && /(^|\.)imsnsit\.org$/i.test(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}

async function fetchNotice(startUrl: string): Promise<Response | null> {
  let url: string | null = startUrl;
  for (let hop = 0; url && hop <= MAX_REDIRECTS; hop++) {
    const res: Response = await fetch(url, {
      headers: { referer: IMS_NOTICES_URL, "user-agent": USER_AGENT },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    const location: string | null = res.headers.get("location");
    // A redirect that leaves the portal (or has no target) is refused outright.
    url = location ? nextHop(location, url) : null;
  }
  return null;
}

export async function GET(request: Request) {
  const url = new URL(request.url).searchParams.get("u");

  // Only the university's own notice endpoint is ever proxied, so this cannot be
  // pointed at an arbitrary host.
  if (!url || !url.startsWith(IMS_ATTACH_PREFIX)) {
    return NextResponse.json({ error: "Missing or unknown notice reference." }, { status: 400 });
  }

  const limited = rateLimit(`notice-file:${requestKey(request)}`, FILE_LIMIT);
  if (!limited.allowed) {
    return NextResponse.json(
      { error: "Too many notice downloads. Wait a moment and try again." },
      { status: 429, headers: { "retry-after": String(limited.retryAfterSeconds) } },
    );
  }

  try {
    const res = await fetchNotice(url);
    if (!res || !res.ok) {
      return NextResponse.json({ error: "The IMS server did not serve this notice." }, { status: 502 });
    }

    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_BYTES) {
      return NextResponse.json({ error: "This notice is too large to open here." }, { status: 502 });
    }

    // A refused request still comes back HTTP 200 with a sentence instead of a file
    // ("Invalid operation" without a Referer, "sorry" from a foreign one).
    const isRefusal =
      body.length < 256 && /^[\x20-\x7e\s]*$/.test(body.toString("latin1"));
    if (isRefusal) {
      return NextResponse.json(
        { error: "The IMS server did not serve this notice. It may have expired - open it on imsnsit.org instead." },
        { status: 502 },
      );
    }

    // Never echo the upstream content type: the response is same-origin, so an
    // HTML answer rendered inline would run on this site. Only a PDF or an image
    // is opened inline; everything else is a download.
    const upstream = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const isDocument = DOCUMENT_TYPE.test(upstream);
    const contentType = isDocument ? upstream : "application/octet-stream";

    return new NextResponse(new Uint8Array(body), {
      headers: {
        "content-type": contentType,
        "content-disposition": `${INLINE_TYPE.test(contentType) ? "inline" : "attachment"}; filename="ims-notice"`,
        "x-content-type-options": "nosniff",
        // A document opened inline must still be openable by the browser's own
        // viewer, so only downloads get the extra sandbox.
        ...(INLINE_TYPE.test(contentType) ? {} : { "content-security-policy": "sandbox; default-src 'none'" }),
        // A token never changes, and a given document is immutable.
        "cache-control": "public, max-age=604800, immutable",
      },
    });
  } catch {
    // Upstream detail (status, host, stack) stays on the server.
    return NextResponse.json({ error: "Could not reach the IMS server for this notice." }, { status: 502 });
  }
}
