// Hale Morrison – web server, news API and journal publishing system
// Zero dependencies: runs on Node.js 18+ with built-in modules only.
//   npm run dev   → restarts automatically when you save a file
//   npm start     → normal run

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = __dirname;
const DATA = path.join(ROOT, "data");
const UPLOADS = path.join(ROOT, "uploads");
for (const d of [DATA, UPLOADS]) fs.mkdirSync(d, { recursive: true });

// ---------- 1. Settings from .env (never sent to the browser) ----------
function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv();

const PORT = Number(process.env.PORT) || 3000;
const KEY = (process.env.GUARDIAN_API_KEY || "").trim();
const HAS_KEY = KEY && !KEY.includes("paste-your-key");
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").trim();
const ADMIN_ON = ADMIN_PASSWORD.length >= 8;
const RESEND_KEY = (process.env.RESEND_API_KEY || "").trim();
const MAIL_ON = RESEND_KEY.startsWith("re_");
const ENQUIRY_TO = (process.env.ENQUIRY_TO || "halemorrison2@gmail.com").trim();
const BEHIND_PROXY = Boolean(process.env.RENDER || process.env.TRUST_PROXY === "1");
const LIMITS = { perIpHour: 5, perEmailDay: 3, globalHour: 20, globalDay: 80 }; // Resend free plan allows 100/day
const MAIL_FROM = (process.env.MAIL_FROM || "Hale Morrison Website <onboarding@resend.dev>").trim();

// ---------- 2. Small JSON "database" ----------
const ARTICLES = path.join(DATA, "articles.json");
const SUBSCRIBERS = path.join(DATA, "subscribers.json");
const ENQUIRIES = path.join(DATA, "enquiries.json");
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
function writeJSON(f, v) { const tmp = f + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(v, null, 2)); fs.renameSync(tmp, f); }

const CATEGORIES = ["Corporate & Commercial", "Litigation & Dispute Resolution", "Banking & Finance", "Private Wealth & Estate Planning", "Real Estate & Property", "Regulatory & Compliance"];
const STATUSES = ["draft", "scheduled", "published"];

// Is an article visible to the public right now?
const isLive = (a) => (a.status === "published" || a.status === "scheduled") && new Date(a.publishAt) <= new Date();
const publicStatus = (a) => (a.status === "scheduled" && isLive(a) ? "published" : a.status);
const summary = ({ body, ...rest }) => rest;
const slugify = (t) => t.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "article";

function cleanArticle(input, existing = {}) {
  const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const a = {
    ...existing,
    title: str(input.title, 200),
    category: CATEGORIES.includes(input.category) ? input.category : "",
    author: str(input.author, 80),
    excerpt: str(input.excerpt, 600),
    body: str(input.body, 60000),
    cover: str(input.cover, 300),
    coverAlt: str(input.coverAlt, 200),
    readMins: Math.min(60, Math.max(1, parseInt(input.readMins, 10) || Math.ceil(str(input.body, 60000).split(/\s+/).length / 200))),
    featured: Boolean(input.featured),
    status: STATUSES.includes(input.status) ? input.status : "draft",
    publishAt: input.publishAt && !isNaN(new Date(input.publishAt)) ? new Date(input.publishAt).toISOString() : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (!/^(img|uploads)\/[\w./-]+$/.test(a.cover) || a.cover.includes("..")) a.cover = "";
  const errors = [];
  if (!a.title) errors.push("Title is required.");
  if (!a.category) errors.push("Choose a category.");
  if (!a.author) errors.push("Choose an author.");
  if (a.status !== "draft" && !a.body) errors.push("Add the article text before publishing.");
  if (a.status === "scheduled" && new Date(a.publishAt) <= new Date()) errors.push("A scheduled date must be in the future.");
  return { a, errors };
}

// ---------- 3. Admin sessions ----------
const sessions = new Map(); // token -> expiry
const subHits = new Map();
const SESSION_MS = 8 * 60 * 60 * 1000;
const attempts = new Map(); // ip -> { n, until }

function safeEqual(a, b) {
  const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(x, y);
}
function getToken(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)hm_admin=([a-f0-9]{64})/);
  return m && sessions.get(m[1]) > Date.now() ? m[1] : null;
}

