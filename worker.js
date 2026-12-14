// Relais TFORDEC (Cloudflare Worker)
// ?ids=LSGS,ELLX        -> METAR et TAF officiels (aviationweather.gov)
// ?sia=eAIP_.../x.pdf   -> page ou carte de l'eAIP France (sia.aviation-civile.gouv.fr), lecture seule
// ?cb=<lien CrewBriefing> -> dossier PDF du lien CrewBriefing (documentLink.aspx), transmis sans être stocké
// ?es=AD/AD2/LEBB/LE_AD_2_LEBB_en.html (ou index) -> AIP Espagne (aip.enaire.es), lecture seule
// ?uk=2026-12-24-AIRAC/html/eAIP/....html|.pdf   -> eAIP Royaume-Uni (aurora.nats.co.uk), lecture seule
// ?osm=s,w,n,e -> champs, eau, grandes routes et pistes OpenStreetMap (Overpass) dans la zone, gardés 7 jours
// ?notam=EDDB,LIRA     -> NOTAM en vigueur par terrain (FAA NOTAM Search, site public, sans compte), en JSON {at, items:[{icao,id,msg}], errs}
// ?adsb=lat,lon        -> avions dans un rayon de 15 NM (ADS-B, airplanes.live, usage non commercial), en JSON {now, ac:[…]}
// ?jfa=lat,lon         -> stationnements Jetfly enregistrés à moins de 3 km, en JSON {since, pts:[{lat,lon,t,reg,cs,src}]}
// POST ?jfaadd=1       -> enregistre des stationnements envoyés par l'app : {pts:[{lat,lon,t,reg,cs,src:"adsb"|"pilote"|"opensky"}]}
//                         (relevés ADS-B faits par l'iPad, ou position GPS marquée par le pilote) dans l'espace KV lié sous le nom JFA.
//                         Le corps peut aussi porter {fleet:{icao24:immat}} : avions Jetfly reconnus par l'iPad.
// ?euroc=<date ISO>   -> carte EUROC SIGWX (SFC/FL450) d'Aéroweb dont l'heure de validité est la plus proche, en image
//                         (en-têtes X-Due = validité, X-Receipt = réception). Compte Aéroweb de la pilote, à la demande seulement :
//                         secrets AEROWEB_USER et AEROWEB_PASS. ?euroc=list -> cartes disponibles, une par validité (la plus récente reçue),
//                         en JSON {list:[{id,due,recu,taille}]} ; ?eurocimg=<id> -> image de cette carte.
// ?awwx=ELLX,LFBD    -> METAR et TAF Aéroweb (20 terrains au plus), en JSON {at, msgs:{OACI:[{type,message}]}, absents:[…]}
// ?cblist=LBE         -> vols CrewBriefing de ce code équipage (trigramme), en JSON {at, tri, flights:[{id,iid,std,etd,dep,up,msgs}]}
// ?cbget=<FlightLogID>&iid=…&std=…&etd=… -> dossier complet du vol (PDF), mêmes rubriques que les réglages par défaut du compte.
//                         Compte CrewBriefing de la pilote, à la demande : secrets CB_USER et CB_PASS. Lecture seule.
// ?cams=lat,lon        -> webcams Windy les plus proches (30 km), en JSON {cams:[{id,titre,km,maj,img,lien}]} ; secret WINDY_KEY (clé gratuite api.windy.com)
// ?diag=osk            -> lance une relève OpenSky tout de suite et affiche le compte rendu
// Tâche planifiée (Cron Trigger, toutes les 20 min : */20 * * * *) : OpenSky Network (recherche personnelle, non commerciale).
//   1. découverte des avions à indicatif JFA (Europe de l'Ouest), 2. état de la flotte : stationnements en direct et
//   atterrissages du jour (trace du vol), 3. historique : vols des 28 derniers jours, un jour d'un avion par relève.
//   Sans compte : 400 crédits par jour et par adresse IP. Avec un compte OpenSky : secrets OSK_ID et OSK_SECRET (facultatif).
// ---------- ADS-B : réseaux communautaires ouverts, essayés dans l'ordre (airplanes.live, adsb.lol, adsb.fi) ----------
// kind "point" : [lat, lon, rayon NM] ; kind "type" : [code OACI du type]. Renvoie { j, src, log } (j = null si tout a échoué)
const ADSB = [
  { name: "airplanes.live", point: (la, lo, r) => `https://api.airplanes.live/v2/point/${la}/${lo}/${r}`, type: t => `https://api.airplanes.live/v2/type/${t}` },
  { name: "adsb.lol", point: (la, lo, r) => `https://api.adsb.lol/v2/lat/${la}/lon/${lo}/dist/${r}`, type: t => `https://api.adsb.lol/v2/type/${t}` },
  { name: "adsb.fi", point: (la, lo, r) => `https://opendata.adsb.fi/api/v2/lat/${la}/lon/${lo}/dist/${r}`, type: null }
];
async function adsbGet(kind, ...args) {
  const log = [];
  for (const s of ADSB) {
    if (!s[kind]) continue;
    try {
      const r = await fetch(s[kind](...args), { headers: { "User-Agent": "brief relais (usage personnel, non commercial)", "Accept": "application/json" } });
      if (!r.ok) { log.push(`${s.name} ${r.status}`); continue; }
      const t = await r.text(); let j; try { j = JSON.parse(t); } catch { log.push(`${s.name} réponse non JSON`); continue; }
      const ac = j.ac || j.aircraft || [];
      return { j: { ...j, ac }, src: s.name, log };
    } catch (e) { log.push(`${s.name} ${e.message || e}`); }
  }
  return { j: null, src: null, log };
}
const R_NM = 3440.065, toR = x => x * Math.PI / 180;
const distM = (a, b) => 2 * 6371000 * Math.asin(Math.sqrt(Math.sin(toR(b.lat - a.lat) / 2) ** 2 + Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(toR(b.lon - a.lon) / 2) ** 2));
const cellKey = (lat, lon) => `c:${Math.floor(lat * 10)}:${Math.floor(lon * 10)}`;
async function jfaStore(env, list) {
  const by = {}; let n = 0;
  for (const e of list) (by[cellKey(e.lat, e.lon)] ||= []).push(e);
  for (const [key, es] of Object.entries(by)) {
    const arr = (await env.JFA.get(key, "json")) || []; let ch = false;
    for (const e of es) {
      if (arr.some(x => distM(x, e) < (e.src === "pilote" ? 25 : 60) && Math.abs(x.t - e.t) < 6 * 3600e3)) continue;
      arr.push({ lat: +e.lat.toFixed(5), lon: +e.lon.toFixed(5), t: Math.round(e.t), reg: clean8(e.reg), cs: clean8(e.cs), src: e.src }); ch = true; n++;
    }
    if (ch) await env.JFA.put(key, JSON.stringify(arr.sort((a, b) => a.t - b.t).slice(-300)));
  }
  if (n && !(await env.JFA.get("since"))) await env.JFA.put("since", String(Date.now()));
  return n;
}
const clean8 = v => String(v || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 8);
async function jfaAdd(env, pts, fl) {
  const now = Date.now();
  const ok = pts.slice(0, 20).filter(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180
    && Number.isFinite(p.t) && p.t <= now + 120e3
    && ((p.t > now - 3 * 3600e3 && (p.src === "pilote" || p.src === "adsb")) || (p.src === "opensky" && p.t > now - 31 * 86400e3)));
  let nf = 0;
  if (fl && typeof fl === "object") {
    const fleet = (await env.JFA.get("fleet", "json")) || {}, f0 = JSON.stringify(fleet);
    for (const [h, reg] of Object.entries(fl).slice(0, 100)) if (/^[0-9a-f]{6}$/.test(h)) { fleet[h] = { ...(fleet[h] || {}), reg: clean8(reg) || fleet[h]?.reg || "" }; }
    if (JSON.stringify(fleet) !== f0) { await env.JFA.put("fleet", JSON.stringify(fleet)); nf = Object.keys(fleet).length; }
  }
  return { recus: pts.length, valides: ok.length, enregistres: ok.length ? await jfaStore(env, ok) : 0, ...(nf ? { flotte: nf } : {}) };
}

