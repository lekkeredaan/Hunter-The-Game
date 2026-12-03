// Iemand raken. De server controleert alles (wie ben jij, loopt het spel, afstand, wachttijden) en past dan de levens aan.
// Zonder foto: de afstand uit de GPS-posities in de database moet 25 m of minder zijn.
// Met foto (override): de AI vergelijkt de foto met het signalement. Dat kost geld, dus met limieten per speler en per lobby.
const { db, HttpError, userId, clean, handler, isExpired } = require('./_lib');

const SCAN_COOLDOWN_MS = 3 * 60 * 1000;
const MAX_SHOT = 3_000_000;   // tekens base64, ongeveer 2,2 MB

function dist(a, b) {
  const R = 6371000, dL = (b.lat - a.lat) * Math.PI / 180, dN = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dL / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dN / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

// Maximaal `max` keer per `windowMs` per sleutel (bijgehouden in de database, voor clients onzichtbaar)
async function limit(key, max, windowMs) {
  const r = await db().ref('rate/' + key).transaction((c) => {
    const now = Date.now();
    if (!c || now - c.t > windowMs) return { n: 1, t: now };
    if (c.n >= max) return undefined;
    return { n: c.n + 1, t: c.t };
  });
  if (!r.committed) throw new HttpError(429, 'rate_limit', 'Te veel AI-controles. Wacht even en probeer het straks opnieuw.');
}

async function aiCheck(shot, sig) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new HttpError(503, 'ai_off', 'De AI-controle staat uit.');
  const kind = shot.startsWith('/9j/') ? 'image/jpeg' : shot.startsWith('iVBOR') ? 'image/png' : null;
  if (!kind) throw new HttpError(400, 'bad_shot', 'Dit soort foto kan ik niet lezen.');
  const sigText = [
    sig.lengte && `Lengte: ${sig.lengte}`,
    sig.bovenKleur && sig.bovenType && `Bovenkledij: ${sig.bovenKleur} ${sig.bovenType}`,
    sig.onderKleur && sig.onderType && `Onderkledij: ${sig.onderKleur} ${sig.onderType}`,
    sig.hoofd && sig.hoofd !== 'geen' && `Hoofddeksel: ${sig.hoofd}`,
    sig.baard && sig.baard !== 'geen' && `Gezichtsbeharing: ${sig.baard}`,
    sig.huid && `Huidskleur: ${sig.huid}`,
  ].filter(Boolean).join(', ');
  const prompt = `Je bent een assistent voor een buitenspel. Een speler heeft iemand gefotografeerd en claimt dat dit hun doelwit is.

Signalementsomschrijving van het doelwit:
${sigText}

Bekijk de foto en beoordeel of de persoon op de foto overeenkomt met dit signalement.

BELANGRIJK:
- De foto kan van ver zijn (5-25 meter), bewogen, donker, of van achteren — dat is normaal
- Kijk ALLEEN naar kleding (kleur, type), lichaamsbouw en eventueel zichtbare kenmerken
- Gezichtsherkenning is NIET nodig en NIET verwacht
- Wees realistisch: als de kleding duidelijk matcht is dat genoeg
- Als de foto erg donker of wazig is maar de kleding WEL overeenkomt, geef match true met lage confidence
- Als je de persoon helemaal niet kunt onderscheiden (bijv. volledig donker), geef match false met confidence 0
- Als de foto van achteren is: beoordeel alleen wat zichtbaar is (bovenkledij kleur/type, broek, bouw)

Geef je antwoord ALLEEN als JSON (geen extra tekst):
{"match": true/false, "confidence": 0.0-1.0, "reason": "1-2 zinnen uitleg in het Nederlands over wat je ziet"}`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 200, messages: [{ role: 'user', content: [
      { type: 'text', text: prompt }, { type: 'image', source: { type: 'base64', media_type: kind, data: shot } }] }] }),
    signal: AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new HttpError(502, 'ai_failed', 'AI-check mislukt. Probeer het nog eens.');
  const text = ((await r.json()).content || [])[0]?.text || '{}';
  const m = text.match(/\{[\s\S]*\}/);
  try { const o = JSON.parse(m ? m[0] : '{}'); return { match: o.match === true, confidence: Number(o.confidence) || 0, reason: clean(o.reason, 200) }; }
  catch { return { match: false, confidence: 0, reason: 'Kon het antwoord niet lezen.' }; }
}

