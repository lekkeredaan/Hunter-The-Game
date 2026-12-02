// Meedoen: de server geeft je een spelernummer en zet je in de lobby. Je telefoon schrijft dat niet zelf.
const { db, HttpError, userId, clean, handler, rand5, isExpired } = require('./_lib');

module.exports = handler(async (req, res) => {
  const uid = await userId(req);
  const b = req.body || {};
  const code = clean(b.code, 8).toUpperCase();
  const name = clean(b.name, 20);
  if (!/^[A-Z0-9]{5}$/.test(code)) throw new HttpError(400, 'bad_lobby_code', 'Vul de volledige lobbycode in.');
  if (!name) throw new HttpError(400, 'no_name', 'Vul je naam in.');

  const ref = db().ref('lobbies/' + code);
  const lobby = (await ref.once('value')).val();
  if (!lobby) throw new HttpError(404, 'not_found', 'Lobby niet gevonden, controleer de code.');
  if (isExpired(lobby)) throw new HttpError(410, 'expired', 'Deze lobby is verlopen (72 uur voorbij).');
  if (lobby.ended === true) throw new HttpError(410, 'ended', 'Dit spel is al afgelopen.');

  const players = lobby.players || {};
  const cfg = lobby.cfg || {};
  const known = lobby.members && lobby.members[uid];
  if (b.restore === true && !known) throw new HttpError(403, 'not_member', 'Je doet niet meer mee in deze lobby.');
  if (known) {   // zelfde telefoon die terugkomt: hetzelfde nummer, niets opnieuw
    if (!players[known]) {
      await ref.child('players/' + known).set({ name, number: known, kills: 0, alive: true, lives: cfg.lives || 1, teamIdx: 0, isHost: lobby.hostUid === uid, uid });
    }
    return res.status(200).json({ ok: true, playerNumber: known, teamIdx: (players[known] || {}).teamIdx || 0 });
  }
  if (Object.keys(players).length >= 60) throw new HttpError(409, 'full', 'Deze lobby zit vol (60 spelers).');

  let teamIdx = 0;
  if (cfg.mode === 'teams') {
    const counts = Array(cfg.numTeams || 2).fill(0);
    Object.values(players).forEach((p) => { if (p && p.teamIdx < counts.length) counts[p.teamIdx]++; });
    teamIdx = counts.indexOf(Math.min(...counts));
  }
  for (let i = 0; i < 20; i++) {
    const n = rand5();
    if (players[n]) continue;
    const r = await ref.child('players/' + n).transaction((cur) => (cur === null ? { name, number: n, kills: 0, alive: true, lives: cfg.lives || 1, teamIdx, isHost: false, uid } : undefined));
    if (!r.committed) continue;
    await ref.child('members/' + uid).set(n);
    return res.status(200).json({ ok: true, playerNumber: n, teamIdx });
  }
  throw new HttpError(409, 'no_number', 'Kon geen vrij spelernummer vinden. Probeer opnieuw.');
});