// ---------- OpenSky Network ----------
const OSK = "https://opensky-network.org/api";
let oskTok = null;
async function oskGet(env, path) {
  const h = { "User-Agent": "brief relais (recherche personnelle, non commercial)", "Accept": "application/json" };
  if (env.OSK_ID && env.OSK_SECRET) {
    if (!oskTok || oskTok.exp < Date.now() + 30e3) {
      const r = await fetch("https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token", { method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.OSK_ID, client_secret: env.OSK_SECRET }) });
      if (!r.ok) throw new Error(`OpenSky : identification du compte refusée (${r.status})`);
      const j = await r.json(); oskTok = { v: j.access_token, exp: Date.now() + (j.expires_in || 1800) * 1000 };
    }
    h.Authorization = "Bearer " + oskTok.v;
  }
  const r = await fetch(OSK + path, { headers: h });
  if (r.status === 404) return { j: null };
  if (!r.ok) { const ra = +r.headers.get("X-Rate-Limit-Retry-After-Seconds");
    throw new Error(`OpenSky ${r.status} sur ${path.split("?")[0]}${ra ? ` (crédits épuisés, reprise dans ${Math.round(ra / 60)} min)` : ""}`); }
  return { j: await r.json(), rem: r.headers.get("X-Rate-Limit-Remaining") };
}
// Points de stationnement d'une trace OpenSky : début et fin au sol, seulement si l'avion a roulé
// (au moins deux points au sol de suite : un seul point au sol est le toucher ou le lâcher des freins, sur la piste)
function parksFromTrack(tr) {
  const p = (tr?.path || []).filter(w => Number.isFinite(w[1]) && Number.isFinite(w[2])), out = [];
  if (p.length < 3) return out;
  const far = (a, b) => distM({ lat: a[1], lon: a[2] }, { lat: b[1], lon: b[2] }) > 150;
  if (p[0][5] && p[1][5] && far(p[0], p[1])) out.push({ lat: p[0][1], lon: p[0][2], t: p[0][0] * 1000, k: "départ" });
  const a = p[p.length - 1], b = p[p.length - 2];
  if (a[5] && b[5] && far(a, b)) out.push({ lat: a[1], lon: a[2], t: a[0] * 1000, k: "arrivée" });
  return out;
}
async function oskRun(env) {
  if (!env.JFA) return { err: "espace KV « JFA » non lié" };
  const now = Date.now(), nowS = Math.floor(now / 1000), day0 = Math.floor(nowS / 86400) * 86400, rep = [], ev = [];
  const fleet = (await env.JFA.get("fleet", "json")) || {}, f0 = JSON.stringify(fleet);
  const st = (await env.JFA.get("osk", "json")) || { air: {}, cur: {}, rr: 0, disc: 0 };
  let tracks = 5, rem = null;
  const add = (h, p, cs) => ev.push({ lat: p.lat, lon: p.lon, t: p.t, reg: fleet[h]?.reg || "", cs: cs || fleet[h]?.cs || "", src: "opensky" });
  const track = async (h, t) => { tracks--; const { j } = await oskGet(env, `/tracks/all?icao24=${h}&time=${t}`); for (const p of parksFromTrack(j)) add(h, p, j?.callsign?.trim()); };
  try {
    // 1. découverte : avions à indicatif JFA sur l'Europe de l'Ouest (3 crédits), toutes les 4 h (40 min tant que la flotte est petite)
    if (now - st.disc > (Object.keys(fleet).length < 5 ? 40 * 60e3 : 4 * 3600e3)) {
      st.disc = now;
      const R = await oskGet(env, "/states/all?lamin=41&lomin=-6&lamax=55&lomax=16"); rem = R.rem;
      let n = 0; for (const s of R.j?.states || []) { const cs = (s[1] || "").trim(); if (/^JFA/.test(cs)) { fleet[s[0]] = { ...(fleet[s[0]] || {}), cs }; n++; } }
      rep.push(`découverte : ${(R.j?.states || []).length} avions dans la zone, ${n} Jetfly`);
    }
    const hexes = Object.keys(fleet).slice(0, 60);
    // 2. état de la flotte : au sol à l'arrêt = stationnement ; en vol au relevé précédent et plus maintenant = trace du vol
    if (hexes.length) {
      const R = await oskGet(env, "/states/all?" + hexes.map(h => "icao24=" + h).join("&")); rem = R.rem;
      const S = {}; for (const s of R.j?.states || []) S[s[0]] = s;
      for (const h of hexes) {
        const s = S[h];
        if (s?.[1]?.trim()) fleet[h].cs = s[1].trim();
        if (s && !s[8] && Number.isFinite(s[6])) { st.air[h] = { t: s[3] || s[4] }; continue; }
        if (s && s[8] && (s[9] ?? 0) <= 1.5 && Number.isFinite(s[6])) add(h, { lat: s[6], lon: s[5], t: (s[3] || s[4]) * 1000 }, s[1]?.trim());
        if (st.air[h] && tracks > 0) { const a = st.air[h]; delete st.air[h]; await track(h, a.t); }
      }
      for (const [h, a] of Object.entries(st.air)) if (nowS - a.t > 12 * 3600) delete st.air[h];
      rep.push(`flotte : ${hexes.length} avions connus, ${Object.keys(S).length} visibles, ${Object.keys(st.air).length} en vol`);
    }
    // 3. historique : un jour complet d'un avion par relève (vols de la veille et avant, 28 jours au plus)
    if (hexes.length && tracks > 0) {
      const h = hexes[st.rr++ % hexes.length], c = st.cur[h] || { fw: day0, bk: day0, done: 0 };
      let b = null;
      if (nowS > c.fw + 86400 + 6 * 3600) b = c.fw;                 // jour suivant terminé (calcul OpenSky de nuit)
      else if (c.bk > day0 - 28 * 86400) b = c.bk - 86400;          // jour précédent
      if (b !== null) {
        const { j } = await oskGet(env, `/flights/aircraft?icao24=${h}&begin=${b}&end=${b + 86400}`);
        const fl = (j || []).filter(f => f.lastSeen > (c.win === b ? c.done : 0)).sort((x, y) => x.lastSeen - y.lastSeen);
        let all = true;
        for (const f of fl) { if (tracks <= 0) { all = false; break; } await track(h, f.lastSeen - 30); c.win = b; c.done = f.lastSeen; }
        if (all) { if (b === c.fw) c.fw += 86400; else c.bk = b; c.win = null; c.done = 0; }
        st.cur[h] = c;
        rep.push(`historique ${fleet[h]?.reg || h} : ${new Date(b * 1000).toISOString().slice(0, 10)}, ${(j || []).length} vol(s)${all ? "" : " (suite au prochain relevé)"}`);
      }
    }
  } catch (e) { rep.push(e.message || String(e)); }
  const n = ev.length ? await jfaStore(env, ev) : 0;
  await env.JFA.put("osk", JSON.stringify(st));
  if (JSON.stringify(fleet) !== f0) await env.JFA.put("fleet", JSON.stringify(fleet));
  const out = { at: new Date(now).toISOString(), compte: !!(env.OSK_ID && env.OSK_SECRET), rapport: rep, stationnements: n, creditsRestants: rem };
  await env.JFA.put("osklog", JSON.stringify(out));
  return out;
}

