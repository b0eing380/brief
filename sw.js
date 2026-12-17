// brief. — mode hors ligne (version GitHub)
// L'application (page, brief.dat chiffré, bibliothèques) : réseau d'abord, copie gardée pour l'ouvrir sans réseau.
// Réponses du relais (météo, NOTAM, cartes…) et fonds de carte : réseau d'abord, dernière copie si hors ligne,
// marquée « x-sw-at » (heure de la copie) pour que l'app l'affiche comme donnée en cache. Les PDF CrewBriefing ne sont pas copiés ici.
const VER = "20261217d", APP = "brief-app-" + VER, RT = "brief-data";
const CORE = ["./", "index.html", "brief.dat?v=" + VER, "pdfjs.js", "pdfjs-worker.js", "pdf-lib.js", "config.js"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(APP).then(c => Promise.all(CORE.map(u => c.add(new Request(u, { cache: "reload" })).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(K => Promise.all(K.filter(k => k.startsWith("brief-app-") && k !== APP).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const stamp = async res => { const h = new Headers(res.headers); h.set("x-sw-at", new Date().toISOString());
  return new Response(await res.clone().blob(), { status: res.status, statusText: res.statusText, headers: h }); };
async function trim(c, max) { const k = await c.keys(); for (let i = 0; i < k.length - max; i++) await c.delete(k[i]); }

self.addEventListener("fetch", e => {
  const r = e.request; if (r.method !== "GET") return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    e.respondWith((async () => {
      const c = await caches.open(APP);
      // revalidation systématique auprès de GitHub (sinon Safari peut garder l'ancienne version jusqu'à 10 min)
      try { const res = await fetch(r.url, { cache: "no-cache", credentials: "same-origin" }); if (res.ok) c.put(r, res.clone()).catch(() => {}); return res; }
      catch (err) { return (await c.match(r, { ignoreSearch: true })) || (r.mode === "navigate" ? await c.match("index.html", { ignoreSearch: true }) : null) || Response.error(); }
    })());
    return;
  }
  const relay = (/\.workers\.dev$/.test(u.hostname) && !u.searchParams.has("cbget")) || u.hostname === "api.open-meteo.com";   // météo du modèle (coupe) : même traitement que le relais
  const tiles = /(^|\.)api\.mapbox\.com$/.test(u.hostname) || /(^|\.)view\.eumetsat\.int$/.test(u.hostname);
  if (!relay && !tiles) return;
  e.respondWith((async () => {
    const c = await caches.open(RT);
    try {
      const res = await fetch(r);
      if (relay ? res.ok : res.ok || res.type === "opaque") (relay ? stamp(res) : Promise.resolve(res.clone())).then(x => c.put(r, x)).then(() => trim(c, 400)).catch(() => {});
      return res;
    } catch (err) { const hit = await c.match(r); if (hit) return hit; throw err; }
  })());
});
