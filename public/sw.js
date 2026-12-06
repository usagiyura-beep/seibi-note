/* 整備ノート: ホーム画面アプリの裏方。
   - 画面の部品は、まず新しいものを取りに行き (更新がすぐ届く)、つながらないときは前に取ったものを出す。
   - 写真 (/_blob/...) は変わらないので、一度見たものは端末に取っておく。
   - /api/ は取っておかない。
   - 通知を受け取って表示し、押されたらアプリを開く。 */
const SHELL = "seibi-shell-v1", PHOTOS = "seibi-photos-v1";
self.addEventListener("install", e => e.waitUntil(caches.open(SHELL).then(c => c.addAll(["/", "/app.js", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"])).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== SHELL && k !== PHOTOS).map(k => caches.delete(k)))).then(() => self.clients.claim())));
const fresh = (req, ms) => new Promise((ok, no) => { const t = setTimeout(() => no(new Error("slow")), ms); fetch(req).then(r => { clearTimeout(t); ok(r); }, e => { clearTimeout(t); no(e); }); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || u.pathname.startsWith("/api/")) return;
  if (u.pathname.startsWith("/_blob/")) {
    e.respondWith(caches.open(PHOTOS).then(async c => (await c.match(e.request)) || fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; })));
    return;
  }
  e.respondWith(fresh(e.request, 5000).then(r => { if (r.ok && r.type === "basic" && !r.redirected) { const k = r.clone(); caches.open(SHELL).then(c => c.put(e.request, k)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || (e.request.mode === "navigate" ? caches.match("/") : Response.error()))));
});
self.addEventListener("push", e => {
  let d = {}; try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.title || "整備ノート", { body: d.body || "", tag: d.tag || "seibi", renotify: true, icon: "/icon-192.png", badge: "/icon-192.png", data: { url: d.url || "/" } }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = e.notification.data?.url || "/";
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => { const c = cs.find(x => "focus" in x); return c ? c.focus() : self.clients.openWindow(url); }));
});
