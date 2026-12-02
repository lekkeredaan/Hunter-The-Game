// Lobby maken: de toegangscode wordt hier op de server gecontroleerd en de lobby wordt hier weggeschreven.
// Een telefoon mag zelf geen lobby meer aanmaken (zie database.rules.json).
const { db, HttpError, userId, verifyAccessCode, clean, num, sanitizeCfg, handler, rand5, isExpired } = require('./_lib');

const TEST_CODE = /^[KASH]0[A-Z]{2}1$/;   // vaste vorm van de testlobby's van de stresstest (zie stresstest/AANSLUITEN.md)

module.exports = handler(async (req, res) => {
  const uid = await userId(req);
  const b = req.body || {};
  const accessCode = clean(b.accessCode, 20).toUpperCase();
  const name = clean(b.name, 20);
  if (!accessCode) throw new HttpError(400, 'no_code', 'Vul een toegangscode in.');
  if (!name) throw new HttpError(400, 'no_name', 'Vul je naam in.');
  const cfg = sanitizeCfg(b.cfg);
  if (!cfg) throw new HttpError(400, 'bad_cfg', 'De instellingen kloppen niet.');
  const lat = num(b.center && b.center.lat, -90, 90), lng = num(b.center && b.center.lng, -180, 180);
  if (lat === null || lng === null) throw new HttpError(400, 'bad_center', 'De plek klopt niet.');
  const custom = clean(b.lobbyCode, 8).toUpperCase();
  if (custom && !/^[A-Z0-9]{5}$/.test(custom)) throw new HttpError(400, 'bad_lobby_code', 'Lobbycode moet precies 5 letters of cijfers zijn.');

  const { expiresAt } = await verifyAccessCode(req, accessCode);

  const prefix = (name.toUpperCase().replace(/[^A-Z0-9]/g, '') + 'XXX').slice(0, 3);
  const playerNumber = rand5();
  const base = {
    cfg, center: { lat, lng }, radius: cfg.radiusMeters, started: false, ts: Date.now(), expiresAt, hostUid: uid,
    area: clean(b.area, 40) || 'Speelgebied',
    members: { [uid]: playerNumber },
    players: { [playerNumber]: { name, number: playerNumber, kills: 0, alive: true, lives: cfg.lives, teamIdx: 0, isHost: true, uid } },
  };
  if (b.stresstest === true && TEST_CODE.test(custom)) base.stresstest = true;

  for (let i = 0; i < 20; i++) {
    const code = custom || prefix + (Math.floor(Math.random() * 90) + 10);
    const r = await db().ref('lobbies/' + code).transaction((cur) => (cur && !isExpired(cur) ? undefined : base));
    if (r.committed) return res.status(200).json({ ok: true, code, playerNumber, expiresAt });
    if (custom) throw new HttpError(409, 'code_taken', 'Deze lobbycode is al in gebruik, kies een andere.');
  }
  throw new HttpError(409, 'no_free_code', 'Geen vrije lobbycode gevonden. Vul zelf een code in.');
});