// ---------- 4. News (Guardian) ----------
const GUARDIAN = "https://content.guardianapis.com/search";
const QUERIES = [{ section: "law" }, { q: '(court OR ruling OR judge OR tribunal) AND (Germany OR EU OR "European Court")' }];
const CACHE_MS = 30 * 60 * 1000;
let cache = { at: 0, items: [] };
const stripTags = (s = "") => s.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
function categorise(text) {
  const t = text.toLowerCase();
  if (/germany|german|berlin|frankfurt|munich|\beu\b|european|brussels|karlsruhe/.test(t)) return "Germany & EU";
  if (/court|judge|ruling|verdict|tribunal|trial|appeal|supreme/.test(t)) return "Courts";
  if (/regulat|law|bill|legislation|act\b|watchdog|compliance/.test(t)) return "Regulation";
  return "Legal news";
}
async function fetchGuardian(params) {
  const url = new URL(GUARDIAN);
  Object.entries({ ...params, "order-by": "newest", "page-size": "10", "show-fields": "trailText", "api-key": KEY }).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Guardian API answered ${res.status}`);
  const data = await res.json();
  return (data.response?.results || []).map((r) => {
    const s = stripTags(r.fields?.trailText);
    if (!/^https:\/\/(www\.)?theguardian\.com\//.test(r.webUrl || "")) return null;
    return { title: r.webTitle, url: r.webUrl, date: r.webPublicationDate, summary: s, source: "The Guardian", category: categorise(`${r.webTitle} ${s}`) };
  });
}
async function getNews() {
  if (!HAS_KEY) throw new Error("No GUARDIAN_API_KEY in .env");
  if (Date.now() - cache.at < CACHE_MS && cache.items.length) return { ...cache, cached: true };
  const lists = await Promise.allSettled(QUERIES.map(fetchGuardian));
  const seen = new Set();
  const items = lists.flatMap((l) => (l.status === "fulfilled" ? l.value : [])).filter((i) => i && !seen.has(i.url) && seen.add(i.url)).sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 12);
  if (!items.length) { const err = lists.find((l) => l.status === "rejected"); throw err ? err.reason : new Error("No articles returned"); }
  cache = { at: Date.now(), items };
  return { ...cache, cached: false };
}

// ---------- 5. Helpers ----------
const clientIp = (req) => (BEHIND_PROXY && (req.headers["x-forwarded-for"] || "").split(",").pop().trim()) || req.socket.remoteAddress || "?";
const isHttps = (req) => BEHIND_PROXY && req.headers["x-forwarded-proto"] === "https";
// Browsers send Origin on POST; refuse posts that come from other websites (stops cross-site spam/CSRF).
function sameOrigin(req) {
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}
const CSP = ["default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", "font-src 'self' https://fonts.gstatic.com data:", "img-src 'self' data: blob:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self' mailto:", "object-src 'none'"].join("; ");
function securityHeaders(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", CSP);
  if (isHttps(req)) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}
// Explain network failures in plain words ("fetch failed" hides the real reason in err.cause)
function why(err) {
  const c = err && err.cause, code = (c && (c.code || c.errno)) || "";
  const map = { ENOTFOUND: "the computer could not look up api.resend.com (DNS / no internet)", ECONNREFUSED: "the connection was refused (firewall or proxy)", ECONNRESET: "the connection was cut off (firewall, VPN or antivirus)", ETIMEDOUT: "the connection timed out (firewall or slow network)", UND_ERR_CONNECT_TIMEOUT: "the connection timed out (firewall or slow network)", SELF_SIGNED_CERT_IN_CHAIN: "an antivirus or proxy is intercepting secure connections", UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "an antivirus or proxy is intercepting secure connections", CERT_HAS_EXPIRED: "a security certificate check failed (check the computer's date and time)" };
  if (err && err.name === "TimeoutError") return "Resend did not answer within 15 seconds";
  return map[code] ? `${map[code]} [${code}]` : `${err && err.message}${c ? ` – ${c.message || code}` : ""}`;
}
const redact = (t) => String(t).replace(/re_[A-Za-z0-9_]{6,}/g, "re_***");
const TYPES = { ".html": "text/html; charset=utf-8", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml", ".css": "text/css", ".js": "text/javascript", ".json": "application/json; charset=utf-8" };
function sendJSON(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error("Too large"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJSONBody(req, limit = 200 * 1024) {
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) throw Object.assign(new Error("Expected JSON"), { status: 415 });
  const buf = await readBody(req, limit);
  try { return JSON.parse(buf.toString("utf8") || "{}"); } catch { throw Object.assign(new Error("Invalid JSON"), { status: 400 }); }
}
function serveFile(res, file, cache) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": cache, "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).pipe(res);
}
function serveStatic(res, pathname) {
  let rel;
  try { rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname).replace(/^\/+/, ""); } catch { rel = ""; }
  const ext = path.extname(rel).toLowerCase();
  const allowed = rel && !rel.includes("\0") && !rel.split(/[\\/]/).some((seg) => seg.startsWith(".")) && TYPES[ext] && ext !== ".js" && (ext !== ".json" || rel.startsWith("i18n/")) &&
    (["index.html", "office.jpg", "wall.jpg"].includes(rel) || (/^i18n\/(de|fr)\.json$/.test(rel)) || ((rel.startsWith("img/") || rel.startsWith("uploads/")) && ext !== ".html" && !(rel.startsWith("uploads/") && ext === ".svg")));
  const file = path.normalize(path.join(ROOT, rel));
  if (!allowed || !file.startsWith(ROOT + path.sep)) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
  serveFile(res, file, rel === "index.html" ? "no-cache" : "max-age=3600");
}
const IMAGE_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const MAGIC = { ".jpg": [0xff, 0xd8, 0xff], ".png": [0x89, 0x50, 0x4e, 0x47], ".webp": [0x52, 0x49, 0x46, 0x46] };

// ---------- 6. Consultation enquiries (email via Resend's HTTPS API) ----------
const AREAS = {"corporate":"Corporate & M&A","disputes":"Dispute Resolution","employment":"Employment","property":"Commercial Property","banking":"Banking & Finance","ip":"Intellectual Property","private":"Private Client","family":"Family Law","residential":"Residential Property","probono":"Pro Bono","stateag":"Public Prosecutions & Regulatory Enforcement","securities":"Securities & Shareholder Litigation","inheritance":"Family Inheritance & Dispute Resolution","trade":"International Trade","capital":"Capital Markets","governance":"Corporate Advisory & Governance","levfin":"Leveraged Finance","immigration":"Immigration & Residence"};
const enqHits = new Map(); // ip -> [timestamps]
const mailLog = []; // { t, email } for global and per-address limits
const htmlEsc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function cleanEnquiry(b) {
  const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const e = {
    name: str(b.name, 120).replace(/[\r\n]+/g, " "), email: str(b.email, 200).replace(/\s/g, "").toLowerCase(), phone: str(b.phone, 40).replace(/[\r\n]+/g, " "),
    company: str(b.company, 160).replace(/[\r\n]+/g, " "), area: AREAS[b.area] ? b.area : "", method: ["Email", "Telephone", "Either"].includes(b.method) ? b.method : "",
    message: str(b.message, 1500), consent: b.consent === true,
  };
  const errors = [];
  if (!e.name) errors.push("Please enter your name.");
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(e.email)) errors.push("Please enter a valid email address.");
  if (e.phone.replace(/\D/g, "").length < 7) errors.push("Please enter a valid telephone number.");
  if (!e.area) errors.push("Please choose an area of legal assistance.");
  if (!e.method) errors.push("Please choose how we should contact you.");
  if (!e.message) errors.push("Please describe your matter briefly.");
  if (!e.consent) errors.push("Please confirm the privacy consent.");
  return { e, errors };
}
async function mailEnquiry(e) {
  if (!MAIL_ON) return { sent: false, reason: "No RESEND_API_KEY set" };
  const area = AREAS[e.area];
  const row = (k, v) => `<tr><td style="padding:8px 14px 8px 0;color:#5b645f;font:13px Arial,sans-serif;vertical-align:top;white-space:nowrap">${k}</td><td style="padding:8px 0;color:#14201b;font:15px Arial,sans-serif">${v}</td></tr>`;
  const html = `<div style="background:#f7f3ea;padding:28px 0"><div style="max-width:600px;margin:0 auto;background:#fffdf8;border:1px solid #d9d1bf">
  <div style="background:#10201a;padding:22px 28px;color:#f1ebdc"><div style="font:600 22px Georgia,serif">Hale Morrison</div><div style="font:11px Arial,sans-serif;letter-spacing:.2em;color:#b89a5e;margin-top:4px">NEW CONSULTATION REQUEST</div></div>
  <div style="padding:24px 28px"><p style="font:600 20px Georgia,serif;color:#14201b;margin:0 0 14px">${htmlEsc(area)}</p><table style="border-collapse:collapse">
  ${row("Name", htmlEsc(e.name))}${row("Email", `<a href="mailto:${htmlEsc(e.email)}" style="color:#7a1f2b">${htmlEsc(e.email)}</a>`)}${row("Telephone", htmlEsc(e.phone))}${row("Company", htmlEsc(e.company || "–"))}${row("Prefers", htmlEsc(e.method))}${row("Received", new Date().toLocaleString("en-GB", { timeZone: "Europe/Berlin", dateStyle: "long", timeStyle: "short" }) + " (Berlin)")}</table>
  <div style="margin-top:18px;padding:16px 18px;background:#f7f3ea;border-left:3px solid #b89a5e;font:15px/1.6 Arial,sans-serif;color:#14201b;white-space:pre-wrap">${htmlEsc(e.message)}</div>
  <p style="font:13px Arial,sans-serif;color:#5b645f;margin-top:20px">Reply to this email to respond to the client directly.</p></div></div></div>`;
  const text = `New consultation request – ${area}\n\nName: ${e.name}\nEmail: ${e.email}\nTelephone: ${e.phone}\nCompany: ${e.company || "-"}\nPrefers: ${e.method}\n\n${e.message}\n\nReply to this email to respond to the client directly.`;
  return sendMail({ to: ENQUIRY_TO, reply_to: e.email, subject: `New consultation request: ${area} – ${e.name}`, html, text });
}
async function sendMail(msg) {
  if (!MAIL_ON) return { sent: false, reason: "No RESEND_API_KEY set" };
  let last;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json", "User-Agent": "hale-morrison/1.0" },
        body: JSON.stringify({ from: MAIL_FROM, ...msg, to: [msg.to] }),
      });
      if (r.ok) return { sent: true };
      const d = await r.json().catch(() => ({}));
      const hint = r.status === 401 || r.status === 403 && /api key/i.test(d.message || "") ? " – the RESEND_API_KEY is wrong or was deleted"
        : r.status === 403 ? " – on the free plan without a domain, Resend only delivers to the email address you signed up with. Sign up to Resend with " + ENQUIRY_TO + " or set ENQUIRY_TO to your Resend login email"
        : r.status === 422 ? " – the sender address is not allowed; leave MAIL_FROM unset" : r.status === 429 ? " – Resend's sending limit was reached" : "";
      throw Object.assign(new Error(`Resend refused the email (${r.status}): ${d.message || "no details"}${hint}`), { final: true });
    } catch (err) { last = err; if (err.final) break; await new Promise((r) => setTimeout(r, 1200)); }
  }
  throw new Error(last.final ? last.message : `Could not reach Resend: ${why(last)}`);
}

// ---------- 7. Routes ----------
async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;
  const M = req.method;

  // --- public API ---
  if (p === "/api/health") return sendJSON(res, 200, { ok: true, newsKey: Boolean(HAS_KEY), admin: ADMIN_ON, email: MAIL_ON });
  if (p === "/api/news") {
    try { const { items, at, cached } = await getNews(); return sendJSON(res, 200, { items, updated: new Date(at).toISOString(), cached }); }
    catch (e) { console.warn("News unavailable:", e.message); return sendJSON(res, 503, { items: [], error: "News feed unavailable" }); }
  }
  if (p === "/api/articles" && M === "GET") {
    const list = readJSON(ARTICLES, []).filter(isLive).sort((a, b) => new Date(b.publishAt) - new Date(a.publishAt)).map((a) => ({ ...summary(a), status: "published" }));
    return sendJSON(res, 200, { items: list });
  }
  let m = p.match(/^\/api\/articles\/([a-z0-9-]{1,90})$/);
  if (m && M === "GET") {
    const a = readJSON(ARTICLES, []).find((x) => x.slug === m[1] && isLive(x));
    return a ? sendJSON(res, 200, { ...a, status: "published" }) : sendJSON(res, 404, { error: "Not found" });
  }
  if (p === "/api/subscribe" && M === "POST") {
    if (!sameOrigin(req)) return sendJSON(res, 403, { error: "Forbidden" });
    const sip = clientIp(req), sh = (subHits.get(sip) || []).filter((t) => Date.now() - t < 3600e3);
    if (sh.length >= 10) return sendJSON(res, 429, { error: "Too many attempts. Please try again later." });
    sh.push(Date.now()); subHits.set(sip, sh);
    const { email } = await readJSONBody(req, 4 * 1024);
    const e = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(e)) return sendJSON(res, 400, { error: "Please enter a valid email address." });
    const subs = readJSON(SUBSCRIBERS, []);
    if (!subs.some((s) => s.email === e)) { subs.push({ email: e, at: new Date().toISOString() }); writeJSON(SUBSCRIBERS, subs); }
    return sendJSON(res, 200, { ok: true });
  }

  if (p === "/api/enquiry" && M === "POST") {
    if (!sameOrigin(req)) return sendJSON(res, 403, { error: "Forbidden" });
    const ip = clientIp(req), now = Date.now(), H = 3600e3, D = 24 * H;
    const hits = (enqHits.get(ip) || []).filter((t) => now - t < H);
    if (hits.length >= LIMITS.perIpHour) return sendJSON(res, 429, { error: "Too many enquiries from this connection. Please try again later or telephone us." });
    mailLog.splice(0, mailLog.length, ...mailLog.filter((x) => now - x.t < D));
    if (mailLog.filter((x) => now - x.t < H).length >= LIMITS.globalHour || mailLog.length >= LIMITS.globalDay) return sendJSON(res, 429, { error: "We are receiving an unusually high number of enquiries. Please try again later or telephone us." });
    const body = await readJSONBody(req, 16 * 1024);
    if (body.website) return sendJSON(res, 200, { ok: true }); // honeypot: bots fill hidden field
    if (typeof body.t === "number" && now - body.t < 3000) return sendJSON(res, 200, { ok: true }); // submitted too fast to be human
    const { e, errors } = cleanEnquiry(body);
    if (errors.length) return sendJSON(res, 400, { error: errors.join(" ") });
    if (mailLog.filter((x) => x.email === e.email).length >= LIMITS.perEmailDay) return sendJSON(res, 429, { error: "We have already received several enquiries from this email address today. We will be in touch." });
    hits.push(now); enqHits.set(ip, hits); mailLog.push({ t: now, email: e.email });
    const rec = { id: crypto.randomUUID(), ...e, areaName: AREAS[e.area], at: new Date().toISOString(), status: "new", emailed: false };
    try { const r = await mailEnquiry(e); rec.emailed = r.sent; if (!r.sent) console.warn("Enquiry saved but not emailed:", r.reason); }
    catch (err) { console.error("Enquiry email failed:", redact(err.message)); rec.emailError = redact(err.message).slice(0, 300); }
    const all = readJSON(ENQUIRIES, []); all.push(rec); writeJSON(ENQUIRIES, all.slice(-1000));
    return sendJSON(res, 200, { ok: true, emailed: rec.emailed });
  }

  // --- admin ---
  if (p === "/admin" || p === "/admin/") return serveFile(res, path.join(ROOT, "admin.html"), "no-store");
  if (p.startsWith("/api/admin/")) {
    if (!ADMIN_ON) return sendJSON(res, 503, { error: "Admin is switched off. Add ADMIN_PASSWORD (at least 8 characters) to your .env file and restart the server." });
    const ip = clientIp(req);
    if (M !== "GET" && !sameOrigin(req)) return sendJSON(res, 403, { error: "Forbidden" });
    if (p === "/api/admin/login" && M === "POST") {
      const at = attempts.get(ip) || { n: 0, until: 0 };
      if (at.until > Date.now()) return sendJSON(res, 429, { error: "Too many attempts. Try again in a few minutes." });
      const { password } = await readJSONBody(req, 2 * 1024);
      if (typeof password !== "string" || !safeEqual(password, ADMIN_PASSWORD)) {
        at.n += 1; if (at.n >= 5) { at.until = Date.now() + 5 * 60 * 1000; at.n = 0; } attempts.set(ip, at);
        return sendJSON(res, 401, { error: "Incorrect password." });
      }
      attempts.delete(ip);
      const token = crypto.randomBytes(32).toString("hex");
      sessions.set(token, Date.now() + SESSION_MS);
      return sendJSON(res, 200, { ok: true }, { "Set-Cookie": `hm_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${isHttps(req) ? "; Secure" : ""}` });
    }
    const token = getToken(req);
    if (!token) return sendJSON(res, 401, { error: "Please sign in." });
    if (M !== "GET" && req.headers["x-requested-with"] !== "hm-admin") return sendJSON(res, 403, { error: "Forbidden" });

    if (p === "/api/admin/logout" && M === "POST") { sessions.delete(token); return sendJSON(res, 200, { ok: true }, { "Set-Cookie": "hm_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0" }); }
    if (p === "/api/admin/meta" && M === "GET") return sendJSON(res, 200, { categories: CATEGORIES, statuses: STATUSES });
    if (p === "/api/admin/articles" && M === "GET") {
      const list = readJSON(ARTICLES, []).sort((a, b) => new Date(b.publishAt) - new Date(a.publishAt)).map((a) => ({ ...summary(a), live: isLive(a), status: publicStatus(a) }));
      return sendJSON(res, 200, { items: list });
    }
    if (p === "/api/admin/subscribers" && M === "GET") return sendJSON(res, 200, { items: readJSON(SUBSCRIBERS, []) });
    if (p === "/api/admin/test-email" && M === "POST") {
      if (!MAIL_ON) return sendJSON(res, 400, { error: "RESEND_API_KEY is missing from the settings (.env on your computer, Environment on Render). Restart the server after adding it." });
      try { await sendMail({ to: ENQUIRY_TO, subject: "Hale Morrison – test email", text: "Email delivery from the website works.", html: "<p>Email delivery from the Hale Morrison website works.</p>" }); return sendJSON(res, 200, { ok: true, to: ENQUIRY_TO }); }
      catch (err) { return sendJSON(res, 502, { error: redact(err.message) }); }
    }
    if (p === "/api/admin/enquiries" && M === "GET") return sendJSON(res, 200, { items: readJSON(ENQUIRIES, []).slice().reverse(), mail: MAIL_ON });
    m = p.match(/^\/api\/admin\/enquiries\/([\w-]{1,64})$/);
    if (m && (M === "PATCH" || M === "DELETE")) {
      const all = readJSON(ENQUIRIES, []), i = all.findIndex((x) => x.id === m[1]);
      if (i < 0) return sendJSON(res, 404, { error: "Enquiry not found." });
      if (M === "DELETE") { all.splice(i, 1); writeJSON(ENQUIRIES, all); return sendJSON(res, 200, { ok: true }); }
      const { status } = await readJSONBody(req);
      if (!["new", "handled"].includes(status)) return sendJSON(res, 400, { error: "Unknown status." });
      all[i].status = status; writeJSON(ENQUIRIES, all); return sendJSON(res, 200, all[i]);
    }
    if (p === "/api/admin/articles" && M === "POST") {
      const { a, errors } = cleanArticle(await readJSONBody(req));
      if (errors.length) return sendJSON(res, 400, { error: errors.join(" ") });
      const all = readJSON(ARTICLES, []);
      let slug = slugify(a.title), n = 2; const base = slug;
      while (all.some((x) => x.slug === slug)) slug = `${base}-${n++}`;
      Object.assign(a, { id: crypto.randomUUID(), slug, createdAt: new Date().toISOString(), sample: false });
      if (a.featured) all.forEach((x) => (x.featured = false));
      all.push(a); writeJSON(ARTICLES, all);
      return sendJSON(res, 201, a);
    }
    m = p.match(/^\/api\/admin\/articles\/([\w-]{1,64})$/);
    if (m) {
      const all = readJSON(ARTICLES, []);
      const i = all.findIndex((x) => x.id === m[1]);
      if (i < 0) return sendJSON(res, 404, { error: "Article not found." });
      if (M === "GET") return sendJSON(res, 200, { ...all[i], status: publicStatus(all[i]) });
      if (M === "PUT") {
        const { a, errors } = cleanArticle(await readJSONBody(req), all[i]);
        if (errors.length) return sendJSON(res, 400, { error: errors.join(" ") });
        if (a.featured) all.forEach((x) => (x.featured = false));
        all[i] = a; writeJSON(ARTICLES, all);
        return sendJSON(res, 200, a);
      }
      if (M === "DELETE") { all.splice(i, 1); writeJSON(ARTICLES, all); return sendJSON(res, 200, { ok: true }); }
    }
    if (p === "/api/admin/upload" && M === "POST") {
      const ext = IMAGE_TYPES[(req.headers["content-type"] || "").split(";")[0]];
      if (!ext) return sendJSON(res, 415, { error: "Upload a JPG, PNG or WebP image." });
      const buf = await readBody(req, 5 * 1024 * 1024);
      if (!MAGIC[ext].every((b, k) => buf[k] === b)) return sendJSON(res, 415, { error: "That file is not a valid image." });
      const name = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext}`;
      fs.writeFileSync(path.join(UPLOADS, name), buf);
      return sendJSON(res, 201, { url: `uploads/${name}` });
    }
    return sendJSON(res, 404, { error: "Not found" });
  }

  if (M !== "GET") return sendJSON(res, 405, { error: "Method not allowed" });
  serveStatic(res, p);
}