module.exports = handler(async (req, res) => {
  const uid = await userId(req);
  const b = req.body || {};
  const code = clean(b.lobby, 8).toUpperCase();
  const target = clean(b.target, 8);
  const piercing = b.piercing === true;
  const shot = typeof b.shot === 'string' ? b.shot.replace(/^data:image\/\w+;base64,/, '') : null;
  if (!/^[A-Z0-9]{5}$/.test(code) || !/^\d{5}$/.test(target)) throw new HttpError(400, 'bad_input', 'Ongeldige invoer.');
  if (shot !== null && (shot.length > MAX_SHOT || shot.length < 100)) throw new HttpError(400, 'bad_shot', 'De foto is te groot of leeg.');

  const ref = db().ref('lobbies/' + code);
  const lobby = (await ref.once('value')).val();
  if (!lobby) throw new HttpError(404, 'not_found', 'Lobby niet gevonden.');
  const me = lobby.members && lobby.members[uid];
  const players = lobby.players || {};
  if (!me || !players[me]) throw new HttpError(403, 'not_member', 'Je doet niet mee in deze lobby.');
  const cfg = lobby.cfg || {};
  const now = Date.now();
  if (isExpired(lobby) || lobby.ended === true) throw new HttpError(410, 'over', 'Dit spel is afgelopen.');
  if (lobby.started !== true || !lobby.startedAt) throw new HttpError(409, 'not_started', 'Het spel is nog niet gestart.');
  const graceMs = (cfg.gracePeriodMin || 5) * 60000;
  if (now < lobby.startedAt + graceMs) {
    const left = Math.ceil((lobby.startedAt + graceMs - now) / 1000);
    throw new HttpError(409, 'grace', `Grace period! Nog ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`);
  }
  const scanner = players[me], t = players[target];
  if (scanner.alive === false) throw new HttpError(409, 'dead', 'Je bent al uit het spel.');
  if (target === me) throw new HttpError(400, 'self', 'Ongeldig doelwit.');
  if (!t) throw new HttpError(404, 'no_target', 'Speler niet gevonden.');
  if (t.alive === false) throw new HttpError(409, 'target_dead', `${t.name} is al geëlimineerd.`);
  if (cfg.mode === 'teams' && (t.teamIdx || 0) === (scanner.teamIdx || 0)) throw new HttpError(409, 'teammate', 'Dat is een teamgenoot!');
  if (t.shieldGraceUntil && now < t.shieldGraceUntil) throw new HttpError(409, 'protected', `${t.name} is beschermd nog ${Math.ceil((t.shieldGraceUntil - now) / 1000)}s`);
  if (t.hitGraceUntil && now < t.hitGraceUntil) throw new HttpError(409, 'immune', `${t.name} is nog onaantastbaar, nog ${Math.ceil((t.hitGraceUntil - now) / 1000)}s`);
  const last = lobby.cooldowns && lobby.cooldowns[me + '_' + target];
  if (last && now - last < SCAN_COOLDOWN_MS) {
    const s = Math.ceil((SCAN_COOLDOWN_MS - (now - last)) / 1000);
    throw new HttpError(409, 'cooldown', `Wacht nog ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} voor je ${t.name} opnieuw kunt raken`);
  }

  let how = 'gps', ai = null;
  if (shot === null) {
    const a = (lobby.positions || {})[me], c = (lobby.positions || {})[target];
    if (!a || !c) throw new HttpError(409, 'no_gps', 'Van jou of van ' + t.name + ' is geen locatie bekend. Gebruik de AI-override.');
    const d = dist(a, c);
    if (!(d <= 25)) throw new HttpError(409, 'too_far', `Je staat ${Math.round(d)} m van ${t.name}. Je moet binnen 25 m zijn.`);
  } else {
    how = 'ai';
    if (!t.signalement) throw new HttpError(409, 'no_sig', `${t.name} heeft geen signalement ingevuld, override niet mogelijk.`);
    await limit('u_' + uid, 6, 120000);
    await limit('l_' + code, 150, 24 * 3600000);
    ai = await aiCheck(shot, t.signalement);
    if (!ai.match) return res.status(200).json({ ok: true, result: 'no_match', confidence: ai.confidence, reason: ai.reason });
  }

  // Treffer verwerken
  const updates = {};
  const out = { ok: true, how, targetName: t.name, confidence: ai && ai.confidence, reason: ai && ai.reason };
  if (t.hasShield === true && !piercing) {
    updates[`players/${target}/hasShield`] = null;
    updates[`players/${target}/shieldGraceUntil`] = now + 30000;
    updates[`shieldHits/${target}`] = { by: scanner.name, ts: now };
    await ref.update(updates);
    return res.status(200).json({ ...out, result: 'shield' });
  }
  const cur = (await ref.child(`players/${target}/lives`).transaction((l) => Math.max(0, (l == null ? cfg.lives || 1 : l) - 1))).snapshot.val();
  const alive = cur > 0;
  updates[`players/${target}/alive`] = alive;
  updates[`players/${target}/hasShield`] = null;
  updates[`gameState/players/${target}`] = { alive, lives: cur };
  updates[`cooldowns/${me}_${target}`] = now;
  if (alive) {
    updates[`players/${target}/hitGraceUntil`] = now + 60000;
    updates[`lifeLossHits/${target}`] = { by: scanner.name, ts: now };
  } else {
    updates[`kills/${ref.child('kills').push().key}`] = { by: scanner.name, target: t.name, number: target, ts: now };
  }
  await ref.update(updates);
  const kills = (await ref.child(`players/${me}/kills`).transaction((k) => (k || 0) + 1)).snapshot.val();
  return res.status(200).json({ ...out, result: alive ? 'hit' : 'down', lives: cur, alive, kills });
});
