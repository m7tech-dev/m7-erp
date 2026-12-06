// M7 ERP — Service Worker (v76)
// Regra: arquivos do app SEMPRE rede primeiro; cache só serve de reserva offline.
// Assim, uma atualização publicada nunca fica presa em cache antigo, mesmo sem trocar o número abaixo.
const CACHE_NAME = "m7-controle-v76";
const APP_ASSETS = ["./", "./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png", "./m7-logo.png", "./stock-ledger.js", "./purchases.js", "./payables.js", "./purchase-returns.js", "./thermal-printer.js"];
const SUPABASE_LIB = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.min.js";
const APP_ASSET_PATHS = new Set(APP_ASSETS.map(asset => new URL(asset, self.location.href).pathname));
const INDEX_URL = new URL("./index.html", self.location.href).toString();

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache =>
    // cache:"reload" ignora o cache HTTP do navegador/CDN: guarda sempre a versão mais nova do servidor.
    Promise.all(APP_ASSETS.map(a => fetch(new Request(a, { cache: "reload" })).then(r => { if (r.ok) return cache.put(a, r); }).catch(() => {})))
      .then(() => fetch(SUPABASE_LIB, { mode: "cors" }).then(r => { if (r.ok) return cache.put(SUPABASE_LIB, r); }).catch(() => {}))
  ));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys().then(names => Promise.all(
      names.filter(n => n.startsWith("m7-controle-") && n !== CACHE_NAME).map(n => caches.delete(n))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  if (request.url === SUPABASE_LIB) {
    event.respondWith(
      fetch(request).then(response => {
        if (response && response.ok) { const copy = response.clone(); caches.open(CACHE_NAME).then(c => c.put(SUPABASE_LIB, copy)); }
        return response;
      }).catch(() => caches.match(SUPABASE_LIB).then(cached => cached || Response.error()))
    );
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;          // nunca intercepta Supabase/APIs
  if (!APP_ASSET_PATHS.has(url.pathname)) return;           // só o "casco" estático do app

  const isPage = request.mode === "navigate";
  const networkRequest = isPage ? request : new Request(request, { cache: "no-cache" });
  event.respondWith(
    fetch(networkRequest).then(response => {
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(c => c.put(isPage ? INDEX_URL : request, copy));
      }
      return response;
    }).catch(() =>
      caches.match(isPage ? INDEX_URL : request, { ignoreSearch: true })
        .then(cached => cached || (isPage ? caches.match(INDEX_URL) : Response.error()))
    )
  );
});
