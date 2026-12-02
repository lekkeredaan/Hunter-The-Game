// Gedeelde hulpjes voor de Hunter-serverfuncties. Bestanden met een _ zijn voor Vercel geen eigen URL.
const admin = require('firebase-admin');

function app() {
  if (admin.apps.length) return admin.app();
  return admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    databaseURL: process.env.FIREBASE_DATABASE_URL,
  });
}
const db = () => app().database();

class HttpError extends Error {
  constructor(status, code, message) { super(message || code); this.status = status; this.code = code; }
}

// Wie belt er? Een anonieme Firebase-login (ID-token) uit de header Authorization: Bearer <token>.
async function userId(req) {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization || ''));
  if (!m) throw new HttpError(401, 'no_auth', 'Niet ingelogd. Herlaad de pagina.');
  try { return (await admin.auth(app()).verifyIdToken(m[1])).uid; }
  catch (e) { throw new HttpError(401, 'bad_auth', 'Inloggen is verlopen. Herlaad de pagina.'); }
}

function clientInfo(req) {
  const h = req.headers || {};
  const dec = (v) => { if (!v) return null; try { return decodeURIComponent(v); } catch { return v; } };
  const lat = parseFloat(h['x-vercel-ip-latitude']), lon = parseFloat(h['x-vercel-ip-longitude']);
  return {
    ip: String(h['x-forwarded-for'] || '').split(',')[0].trim() || undefined,
    geo: Number.isFinite(lat) && Number.isFinite(lon)
      ? { lat, lon, city: dec(h['x-vercel-ip-city']), region: dec(h['x-vercel-ip-country-region']), country: h['x-vercel-ip-country'] || null }
      : undefined,
  };
}

const CODE_API = process.env.ACCESS_CODE_API || 'https://uitgespeeld.vercel.app/api/codes/verify';
// Toegangscode controleren bij ravotters.nl (dezelfde controle als vroeger in de browser, nu op de server)
async function verifyAccessCode(req, code) {
  const { ip, geo } = clientInfo(req);
  let r;
  try {
    r = await fetch(CODE_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(process.env.RELAY_SECRET ? { 'x-ravotters-relay': process.env.RELAY_SECRET } : {}) },
      body: JSON.stringify({ code, gameSlug: 'hunter-the-game', ip, geo }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) { throw new HttpError(502, 'code_check_failed', 'Kon de code niet controleren. Probeer het zo nog eens.'); }
  const d = await r.json().catch(() => ({}));
  if (d.valid) return { expiresAt: d.expiresAt ? new Date(d.expiresAt).getTime() : Date.now() + 72 * 3600e3 };
  throw new HttpError(r.status === 429 || d.reason === 'too_many_attempts' ? 429 : 403, d.reason || 'invalid_code',
    d.reason === 'expired' ? 'Deze code is verlopen (72 uur voorbij).'
      : d.reason === 'too_many_attempts' || r.status === 429 ? 'Te veel foute pogingen. Wacht tien minuten en probeer het opnieuw.'
        : 'Ongeldige code, controleer de spelling.');
}

const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
const num = (v, lo, hi) => { v = Number(v); return Number.isFinite(v) && v >= lo && v <= hi ? v : null; };
const TEAM_SIZES = [2, 3, 4, 5, 6, 8, 10, 15];

// Instellingen controleren (dezelfde grenzen als de schuifjes in het spel)
function sanitizeCfg(c) {
  if (!c || typeof c !== 'object') return null;
  const o = {
    gameDurMin: num(c.gameDurMin, 15, 180), pulseIntervalMin: num(c.pulseIntervalMin, 1, 10), zoneRotMin: num(c.zoneRotMin, 2, 15),
    zoneTimeMin: num(c.zoneTimeMin, 1, 5), shrinkPct: num(c.shrinkPct, 10, 80), lives: num(c.lives, 1, 5),
    outsideTimeSec: num(c.outsideTimeSec, 30, 300), gracePeriodMin: num(c.gracePeriodMin, 1, 10), radiusMeters: num(c.radiusMeters, 100, 2000),
    mode: c.mode === 'teams' ? 'teams' : 'ffa', numTeams: num(c.numTeams, 2, 4), teamSize: TEAM_SIZES.includes(Number(c.teamSize)) ? Number(c.teamSize) : null,
  };
  if (Object.values(o).some((v) => v === null)) return null;
  o.teamNames = (Array.isArray(c.teamNames) ? c.teamNames : []).slice(0, 4).map((n, i) => clean(n, 20) || 'Team ' + (i + 1));
  while (o.teamNames.length < o.numTeams) o.teamNames.push('Team ' + (o.teamNames.length + 1));
  const pu = c.enabledPU && typeof c.enabledPU === 'object' ? c.enabledPU : {};
  o.enabledPU = {};
  for (const k of ['shield', 'piercing', 'radar', 'invisible', 'decoy', 'revive']) o.enabledPU[k] = pu[k] === true;
  return o;
}

function handler(fn) {
  return async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method', message: 'Alleen POST' });
    try { await fn(req, res); }
    catch (e) {
      if (e instanceof HttpError) return res.status(e.status).json({ ok: false, error: e.code, message: e.message });
      console.error(req.url, e);
      res.status(500).json({ ok: false, error: 'server', message: 'Er ging iets mis op de server. Probeer het nog eens.' });
    }
  };
}

const rand5 = () => String(10000 + Math.floor(Math.random() * 89999));
const isExpired = (l) => !!(l && l.expiresAt && Date.now() > l.expiresAt);

module.exports = { admin, app, db, HttpError, userId, clientInfo, verifyAccessCode, clean, num, sanitizeCfg, handler, rand5, isExpired };
