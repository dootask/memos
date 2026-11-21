import { randomBytes } from 'node:crypto';
import http from 'node:http';
import httpProxy from 'http-proxy';
import type { AppConfig } from './config.js';
import { DooTaskClient, DooTaskUser } from './dootaskClient.js';
import type { Logger } from './logger.js';
import { MemosClient, SignInResult } from './memosClient.js';
import { UserManager } from './userManager.js';

/** Auth-bypass endpoints blocked so every login goes through DooTask SSO. */
const BLOCKED_PATHS = new Set([
  '/api/v1/auth/signin',
  '/api/v1/users',
  '/memos.api.v1.AuthService/SignIn',
  '/memos.api.v1.UserService/CreateUser',
]);

interface Prefs {
  theme?: string;
  locale?: string;
}

/** Browser bootstrap produced by a successful sign-in. */
interface Bootstrap {
  signedIn: SignInResult;
  prefs: Prefs;
  cookies: string[];
}

const j = (s: string) => JSON.stringify(s);

/** JS that resolves the themed background from a known theme or localStorage. */
const BG_RESOLVER =
  `var __t=THEME_EXPR||(function(){try{return localStorage.getItem('memos-theme')}catch(e){return null}})();` +
  `var __bg=({"default":"#faf9f5","default-dark":"#1d1f23","paper":"#f5ede4"})[__t]||"#faf9f5";`;

/**
 * Inline script + splash injected into Memos' index.html for a flash-free,
 * single-load sign-in. `theme`/`locale` come from DooTask's welcome; when unknown
 * the page keeps whatever is in localStorage.
 */
function injectIndexHtml(html: string, token: string, expiresAt: string, prefs: Prefs): string {
  const themeExpr = prefs.theme ? j(prefs.theme) : 'null';
  const head =
    `<script>(function(){try{` +
    `localStorage.setItem('memos_access_token',${j(token)});` +
    `localStorage.setItem('memos_token_expires_at',${j(expiresAt)});` +
    (prefs.theme ? `localStorage.setItem('memos-theme',${j(prefs.theme)});` : '') +
    (prefs.locale ? `localStorage.setItem('memos-locale',${j(prefs.locale)});` : '') +
    BG_RESOLVER.replace('THEME_EXPR', themeExpr) +
    `document.documentElement.style.background=__bg;` +
    `document.documentElement.style.setProperty('--dtbg',__bg);` +
    `if(history.replaceState)history.replaceState({},'',location.pathname);` +
    `}catch(e){}})();</script>` +
    `<style>#dootask-splash{position:fixed;inset:0;z-index:2147483647;background:var(--dtbg,#faf9f5);` +
    `display:flex;align-items:center;justify-content:center;transition:opacity .25s}` +
    `#dootask-splash .s{width:28px;height:28px;border:3px solid rgba(127,127,127,.25);` +
    `border-top-color:rgba(127,127,127,.85);border-radius:50%;animation:dtspin .8s linear infinite}` +
    `@keyframes dtspin{to{transform:rotate(360deg)}}</style>` +
    `<script>(function(){function rm(){var s=document.getElementById('dootask-splash');` +
    `if(s){s.style.opacity='0';setTimeout(function(){s.parentNode&&s.parentNode.removeChild(s);},250);}}` +
    `function chk(){var r=document.getElementById('root');if(r&&r.childElementCount>0){rm();return true;}return false;}` +
    `function start(){if(chk())return;var r=document.getElementById('root');` +
    `if(r){var o=new MutationObserver(function(){if(chk())o.disconnect();});o.observe(r,{childList:true,subtree:true});}` +
    `setTimeout(rm,8000);}` +
    `if(document.readyState!=='loading')start();else document.addEventListener('DOMContentLoaded',start);})();</script>`;
  const body = `<div id="dootask-splash"><div class="s"></div></div>`;
  return html.replace(/<head[^>]*>/i, (m) => `${m}${head}`).replace(/<\/body>/i, `${body}</body>`);
}

/** How long a sign-in ticket stays redeemable. */
const TICKET_TTL = 60_000;