const server = http.createServer(async (req, res) => {
  securityHeaders(req, res);
  try { await route(req, res); }
  catch (e) {
    if (!res.headersSent) sendJSON(res, e.status || 500, { error: e.status ? e.message : "Server error" });
    if (!e.status) console.error(e);
  }
});

server.requestTimeout = 30000; server.headersTimeout = 15000; server.keepAliveTimeout = 5000;
setInterval(() => { const n = Date.now(); for (const [k, v] of sessions) if (v < n) sessions.delete(k); for (const m of [enqHits, subHits]) for (const [k, v] of m) if (!v.some((t) => n - t < 3600e3)) m.delete(k); for (const [k, v] of attempts) if (v.until < n && !v.n) attempts.delete(k); }, 600000).unref();
server.listen(PORT, () => {
  console.log(`\n  Hale Morrison running at http://localhost:${PORT}`);
  console.log(HAS_KEY ? "  News feed: Guardian API key loaded ✔" : "  News feed: no API key yet – add it to the .env file");
  console.log(MAIL_ON ? `  Enquiry emails: sending to ${ENQUIRY_TO} ✔` : "  Enquiry emails: off – add RESEND_API_KEY to .env (enquiries are still saved)");
  console.log(ADMIN_ON ? `  Admin: http://localhost:${PORT}/admin ✔` : "  Admin: off – add ADMIN_PASSWORD (8+ characters) to .env");
});