// ---------- Aéroweb (Météo-France), compte personnel, à la demande (bouton nuage) ----------
const AW = "https://aeroweb.meteo.fr";
const awHdr = (tok, extra = {}) => ({ "Accept": "application/json, text/plain, */*", "X-Security-Request": "required", "Origin": AW, "Referer": AW + "/",
  "User-Agent": "Mozilla/5.0 (brief relais, usage personnel)", ...(tok?.a ? { "Authorization": "Bearer " + tok.a } : {}), ...(tok?.c ? { "Cookie": tok.c } : {}), ...extra });
let awTok = null;
const jwtExp = t => { try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000; } catch { return Date.now() + 10 * 60e3; } };
async function awLogin(env, force) {
  if (!force && awTok && awTok.exp > Date.now() + 60e3) return awTok;
  if (!force && env.JFA) { const k = await env.JFA.get("aw:tok", "json"); if (k && k.exp > Date.now() + 60e3) return (awTok = k); }
  if (!env.AEROWEB_USER || !env.AEROWEB_PASS) throw new Error("identifiants Aéroweb non configurés (secrets AEROWEB_USER et AEROWEB_PASS)");
  const r = await fetch(AW + "/api/auth/token", { method: "POST", headers: awHdr(null, { "Content-Type": "application/json" }), body: JSON.stringify({ email: env.AEROWEB_USER, password: env.AEROWEB_PASS }) });
  const ct = r.headers.get("Content-Type") || "", txt = await r.text();
  if (/html/i.test(ct)) throw new Error("Aéroweb a répondu par une page de vérification anti-robot : connexion automatique refusée");
  if (r.status === 401) throw new Error("Aéroweb refuse l'identifiant ou le mot de passe (secrets à vérifier)");
  if (!r.ok) throw new Error("connexion Aéroweb : réponse " + r.status);
  let j = {}; try { j = JSON.parse(txt); } catch {}
  const a = j.access || j.access_token || j.token || null;
  const ck = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("Set-Cookie") || ""]).filter(Boolean).map(c => c.split(";")[0]).join("; ");
  if (!a && !ck) throw new Error("connexion Aéroweb : réponse sans jeton (clés reçues : " + Object.keys(j).join(", ") + ")");
  awTok = { a, c: ck, exp: a ? jwtExp(a) : Date.now() + 20 * 60e3 };
  if (env.JFA) await env.JFA.put("aw:tok", JSON.stringify(awTok), { expirationTtl: Math.max(60, Math.round((awTok.exp - Date.now()) / 1000)) });
  return awTok;
}
async function awGet(env, path) {
  let tok = await awLogin(env), r = await fetch(path.startsWith("http") ? path : AW + path, { headers: awHdr(tok) });
  if (r.status === 401 || r.status === 403) { tok = await awLogin(env, true); r = await fetch(path.startsWith("http") ? path : AW + path, { headers: awHdr(tok) }); }
  if (/html/i.test(r.headers.get("Content-Type") || "")) throw new Error("Aéroweb a répondu par une page de vérification anti-robot");
  if (!r.ok) throw new Error(`Aéroweb ${r.status} sur ${path.split("?")[0]}`);
  return r;
}
async function awEuroc(env, when) {
  const r = await awGet(env, "/api/images/?group=prev&type=SIGWX&domain=EUROC&flylevel=SFC_450&domains=EUROC");
  const j = await r.json(), list = (Array.isArray(j) ? j : j.results || []).filter(x => x && x.id && x.due_date);
  if (!list.length) throw new Error("Aéroweb : aucune carte EUROC SIGWX disponible");
  if (when === "list") {   // une carte par validité : la plus récemment reçue (amendement)
    const by = {}; for (const x of list) { const o = by[x.due_date]; if (!o || Date.parse(x.receipt_date || 0) > Date.parse(o.receipt_date || 0)) by[x.due_date] = x; }
    return { list: Object.values(by).sort((a, b) => Date.parse(a.due_date) - Date.parse(b.due_date)).map(x => ({ id: String(x.id), due: x.due_date, recu: x.receipt_date, taille: `${x.width}×${x.height}` })) };
  }
  const t = Date.parse(when); const ref = Number.isFinite(t) ? t : Date.now();
  // validité la plus proche ; à validité égale, la plus récemment reçue (carte amendée, AMD)
  const gap = x => Math.abs(Date.parse(x.due_date) - ref), rec = x => Date.parse(x.receipt_date || 0) || 0;
  const best = list.reduce((b, x) => gap(x) < gap(b) || (gap(x) === gap(b) && rec(x) > rec(b)) ? x : b);
  return { img: await awImg(env, best.url || `/api/images/${best.id}/`), due: best.due_date, rec: best.receipt_date || "", w: best.width, h: best.height };
}
async function awImg(env, url) {
  let im = await awGet(env, url);
  if (/json/i.test(im.headers.get("Content-Type") || "")) {   // fiche de l'image : suivre le lien du fichier
    const m = await im.json(), u = m.file || m.image || m.url_file || m.download || m.src;
    if (!u || u === url) throw new Error("Aéroweb : fichier de la carte introuvable (clés : " + Object.keys(m).join(", ") + ")");
    im = await awGet(env, u);
  }
  return im;
}