/**
 * Served on every plain entry load. It handshakes with the DooTask window (SDK
 * protocol v2: post `hello`, receive `welcome` carrying the app token and the
 * current theme/language), trades the app token for a one-time ticket at the SSO
 * endpoint, then reloads the entry with `?ticket=…`. A ticket already in the URL
 * means that reload failed, so it stops instead of looping; outside DooTask (or
 * without a welcome in time) it tells the user to open Memos from DooTask.
 */
function handshakeHtml(ssoPath: string): string {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Memos</title>
<script>try{var t=localStorage.getItem('memos-theme');document.documentElement.style.background=({"default":"#faf9f5","default-dark":"#1d1f23","paper":"#f5ede4"})[t]||"#faf9f5";}catch(e){}</script>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui;color:#888}
.s{width:28px;height:28px;border:3px solid rgba(127,127,127,.25);border-top-color:rgba(127,127,127,.85);border-radius:50%;animation:dtspin .8s linear infinite}
@keyframes dtspin{to{transform:rotate(360deg)}}</style>
</head><body>
<div id="m"><div class="s"></div></div>
<script>
(function(){
  var zh=/^zh/i.test(navigator.language||'');
  var box=document.getElementById('m');
  function fail(){box.innerHTML='';box.textContent=zh?'无法登录 Memos，请从 DooTask 重新打开。':'Unable to sign in. Please reopen Memos from DooTask.';}
  if(window.self===window.top||/[?&]ticket=/.test(location.search)){fail();return;}
  var done=false;
  var timer=setTimeout(function(){if(!done){done=true;fail();}},10000);
  window.addEventListener('message',function(e){
    var d=e.data;
    if(done||e.source!==window.parent||!d||d.dootask!==2||d.kind!=='welcome'||!d.token)return;
    done=true;clearTimeout(timer);
    var s=d.state||{};
    fetch(${j(ssoPath)},{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+d.token},body:JSON.stringify({theme:s.theme,language:s.language})})
      .then(function(r){return r.ok?r.json():null;})
      .then(function(r){if(r&&r.ticket)location.replace(location.pathname+'?ticket='+encodeURIComponent(r.ticket));else fail();})
      .catch(fail);
  });
  window.parent.postMessage({dootask:2,kind:'hello'},'*');
})();
</script>
</body></html>`;
}

function readBearer(req: http.IncomingMessage): string {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

/** Read a small JSON body; anything unparsable (or over 4 KB) yields {}. */
function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 4096) chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(value && typeof value === 'object' ? value : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

export function createServer(cfg: AppConfig, logger: Logger) {
  const memos = new MemosClient(cfg.memosUpstream, cfg.requestTimeout, logger);
  const dootask = new DooTaskClient(cfg.dootaskUrl, cfg.requestTimeout, logger);
  const users = new UserManager(memos, cfg, logger);

  const proxy = httpProxy.createProxyServer({
    target: cfg.memosUpstream,
    changeOrigin: true,
    xfwd: true,
    ws: true,
    proxyTimeout: 0,
    timeout: 0,
  });

  proxy.on('error', (err, _req, res) => {
    logger.error({ err: err.message }, 'proxy error');
    if (res instanceof http.ServerResponse && !res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad gateway');
    }
  });

  const send = (res: http.ServerResponse, status: number, body: string, type = 'text/plain') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
  };
  const sendJson = (res: http.ServerResponse, status: number, obj: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const sendHtml = (res: http.ServerResponse, body: string, cookies?: string[]) => {
    const headers: http.OutgoingHttpHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
    if (cookies) headers['Set-Cookie'] = cookies;
    res.writeHead(200, headers);
    res.end(body);
  };

  // One-time tickets: the SSO endpoint verifies the app token and parks the
  // bootstrap here; the entry reload redeems it within TICKET_TTL.
  const tickets = new Map<string, { boot: Bootstrap; expires: number }>();

  function issueTicket(boot: Bootstrap): string {
    const now = Date.now();
    for (const [id, t] of tickets) if (t.expires <= now) tickets.delete(id);
    const id = randomBytes(24).toString('base64url');
    tickets.set(id, { boot, expires: now + TICKET_TTL });
    return id;
  }

  function redeemTicket(id: string | null): Bootstrap | null {
    if (!id) return null;
    const t = tickets.get(id);
    tickets.delete(id);
    return t && t.expires > Date.now() ? t.boot : null;
  }

  /** Full SSO from a DooTask app token: provision, sync prefs + avatar, build bootstrap. */
  async function bootstrapFromToken(token: string, themeRaw?: string, langRaw?: string): Promise<Bootstrap | null> {
    const dtUser: DooTaskUser | null = await dootask.resolveUser(token);
    if (!dtUser) return null;

    const signedIn = await users.ensureSignedIn(dtUser);
    const username = users.usernameFor(dtUser.userid);
    const { theme, locale } = users.mapPreferences(themeRaw, langRaw);

    await users
      .applyPreferences(username, signedIn.accessToken, themeRaw, langRaw)
      .catch((err) => logger.warn({ err: (err as Error).message }, 'applyPreferences failed'));

    if (dtUser.avatar && !signedIn.user.avatarUrl) {
      const dataUri = await dootask.fetchAvatarDataUri(dtUser.avatar);
      if (dataUri) {
        await users.setAvatar(username, dataUri).catch((err) => logger.warn({ err: (err as Error).message }, 'avatar sync failed'));
      }
    }

    const cookies = signedIn.refreshToken
      ? [`memos_refresh=${signedIn.refreshToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cfg.refreshTtl}`]
      : [];
    return { signedIn, prefs: { theme, locale }, cookies };
  }

  /** SSO endpoint: app token (Authorization: Bearer) → one-time ticket. */
  async function handleSso(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJson(req);
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const boot = await bootstrapFromToken(readBearer(req), str(body.theme), str(body.language));
    if (!boot) return void sendJson(res, 401, { message: 'Invalid DooTask app token.' });
    sendJson(res, 200, { ticket: issueTicket(boot) });
  }

  /**
   * SPA entry. With a valid ticket, serves index.html with the Memos token
   * injected so the app boots authenticated in a single, flash-free load;
   * otherwise serves the handshake page that obtains one.
   */
  async function handleEntry(res: http.ServerResponse, url: URL): Promise<void> {
    const boot = redeemTicket(url.searchParams.get('ticket'));
    const html = boot ? await memos.fetchIndexHtml() : null;
    if (!boot || !html) {
      sendHtml(res, handshakeHtml(cfg.ssoEntryPath.replace(/^\/+/, '')), boot?.cookies);
      return;
    }
    sendHtml(res, injectIndexHtml(html, boot.signedIn.accessToken, boot.signedIn.expiresAt, boot.prefs), boot.cookies);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (path === '/healthz') return void send(res, 200, 'ok');

    // SPA document load (root) — handshake with DooTask, then inject the Memos token.
    const accept = String(req.headers['accept'] || '');
    if (method === 'GET' && (path === '/' || path === '') && accept.includes('text/html')) {
      handleEntry(res, url).catch((err) => {
        logger.error({ err: (err as Error).message }, 'entry failed');
        if (!res.headersSent) send(res, 500, 'Entry error');
      });
      return;
    }

    if (method === 'POST' && path === cfg.ssoEntryPath) {
      handleSso(req, res).catch((err) => {
        logger.error({ err: (err as Error).message }, 'sso failed');
        if (!res.headersSent) sendJson(res, 500, { message: 'SSO error' });
      });
      return;
    }

    // Force SSO: block direct sign-in / self-registration (REST + connect-RPC).
    // Token renewal uses Memos' own memos_refresh cookie; a reload re-runs SSO.
    if (method === 'POST' && BLOCKED_PATHS.has(path)) {
      return void sendJson(res, 403, { message: 'Direct sign-in is disabled. Open Memos from DooTask.' });
    }

    proxy.web(req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    proxy.ws(req, socket, head);
  });

  return { server, users };
}
