import type { NextConfig } from "next";

// The bundled Android build ships the pages inside the APK, so it needs a
// static export; the website keeps the normal server build.
const bundling = process.env.APP_EXPORT === "1";

const dev = process.env.NODE_ENV !== "production";

/**
 * The app is same-origin: pages, data JSON and API calls all live here, and the
 * IMS portal is only ever reached server-side. A strict policy therefore costs
 * nothing, and it keeps a stray injected element from loading a remote script,
 * framing the site or posting a form elsewhere. Next's own bootstrap is inline,
 * so `'unsafe-inline'` is needed for scripts; serving from a single origin means
 * that still leaves no third-party script reachable.
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  // 'self' rather than 'none': the admit card and profile printouts are shown in
  // same-origin <iframe srcdoc> frames, and a srcdoc document inherits this
  // policy - 'none' would refuse to load them and leave the print area blank.
  "frame-ancestors 'self'",
  "form-action 'self'",
  "img-src 'self' data: blob:",
  // globals.css imports the webfont stylesheet from Google Fonts, so those two
  // hosts are the only remote sources the site is allowed to load.
  "font-src 'self' data: https://fonts.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval' blob:" : ""}`,
  `connect-src 'self'${dev ? " ws: blob:" : ""}`,
  "worker-src 'self'",
  "manifest-src 'self'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  // Only honoured over HTTPS, which is how the site is served.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig: NextConfig = {
  outputFileTracingRoot: __dirname,
  // tesseract.js starts its own worker at runtime, so keep it unbundled, and
  // ship the digit model with the route that reads the IMS CAPTCHA.
  serverExternalPackages: ["tesseract.js"],
  outputFileTracingIncludes: {
    "/api/ims/session": ["./lib/tessdata/**", "./node_modules/tesseract.js-core/*.wasm", "./node_modules/tesseract.js-core/*.wasm.js"],
  },
  ...(bundling ? { output: "export", images: { unoptimized: true }, trailingSlash: true } : {}),
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