async function awPost(env, path, body) {
  const go = tok => fetch(AW + path, { method: "POST", headers: awHdr(tok, { "Content-Type": "application/json" }), body: JSON.stringify(body) });
  let tok = await awLogin(env), r = await go(tok);
  if (r.status === 401 || r.status === 403) { tok = await awLogin(env, true); r = await go(tok); }
  if (/html/i.test(r.headers.get("Content-Type") || "")) throw new Error("Aéroweb a répondu par une page de vérification anti-robot");
  if (!r.ok) throw new Error(`Aéroweb ${r.status} sur ${path}`);
  return r.json();
}
// METAR / TAF des terrains : même demande que la page « pochette de vol » d'Aéroweb (format json, sans images)
async function awWx(env, list) {
  const ids = (env.JFA ? await env.JFA.get("aw:ap", "json") : null) || {}, n0 = Object.keys(ids).length, abs = [];
  for (const ic of list) if (!ids[ic]) {
    const j = await (await awGet(env, `/api/airports/?search=${ic}`)).json();
    const a = (j.results || []).find(x => x.code_icao === ic); if (a) ids[ic] = a.id; else abs.push(ic);
  }
  if (env.JFA && Object.keys(ids).length !== n0) await env.JFA.put("aw:ap", JSON.stringify(ids));
  const known = list.filter(ic => ids[ic]), msgs = {};
  if (known.length) {
    const j = await awPost(env, "/api/flightfolder_print/", { format: "json", name: "brief", flight_duration: 1, language: "FR", first_page: false, max_fly_level: 10,
      airports: known.map((ic, k) => ({ airport: ids[ic], order: k })), firs: [], tca_tcag_centers: [], vaa_vag_centers: [], layers: [], images: [],
      take_off_date: new Date().toISOString().slice(0, 19) + "Z", with_images: false, with_messages: true });
    for (const [k, v] of Object.entries(j.airport_messages || {})) { const ic = k.slice(0, 4); if (list.includes(ic)) msgs[ic] = (v || []).map(m => ({ type: m.type, message: String(m.message || "").replace(/\r/g, "").replace(/\s+/g, " ").trim() })); }
  }
  return { at: new Date().toISOString(), msgs, absents: [...abs, ...known.filter(ic => !msgs[ic])] };
}

// ---------- CrewBriefing (Air Support), compte personnel, lecture seule, à la demande ----------
const CB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 (brief relais, usage personnel)";
function jarAdd(jar, url, res) {
  const host = new URL(url).hostname.toLowerCase();
  for (const sc of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
    const [nv, ...attrs] = sc.split(";"), k = nv.indexOf("="); if (k < 1) continue;
    const name = nv.slice(0, k).trim(), val = nv.slice(k + 1).trim(); let dom = host, hostOnly = true, dead = false;
    for (const a of attrs) { const [ak, av = ""] = a.split("=").map(x => x.trim());
      if (/^domain$/i.test(ak) && av) { dom = av.replace(/^\./, "").toLowerCase(); hostOnly = false; }
      if (/^max-age$/i.test(ak) && +av <= 0) dead = true;
      if (/^expires$/i.test(ak) && Date.parse(av) < Date.now()) dead = true; }
    const key = dom + "|" + name; if (dead || val === "") delete jar[key]; else jar[key] = { d: dom, h: hostOnly, n: name, v: val };
  }
}
const jarHdr = (jar, url) => { const h = new URL(url).hostname.toLowerCase();
  return Object.values(jar).filter(c => c.h ? h === c.d : (h === c.d || h.endsWith("." + c.d))).map(c => c.n + "=" + c.v).join("; "); };
