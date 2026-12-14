/* Minimal offline shell for Kanban Board (v0.02).
   Network-first for the page and its two files (style.css, app.js) so updates always win; a cached copy is used only
   when the Pi is unreachable.
   Never caches or serves /api/*, /healthz, or /login from the cache: those always go to the network.
   Browsers only run this on secure origins (http://localhost on the Pi TV,
   or HTTPS later); phones on plain http://<pi-ip>:8080 skip it until v0.03 adds HTTPS. */
const CACHE='kanban-shell-v0.02b';
const ASSETS=['style.css','app.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>Promise.all(['./'].concat(ASSETS).map(u=>c.add(u)))).catch(()=>{}));self.skipWaiting();});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
function fromLogin(r){const p=new URL(r.url).pathname;return p==='/login'||p.startsWith('/login/');}
self.addEventListener('fetch',e=>{
  const req=e.request,u=new URL(req.url);
  if(req.method!=='GET'||u.origin!==self.location.origin||u.pathname.includes('/api/')||u.pathname.endsWith('/healthz')||u.pathname==='/login'||u.pathname.startsWith('/login/'))return;
  const asset=ASSETS.some(a=>u.pathname.endsWith('/'+a));
  if(req.mode==='navigate'){
    e.respondWith(fetch(req).then(r=>{if(r.ok&&!fromLogin(r)){const cp=r.clone();caches.open(CACHE).then(c=>c.put('./',cp));}return r;})
      .catch(()=>caches.match('./').then(r=>r||new Response('Board server unreachable',{status:503,headers:{'Content-Type':'text/plain'}}))));
    return;
  }
  if(!asset)return;
  e.respondWith(fetch(req).then(r=>{if(r.ok&&!r.redirected&&!fromLogin(r)){const cp=r.clone();caches.open(CACHE).then(c=>c.put(req,cp));}return r;})
    .catch(()=>caches.match(req).then(r=>r||new Response('',{status:503}))));
});