async function cbReq(jar, url, opt = {}, hops = 0) {
  const h = { "User-Agent": CB_UA, "Accept": "text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8", "Accept-Language": "fr-FR,fr;q=0.9,en;q=0.8", ...(opt.headers || {}) };
  const ck = jarHdr(jar, url); if (ck) h.Cookie = ck;
  const r = await fetch(url, { method: opt.method || "GET", headers: h, body: opt.body, redirect: "manual" });
  jarAdd(jar, url, r);
  if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get("Location") && hops < 12) {
    const keep = r.status === 307 || r.status === 308;
    return cbReq(jar, new URL(r.headers.get("Location"), url).toString(), keep ? opt : {}, hops + 1);
  }
  return { r, url };
}
const htmlDec = t => String(t).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
const attrs = tag => { const o = {}; for (const m of tag.matchAll(/([\w:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) o[m[1].toLowerCase()] = htmlDec(m[2] ?? m[3] ?? m[4] ?? ""); return o; };
// formulaire HTML : adresse d'envoi, champs cachés, cases cochées / à cocher, listes, boutons
function formOf(html, actionRe) {
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const fa = attrs(m[1]); if (actionRe && !actionRe.test(fa.action || "")) continue;
    const inputs = [];
    for (const t of m[2].matchAll(/<input\b[^>]*>/gi)) { const a = attrs(t[0]); if (a.name) inputs.push({ ...a, type: (a.type || "text").toLowerCase(), checked: "checked" in a }); }
    const selects = [];
    for (const t of m[2].matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi)) { const a = attrs(t[1]); if (!a.name) continue;
      const opts = [...t[2].matchAll(/<option\b([^>]*)>/gi)].map(o => attrs(o[1])); const sel = opts.find(o => "selected" in o) || opts[0];
      selects.push({ name: a.name, value: sel ? (sel.value ?? "") : "" }); }
    return { action: fa.action || "", method: (fa.method || "get").toLowerCase(), inputs, selects };
  }
  return null;
}
async function cbLogin(env) {
  if (!env.CB_USER || !env.CB_PASS) throw new Error("identifiants CrewBriefing non configurés (secrets CB_USER et CB_PASS)");
  const jar = {};
  let { r, url } = await cbReq(jar, "https://www.crewbriefing.com/"), html = await r.text();
  const lf = formOf(html, /Account\/Login/i);
  if (!lf) throw new Error("page de connexion Air Support introuvable (réponse " + r.status + " de " + new URL(url).hostname + ")");
  const body = new URLSearchParams();
  for (const x of lf.inputs) if (x.type === "hidden") body.set(x.name, x.value || "");
  body.set("Username", env.CB_USER); body.set("Password", env.CB_PASS);
  ({ r, url } = await cbReq(jar, new URL(lf.action, url).toString(), { method: "POST", body,
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Origin": new URL(url).origin, "Referer": url } }));
  html = await r.text();
  for (let k = 0; k < 4; k++) {   // renvoi automatique (response_mode=form_post) vers crewbriefing.com/signin-oidc
    if (/crewbriefing\.com$/i.test(new URL(url).hostname) && !/signin-oidc/i.test(url)) break;
    const f = formOf(html); if (!f || /Account\/Login/i.test(f.action) || f.method !== "post") break;
    const b = new URLSearchParams(); for (const x of f.inputs) if (x.type === "hidden") b.set(x.name, x.value || "");
    ({ r, url } = await cbReq(jar, new URL(f.action, url).toString(), { method: "POST", body: b, headers: { "Content-Type": "application/x-www-form-urlencoded", "Origin": new URL(url).origin, "Referer": url } }));
    html = await r.text();
  }
  if (/Account\/Login/i.test(url) || /name="Password"/i.test(html)) {
    const msg = /validation-summary-errors[\s\S]*?<li>([\s\S]*?)<\/li>/i.exec(html);
    throw new Error("connexion CrewBriefing refusée" + (msg ? " : " + htmlDec(msg[1].replace(/<[^>]+>/g, "")).trim() : " (identifiant ou mot de passe à vérifier)"));
  }
  const base = (/(https:\/\/[^/]*crewbriefing\.com\/v\d+_\d+_\d+\/)/i.exec(url) || [])[1] || "https://www.crewbriefing.com/v2_5_19/";
  const sess = { jar, base, at: Date.now() };
  if (env.JFA) await env.JFA.put("cb:sess", JSON.stringify(sess), { expirationTtl: 1500 });
  return { ...sess, html, url };
}
async function cbSession(env, force) {
  if (!force && env.JFA) { const s = await env.JFA.get("cb:sess", "json"); if (s?.jar && Date.now() - s.at < 24 * 60e3) return s; }
  return cbLogin(env);
}
// page CrewBriefing avec la session ; reconnexion une fois si la session a expiré
async function cbPage(env, path, opt) {
  for (let k = 0; k < 2; k++) {
    const s = await cbSession(env, k > 0), url = /^https:/.test(path) ? path : s.base + path;
    const R = await cbReq(s.jar, url, opt);
    if (/opscontrol\.aero/i.test(new URL(R.url).hostname)) { if (env.JFA) await env.JFA.delete("cb:sess"); continue; }
    if (env.JFA) await env.JFA.put("cb:sess", JSON.stringify({ jar: s.jar, base: s.base, at: s.at }), { expirationTtl: 1500 });
    return { ...R, s };
  }
  throw new Error("session CrewBriefing refusée après reconnexion");
}
const formBody = (f, extra = {}, opts = {}) => {
  const b = new URLSearchParams();
  for (const x of f.inputs) {
    if (x.type === "hidden" || x.type === "text") b.set(x.name, x.value || "");
    else if (x.type === "checkbox" && (x.checked || opts.allBoxes)) b.append(x.name, x.value || "on");
    else if (x.type === "radio" && x.checked) b.set(x.name, x.value || "on");
  }
  if (opts.allBoxes) { const seen = new Set(f.inputs.filter(x => x.type === "radio" && x.checked).map(x => x.name));   // groupe sans choix : premier bouton
    for (const x of f.inputs) if (x.type === "radio" && !seen.has(x.name)) { b.set(x.name, x.value || "on"); seen.add(x.name); } }
  for (const x of f.selects) b.set(x.name, x.value);
  for (const [k, v] of Object.entries(extra)) b.set(k, v);
  return b;
};
const cellTxt = t => htmlDec(t.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
function cbRows(html) {
  const out = [];
  for (const m of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const L = /FlightMenuPdf\.aspx\?FlightLogID=([^&"'\s]+)&(?:amp;)?iID=(\d+)&(?:amp;)?STD=(\d{12})&(?:amp;)?ETD=(\d{12})/i.exec(m[1]); if (!L) continue;
    const tds = [...m[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(x => cellTxt(x[1]));
    out.push({ id: decodeURIComponent(L[1]), iid: L[2], std: L[3], etd: L[4], dep: tds.find(x => /^[A-Z]{4}$/.test(x)) || "",
      up: tds.find(x => /^\d\d-\d\d \d\d:\d\d$/.test(x)) || "", msgs: /PriorityMsg|InfType%3dMsgs|InfType=Msgs/i.test(m[1]) });
  }
  return out;
}
async function cbList(env, tri) {
  let { r, url, s } = await cbPage(env, "Main.aspx"), html = await r.text();
  const f = formOf(html); if (!f) throw new Error("liste des vols CrewBriefing illisible");
  const body = formBody(f, { __EVENTTARGET: "", __EVENTARGUMENT: "", txtFlightSearchValue: tri, ddlFlightSearchCategories: "Crew Code", ddl_fltPerPage: "30", btnUpdateListSearch: "Search / Update List" });
  ({ r, url } = await cbReq(s.jar, new URL(f.action || "Main.aspx", url).toString(), { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", "Origin": new URL(url).origin, "Referer": url } }));
  html = await r.text();
  if (env.JFA) await env.JFA.put("cb:sess", JSON.stringify({ jar: s.jar, base: s.base, at: s.at }), { expirationTtl: 1500 });
  const gen = /List generated ([\d-]+ [\d:]+) UTC/i.exec(html);
  return { at: new Date().toISOString(), tri, genere: gen ? gen[1] + "Z" : null, flights: cbRows(html) };
}
// résumé lisible d'une page CrewBriefing (diagnostic quand le lien du PDF n'y est pas)
function cbPageInfo(html, url) {
  const f = formOf(html) || { inputs: [] }, title = (/<title>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || "";
  const txt = htmlDec(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  return { page: new URL(url).pathname + new URL(url).search.slice(0, 80), titre: htmlDec(title).trim(), cases: f.inputs.filter(x => x.type === "checkbox").length,
    cochees: f.inputs.filter(x => x.type === "checkbox" && x.checked).length, boutons: f.inputs.filter(x => x.type === "submit").map(x => x.name + "=" + x.value),
    lienPdf: /Flight_[^"']+\.pdf/i.test(html), texte: txt.slice(0, 600) };
}
const cbLink = html => /id="lnkDownloadFlightInfo"[^>]*href="([^"]+)"/i.exec(html) || /href="([^"]*Flight_[^"]+\.pdf\?[^"]+)"/i.exec(html);
async function cbPdf(env, id, iid, std, etd, diag) {
  const path = `FlightMenuPdf.aspx?FlightLogID=${encodeURIComponent(id)}&iID=${iid}&STD=${std}&ETD=${etd}`, trace = [];
  for (let tour = 0; tour < 2; tour++) {
    if (tour) { if (env.JFA) await env.JFA.delete("cb:sess"); await cbPage(env, "Main.aspx"); }   // 2e essai : nouvelle session, liste des vols d'abord (comme le navigateur)
    let { r, url, s } = await cbPage(env, path), html = await r.text();
    trace.push({ etape: "menu", ...cbPageInfo(html, url) });
    let link = cbLink(html);
    for (let k = 0; !link && k < 2; k++) {   // page de choix des rubriques : tout coché, comme le dossier complet du navigateur (log de vol compris)
      const f = formOf(html); if (!f) break;
      const btn = f.inputs.find(x => x.type === "submit" && /continue|next/i.test(x.name + " " + x.value)) || f.inputs.find(x => x.type === "submit");
      const body = formBody(f, btn ? { [btn.name]: btn.value || "" } : {}, { allBoxes: true });
      ({ r, url } = await cbReq(s.jar, new URL(f.action || path, url).toString(), { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", "Origin": new URL(url).origin, "Referer": url } }));
      html = await r.text(); trace.push({ etape: "envoi " + (k + 1), ...cbPageInfo(html, url) });
      link = cbLink(html);
    }
    if (!link) continue;
    let pu = new URL(htmlDec(link[1]), url).toString(); const ref = url;
    // CrewBriefing peut d'abord répondre par une page « génération en cours » : on réessaie jusqu'à ~35 s (8 essais, 5 s d'écart ; limite de 50 requêtes par appel côté Cloudflare)
    let buf = null, last = "", expire = false;
    for (let essai = 0; essai < 8; essai++) {
      if (essai) await new Promise(res => setTimeout(res, 5000));
      ({ r, url } = await cbReq(s.jar, pu, { headers: { "Referer": ref } }));
      const b8 = new Uint8Array(await r.arrayBuffer());
      if (b8.length > 4 && b8[0] === 0x25 && b8[1] === 0x50 && b8[2] === 0x44 && b8[3] === 0x46) { buf = b8; break; }   // « %PDF »
      const h = new TextDecoder().decode(b8.slice(0, 200000));
      const info = cbPageInfo(h, url); last = `${info.page || "?"}${info.titre ? " « " + info.titre + " »" : ""} : ${(info.texte || "").slice(0, 160)}`;
      trace.push({ etape: "pdf " + (essai + 1), statut: r.status, type: r.headers.get("Content-Type") || "", ...info });
      if (/identity\.opscontrol|signin-oidc|name="password"/i.test(url + h)) { last = "session expirée " + last; expire = true; break; }
      const mr = /http-equiv=["']?refresh["']?[^>]*content=["']?\d+\s*;\s*url=([^"'>]+)/i.exec(h) || /(?:location\.href|window\.location)\s*=\s*["']([^"']+)["']/i.exec(h);
      const nl = cbLink(h);
      if (nl) pu = new URL(htmlDec(nl[1]), url).toString(); else if (mr) pu = new URL(htmlDec(mr[1]), url).toString();
    }
    if (!buf) { if (diag) return { diag: trace }; if (expire && !tour) continue; throw new Error("CrewBriefing n'a pas renvoyé de PDF après " + (expire ? "reconnexion" : "8 essais en 35 s") + " (" + last + ")"); }
    if (env.JFA) await env.JFA.put("cb:sess", JSON.stringify({ jar: s.jar, base: s.base, at: s.at }), { expirationTtl: 1500 });
    if (diag) return { diag: trace };
    return { r: new Response(buf, { headers: { "Content-Type": "application/pdf" } }), name: decodeURIComponent(new URL(pu).pathname.split("/").pop()) };
  }
  if (diag) return { diag: trace };
  const last = trace[trace.length - 1] || {};
  throw new Error(`lien du dossier PDF introuvable (page ${last.page || "?"}${last.titre ? " « " + last.titre + " »" : ""}, ${last.cases ?? "?"} rubriques, boutons ${JSON.stringify(last.boutons || [])}) : ${(last.texte || "").slice(0, 220)}`);
}

// ---------- Webcams (Windy Webcams API v3) : adresses d'image valables 10 min (offre gratuite), à afficher telles quelles ----------
async function windyCams(env, lat, lon) {
  if (!env.WINDY_KEY) throw new Error("clé Windy non configurée (secret WINDY_KEY)");
  const u = `https://api.windy.com/webcams/api/v3/webcams?nearby=${lat.toFixed(4)},${lon.toFixed(4)},30&include=images,location,urls&limit=8&lang=fr`;
  const r = await fetch(u, { headers: { "x-windy-api-key": env.WINDY_KEY, "Accept": "application/json" } });
  if (r.status === 401 || r.status === 403) throw new Error("clé Windy refusée (" + r.status + ")");
  if (!r.ok) throw new Error("Windy : réponse " + r.status);
  const j = await r.json(), km = (a, b) => 6371 * 2 * Math.asin(Math.sqrt(Math.sin((b.lat - a.lat) * Math.PI / 360) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin((b.lon - a.lon) * Math.PI / 360) ** 2));
  const cams = (j.webcams || []).filter(w => (w.status || "active") === "active" && (w.images?.current?.preview || w.images?.current?.thumbnail)).map(w => ({
    id: w.webcamId, titre: w.title || "", km: w.location ? +km({ lat, lon }, { lat: w.location.latitude, lon: w.location.longitude }).toFixed(1) : null,
    maj: w.lastUpdatedOn || null, img: w.images.current.preview || w.images.current.thumbnail, lien: w.urls?.detail || `https://www.windy.com/webcams/${w.webcamId}` }))
    .sort((a, b) => (a.km ?? 99) - (b.km ?? 99));
  return { at: new Date().toISOString(), cams };
}

export default {
  async scheduled(ev, env, ctx) { ctx.waitUntil(oskRun(env)); },
  async fetch(req, env = {}) {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type", "Cache-Control": "no-store" };
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const q = new URL(req.url).searchParams;
    const cb = q.get("cb");
    if (cb !== null) {
      let u; try { u = new URL(cb); } catch { u = null; }
      if (!u || u.protocol !== "https:" || !/^(www\.)?crewbriefing\.com$/i.test(u.hostname) || !/^\/efbservice\d+\/documentLink\.aspx$/i.test(u.pathname))
        return new Response("Lien CrewBriefing invalide", { status: 400, headers: cors });
      const r = await fetch(u.toString(), { redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (TFORDEC relais, usage personnel)" }, cf: { cacheTtl: 0 } });
      const h = { ...cors, "Content-Type": r.headers.get("Content-Type") || "application/octet-stream", "Access-Control-Expose-Headers": "Content-Disposition" };
      const cd = r.headers.get("Content-Disposition"); if (cd) h["Content-Disposition"] = cd;
      return new Response(r.body, { status: r.status, headers: h });
    }
    // POST ?jfaadd=1 : stationnements envoyés par l'app
    if (q.get("jfaadd") !== null) {
      const J = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
      if (req.method !== "POST") return J({ err: "POST attendu" }, 405);
      if (!env.JFA) return J({ err: "espace KV « JFA » non lié au relais" }, 503);
      let b; try { b = JSON.parse((await req.text()).slice(0, 10000)); } catch { return J({ err: "JSON invalide" }, 400); }
      return J(await jfaAdd(env, Array.isArray(b?.pts) ? b.pts : [], b?.fleet));
    }
    const cm = q.get("cams");
    if (cm !== null) {
      const [la, lo] = cm.split(",").map(Number);
      if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return new Response("Position invalide", { status: 400, headers: cors });
      try { return new Response(JSON.stringify(await windyCams(env, la, lo)), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } }); }
      catch (e) { return new Response("Webcams : " + (e.message || e), { status: 502, headers: cors }); }
    }
    const cbt = q.get("cblist");
    if (cbt !== null) {
      const tri = cbt.trim().toUpperCase();
      if (!/^[A-Z]{2,4}$/.test(tri)) return new Response("Code équipage invalide (2 à 4 lettres)", { status: 400, headers: cors });
      try { return new Response(JSON.stringify(await cbList(env, tri)), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } }); }
      catch (e) { return new Response("CrewBriefing : " + (e.message || e), { status: 502, headers: cors }); }
    }
    const cbg = q.get("cbget");
    if (cbg !== null) {
      const iid = q.get("iid") || "", std = q.get("std") || "", etd = q.get("etd") || "";
      if (!/^[A-Z0-9-]{4,48}$/i.test(cbg) || !/^\d{1,12}$/.test(iid) || !/^\d{12}$/.test(std) || !/^\d{12}$/.test(etd)) return new Response("Vol CrewBriefing invalide", { status: 400, headers: cors });
      try { const P = await cbPdf(env, cbg, iid, std, etd, q.get("diag") !== null);
        if (P.diag) return new Response(JSON.stringify(P.diag, null, 1), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
        return new Response(P.r.body, { headers: { ...cors, "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${P.name.replace(/[^\w.-]/g, "_")}"`, "Access-Control-Expose-Headers": "Content-Disposition" } }); }
      catch (e) { return new Response("CrewBriefing : " + (e.message || e), { status: 502, headers: cors }); }
    }
    const aw = q.get("awwx");
    if (aw !== null) {
      const list = [...new Set(aw.toUpperCase().split(","))];
      if (!list.length || list.length > 20 || !list.every(x => /^[A-Z][A-Z0-9]{3}$/.test(x))) return new Response("Liste OACI invalide", { status: 400, headers: cors });
      try { return new Response(JSON.stringify(await awWx(env, list)), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } }); }
      catch (e) { return new Response("Aéroweb : " + (e.message || e), { status: 502, headers: cors }); }
    }
    const ei = q.get("eurocimg");
    if (ei !== null) {
      if (!/^[0-9a-f-]{8,40}$/i.test(ei)) return new Response("Identifiant de carte invalide", { status: 400, headers: cors });
      try { const im = await awImg(env, `/api/images/${ei}/`);
        return new Response(im.body, { headers: { ...cors, "Content-Type": im.headers.get("Content-Type") || "image/png", "Cache-Control": "private, max-age=3600" } }); }
      catch (e) { return new Response("EUROC Aéroweb : " + (e.message || e), { status: 502, headers: cors }); }
    }
    const eu = q.get("euroc");
    if (eu !== null) {
      try {
        const R = await awEuroc(env, eu);
        if (R.list) return new Response(JSON.stringify(R, null, 1), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
        return new Response(R.img.body, { headers: { ...cors, "Content-Type": R.img.headers.get("Content-Type") || "image/png", "X-Due": R.due, "X-Receipt": R.rec,
          "X-Size": `${R.w}x${R.h}`, "Access-Control-Expose-Headers": "X-Due, X-Receipt, X-Size" } });
      } catch (e) { return new Response("EUROC Aéroweb : " + (e.message || e), { status: 502, headers: cors }); }
    }
    if (q.get("diag") === "osk") {
      const out = await oskRun(env);
      return new Response(JSON.stringify(out, null, 1), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
    }
    const ll = q.get("adsb") ?? q.get("jfa");
    if (ll !== null) {
      const [lat, lon] = ll.split(",").map(Number);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return new Response("Position invalide", { status: 400, headers: cors });
      const J = o => new Response(JSON.stringify(o), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
      if (q.get("adsb") !== null) {
        const { j, src, log } = await adsbGet("point", lat.toFixed(4), lon.toFixed(4), 15);
        if (!j) return new Response("ADS-B indisponible : " + log.join(" ; "), { status: 502, headers: cors });
        return J({ src, now: j.now || Date.now(), ac: (j.ac || []).filter(a => Number.isFinite(a.lat)).map(a => ({ hex: a.hex, cs: String(a.flight || "").trim(), reg: a.r || "", type: a.t || "",
          lat: a.lat, lon: a.lon, alt: a.alt_baro === "ground" ? "ground" : (typeof a.alt_baro === "number" ? a.alt_baro : null), gs: a.gs ?? null, trk: a.track ?? null, vr: a.baro_rate ?? a.geom_rate ?? null, seen: a.seen_pos ?? a.seen ?? null })) });
      }
      if (!env.JFA) return J({ since: null, pts: [], err: "historique non configuré (espace KV « JFA » non lié au relais)" });
      const keys = new Set(); for (const dl of [-0.03, 0.03]) for (const dn of [-0.05, 0.05]) keys.add(cellKey(lat + dl, lon + dn));
      let pts = []; for (const k of keys) pts = pts.concat((await env.JFA.get(k, "json")) || []);
      pts = pts.filter(p => distM(p, { lat, lon }) < 3000).sort((a, b) => b.t - a.t);
      const since = await env.JFA.get("since");
      return J({ since: since ? +since : null, pts });
    }
    const nt = q.get("notam");
    if (nt !== null) {
      const list = [...new Set(nt.toUpperCase().split(",").filter(x => /^[A-Z0-9]{4}$/.test(x)))];
      if (!list.length || list.length > 20) return new Response("Liste OACI invalide", { status: 400, headers: cors });
      const items = [], errs = [];
      for (const ic of list) {
        try {
          let off = 0, total = Infinity, pages = 0;
          while (off < total && pages < 15) {
            const body = new URLSearchParams({ searchType: "0", designatorsForLocation: ic, designatorForAccountable: "", latDegrees: "", latMinutes: "0", latSeconds: "0",
              longDegrees: "", longMinutes: "0", longSeconds: "0", radius: "10", sortColumns: "5 false", sortDirection: "true", designatorForNotamNumberSearch: "", notamNumber: "",
              radiusSearchOnDesignator: "false", radiusSearchDesignator: "", latitudeDirection: "N", longitudeDirection: "W", freeFormText: "", flightPathText: "",
              flightPathDivertAirfields: "", flightPathBuffer: "4", flightPathIncludeNavaids: "true", flightPathIncludeArtcc: "false", flightPathIncludeTfr: "true",
              flightPathIncludeRegulatory: "false", flightPathResultsType: "All NOTAMs", archiveDate: "", archiveDesignator: "", offset: String(off), notamsOnly: "false",
              filters: "", minRunwayLength: "", minRunwayWidth: "", runwaySurfaceTypes: "", predefinedAbraka: "", predefinedDod: "", flightPathMaxResults: "" });
            const r = await fetch("https://notams.aim.faa.gov/notamSearch/search", { method: "POST", body,
              headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "User-Agent": "Mozilla/5.0 (TFORDEC relais, usage personnel)" } });
            if (!r.ok) throw new Error("FAA " + r.status);
            const txt = await r.text(); let j;
            try { j = JSON.parse(txt); } catch { throw new Error("réponse FAA illisible"); }
            const l = Array.isArray(j.notamList) ? j.notamList : [];
            for (const n of l) { const a = String(n.icaoMessage || "").trim(), b = String(n.traditionalMessage || "").trim();
              items.push({ icao: ic, id: String(n.notamNumber || ""), msg: a.length >= b.length ? a : b }); }
            total = Number.isFinite(+j.totalNotamCount) ? +j.totalNotamCount : 0;
            if (!l.length) break;
            off += l.length; pages++;
          }
        } catch (e) { errs.push(`${ic} : ${e.message || e}`); }
      }
      return new Response(JSON.stringify({ at: new Date().toISOString(), items, errs }), { headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
    }
    const osm = q.get("osm");
    if (osm !== null) {
      const b = osm.split(",").map(Number);
      if (b.length !== 4 || b.some(x => !Number.isFinite(x)) || b[2] <= b[0] || b[3] <= b[1] || b[2] - b[0] > 0.25 || b[3] - b[1] > 0.35 || Math.abs(b[0]) > 85 || Math.abs(b[1]) > 180)
        return new Response("Zone invalide", { status: 400, headers: cors });
      const bb = b.map(x => x.toFixed(4)).join(",");
      const ql = `[out:json][timeout:40][bbox:${bb}];(way["aeroway"="runway"];way["landuse"~"^(farmland|meadow|grass)$"];relation["landuse"~"^(farmland|meadow)$"];way["natural"="water"];relation["natural"="water"];way["waterway"="riverbank"];way["natural"="coastline"];way["highway"~"^(motorway|trunk|primary)$"];);out geom qt;`;
      // plusieurs serveurs Overpass publics : le premier qui répond (20 s maximum chacun)
      const MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"];
      const errs = [];
      for (const m of MIRRORS) {
        try {
          const ac = new AbortController(), t = setTimeout(() => ac.abort(), 20000);
          // requête standard Overpass : POST, formulaire « data= »
          const r = await fetch(m, { method: "POST", signal: ac.signal, body: "data=" + encodeURIComponent(ql),
            headers: { "User-Agent": "TFORDEC relais (usage personnel)", "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded" } });
          const txt = (await r.text()).replace(/^\uFEFF/, ""); clearTimeout(t);
          if (r.ok && /^\s*\{/.test(txt) && txt.includes('"elements"')) return new Response(txt, { status: 200, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=604800", "X-Source": new URL(m).host } });
          const pl = txt.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), ei = pl.search(/runtime error|Error/);   // message d'erreur Overpass
          errs.push(`${new URL(m).host} ${r.status} « ${(ei >= 0 ? pl.slice(ei, ei + 170) : pl.slice(0, 120)).trim()} »`);
        } catch (e) { errs.push(`${new URL(m).host} ${e.name === "AbortError" ? "délai dépassé" : "injoignable"}`); }
      }
      return new Response("Overpass indisponible : " + errs.join(", "), { status: 502, headers: cors });
    }
    const es = q.get("es"), uk = q.get("uk");
    if (es !== null || uk !== null) {
      let url = null;
      if (es === "index") url = "https://aip.enaire.es/AIP/";
      else if (es && /^AD\/AD2\/[A-Z]{4}\/LE_AD_2_[A-Z]{4}[A-Za-z0-9_]*\.(html|pdf)$/.test(es)) url = "https://aip.enaire.es/AIP/contenido_AIP/" + es;
      else if (uk && /^\d{4}-\d{2}-\d{2}-AIRAC\/[A-Za-z0-9_.\/-]+\.(html|pdf)$/.test(uk) && !uk.includes("..")) url = "https://www.aurora.nats.co.uk/htmlAIP/Publications/" + uk;
      if (!url) return new Response("Chemin AIP invalide", { status: 400, headers: cors });
      const r = await fetch(url, { headers: { "User-Agent": "TFORDEC relais (usage personnel)" }, cf: { cacheTtl: 86400, cacheEverything: true } });
      return new Response(r.body, { status: r.status, headers: { ...cors, "Content-Type": r.headers.get("Content-Type") || "application/octet-stream", "Cache-Control": "public, max-age=86400" } });
    }
    const sia = q.get("sia");
    if (sia !== null) {
      if (!/^eAIP_\d{2}_[A-Z]{3}_\d{4}\/FRANCE\/AIRAC-\d{4}-\d{2}-\d{2}\/html\/eAIP\/[A-Za-z0-9_.\/-]+\.(html|pdf)$/.test(sia) || sia.includes(".."))
        return new Response("Chemin eAIP invalide", { status: 400, headers: cors });
      const r = await fetch("https://www.sia.aviation-civile.gouv.fr/media/dvd/" + sia, { headers: { "User-Agent": "TFORDEC relais (usage personnel)" }, cf: { cacheTtl: 86400, cacheEverything: true } });
      return new Response(r.body, { status: r.status, headers: { ...cors, "Content-Type": r.headers.get("Content-Type") || "application/octet-stream", "Cache-Control": "public, max-age=86400" } });
    }
    const ids = (q.get("ids") || "").toUpperCase();
    if (!/^[A-Z0-9]{4}(,[A-Z0-9]{4}){0,39}$/.test(ids)) return new Response("Liste OACI invalide", { status: 400, headers: cors });
    const r = await fetch(`https://aviationweather.gov/api/data/metar?ids=${ids}&format=raw&taf=true&hours=2`,
      { headers: { "User-Agent": "TFORDEC relais meteo (usage personnel)" } });
    return new Response(await r.text(), { status: r.status, headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" } });
  }
};
