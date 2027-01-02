import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { getSession, latestSession, listSessions, startLogin, startSmsLogin, sendSmsCode, verifySmsLogin } from './login/index.ts';
import { pngDataUrl } from './qr.js';
import { createServer } from './server.js';
import { adminAsset, adminPage } from './admin.js';
import { probeDirectAccount } from './admin/index.ts';
import { poolView, resetCooldown, setStrategy, updateAccount, loadPool } from './pool.js';
import { runCheckin } from './checkin/index.ts';
import { buildCreditUsageReport, refreshCredits } from './credits/index.ts';
import { buildStats, RANGES } from './stats.js';
import { BRIDGE_HOME } from './paths.js';
import { ensureAccount, removeAccount } from './accounts.js';
import { info, warn } from './log.js';
import { createApiAuthCheck, handleApiRequest, handleApiSettingsApi } from './api-server.js';
import {
  WS_PING_MS,
  WS_PONG_GRACE_MS,
  assertHandshake,
  createWebSocketTransport,
} from './websocket.js';

/** 登录页：手机上打开就能看到二维码，扫完自动跳状态。 */
function page(sessionId, initial, embed = false) {
  const data = JSON.stringify(initial).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<link rel="icon" href="data:,"/>
<title>WorkBuddy 扫码登录</title>
<style>
  :root{color-scheme:light dark;--bg:#f6f7f9;--fg:#111;--muted:#6b7280;--card:#fff;--line:#e5e7eb;--brand:#7c5cff}
  @media (prefers-color-scheme:dark){:root{--bg:#0e0f13;--fg:#f3f4f6;--muted:#9ca3af;--card:#171922;--line:#262a36}}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--fg);
       font-family:ui-sans-serif,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;padding:24px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:28px;max-width:100%;width:460px;
        box-shadow:0 12px 40px rgba(0,0,0,.08)}
  h1{font-size:19px;margin:0 0 4px}
  p{margin:0;color:var(--muted);font-size:13px;line-height:1.6}
  .qr{margin:22px auto;width:260px;height:260px;border-radius:16px;background:#fff;padding:12px;
      border:1px solid var(--line);display:flex;align-items:center;justify-content:center}
  .qr img{width:100%;height:100%;image-rendering:pixelated}
  .status{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600;justify-content:center;margin:8px 0 4px}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--brand);animation:pulse 1.4s infinite}
  .dot.ok{background:#16a34a;animation:none}
  .dot.bad{background:#ef4444;animation:none}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
  .link{word-break:break-all;font-size:12px;color:var(--muted);margin-top:14px;line-height:1.5}
  .link a{color:var(--brand)}
  .err{margin-top:10px;color:#ef4444;font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
  .meta{margin-top:18px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted);
        display:grid;gap:6px}
  code{background:rgba(127,127,127,.12);padding:1px 6px;border-radius:6px;font-size:12px}
  body.embed{background:transparent;padding:0;display:block}
  body.embed .card{border:0;box-shadow:none;border-radius:0;padding:18px;width:100%}
  body.embed h1{font-size:16px}
</style></head>
<body class="${embed ? 'embed' : ''}"><div class="card">
  <h1>WorkBuddy 扫码登录</h1>
  <p>用 WorkBuddy / 微信扫码，或打开下方链接在官方登录页用手机号验证码授权；页面会自动更新状态。</p>
  <div class="qr"><img id="qr" alt="登录二维码" src=""/></div>
  <div class="status"><span class="dot" id="dot"></span><span id="st">正在获取二维码…</span></div>
  <div class="err" id="err"></div>
  <div class="link" id="link"></div>
  <div class="meta">
    <div>账号：<code id="acc"></code></div>
    <div>会话：<code id="sid"></code></div>
    <div>状态机：starting → waiting_scan → authorized</div>
  </div>
</div>
<script>
const SID=${JSON.stringify(sessionId)};
let data=${data};
const $=(id)=>document.getElementById(id);
function paint(d){
  if(!d) return;
  data=d;
  $('acc').textContent=d.account||'-';
  $('sid').textContent=d.id||SID;
  const map={starting:'正在申请登录链接…',waiting_scan:'等待扫码或打开登录页授权',
             authorized:'已登录，可以回到 Agent 继续',failed:'登录失败',
             timeout:'登录链接已过期',cancelled:'已取消'};
  $('st').textContent=map[d.status]||d.status;
  const dot=$('dot'); dot.className='dot'+(d.status==='authorized'?' ok':(d.status==='failed'||d.status==='timeout'?' bad':''));
  if(d.url&&!$('qr').dataset.loaded){ $('qr').src='/api/qr/'+SID; $('qr').dataset.loaded='1';
    $('link').innerHTML='链接：<a href="'+d.url+'">'+d.url+'</a>'; }
  $('err').textContent=d.error?String(d.error):'';
}
paint(data);
async function tick(){
  try{
    const r=await fetch('/api/status/'+SID); const j=await r.json();
    if(j.ok) paint(j.session);
    if(['authorized','failed','timeout','cancelled'].includes(j.session?.status)) return;
  }catch(e){}
  setTimeout(tick,1500);
}
tick();
</script></body></html>`;
}

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  if (!res || res.destroyed || res.writableEnded) return false;
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // The response already crossed a failed terminal path.
    }
    return false;
  }
  try {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
    return true;
  } catch {
    try {
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch {
      // The peer may reset between the header and body writes.
    }
    return false;
  }
}

function json(res, code, obj) {
  send(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 监听地址是否只对本机可见。非回环意味着同网段的任何人都能连上来。 */
function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return value === 'localhost'
    || value === '::1'
    || value === '127.0.0.1'
    || value.startsWith('127.');
}

function tokensMatch(got, expected) {
  const a = Buffer.from(String(got ?? ''), 'utf8');
  const b = Buffer.from(String(expected ?? ''), 'utf8');
  if (!b.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 管理接口门禁。语义由**监听地址**决定，不是由「有没有配 token」决定：
 *  - 回环监听：只有本机连得上，未设 token 时默认放行（本地开发业态）。
 *  - 非回环监听：必须设 WB_ADMIN_TOKEN，否则 startHttpServer 直接拒绝启动。
 *    以前是「没设 token 就全开」，于是 wb http --host 0.0.0.0 等于把
 *    「关远程鉴权」「建 Key」两个接口送给整个网段。
 *
 * token 只从请求头读。查询串里的 token 会进浏览器历史和反代日志，
 * 因此只有管理页本身（浏览器没法带自定义头）接受它，页面会立刻把它从地址栏抹掉。
 */
function createAdminGate({ host, token }) {
  const expected = String(token ?? '').trim();
  const required = Boolean(expected);
  if (!required && !isLoopbackHost(host)) {
    throw Object.assign(
      new Error(
        [
          '拒绝在 ' + host + ' 上监听：非回环地址必须设置 WB_ADMIN_TOKEN，',
          '否则同网段的任何人都能通过管理接口改配置或创建 API Key。',
          '要么设 WB_ADMIN_TOKEN，要么只监听 127.0.0.1。',
        ].join(''),
      ),
      { code: 'ADMIN_TOKEN_REQUIRED' },
    );
  }
  return {
    required,
    /** API 请求：只认请求头。 */
    allows(req) {
      if (!required) return true;
      return tokensMatch(req.headers['x-wb-token'], expected);
    },
    /** 管理页本身：允许首次用 ?token= 引导，页面随后会清掉地址栏。 */
    allowsPage(req, url) {
      if (!required) return true;
      if (tokensMatch(req.headers['x-wb-token'], expected)) return true;
      return tokensMatch(url.searchParams.get('token'), expected);
    },
  };
}

/** 管理页令牌引导页：401 仍保持 401，但提供本机已存令牌自动恢复 + 手动输入两个入口。 */
function tokenPromptPage() {
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>需要管理令牌 · WorkBuddy Bridge</title>
<style>
  :root{color-scheme:dark;--bg:#0b0d12;--card:#141720;--line:rgba(255,255,255,.1);--ink:#f2f4f8;--ink2:#a6adbc;--ink3:#6c7486;--accent:#4f7cff;--bad:#f25f66}
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(600px 300px at 50% 0%,rgba(79,124,255,.12),transparent),var(--bg);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;color:var(--ink);padding:20px}
  .card{width:min(420px,100%);background:var(--card);border:1px solid var(--line);border-radius:18px;padding:30px 28px;box-shadow:0 24px 60px rgba(0,0,0,.45)}
  .logo{width:42px;height:42px;border-radius:12px;background:rgba(79,124,255,.14);border:1px solid rgba(79,124,255,.3);display:grid;place-items:center;font-weight:700;color:#7a9eff;margin-bottom:18px;font-size:18px}
  h1{margin:0 0 8px;font-size:19px;font-weight:650}p{margin:0 0 18px;font-size:13px;color:var(--ink2);line-height:1.6}
  label{display:block;font-size:12px;color:var(--ink3);margin-bottom:7px;font-weight:550}
  .row{display:flex;gap:8px}input{flex:1;height:40px;padding:0 12px;border-radius:10px;border:1px solid rgba(255,255,255,.15);background:#0e1017;color:var(--ink);font-family:ui-monospace,monospace;font-size:13px;outline:none}input:focus{border-color:var(--accent)}
  button{height:40px;padding:0 18px;border:0;border-radius:10px;background:var(--accent);color:#fff;font-weight:600;font-size:13.5px;cursor:pointer;white-space:nowrap}button:hover{filter:brightness(1.08)}button:disabled{opacity:.6;cursor:wait}
  .err{margin-top:12px;color:var(--bad);font-size:12px;min-height:18px}
  .hint{margin-top:16px;padding-top:14px;border-top:1px solid var(--line);font-size:11.5px;color:var(--ink3);line-height:1.6}code{font-family:ui-monospace,monospace;background:rgba(255,255,255,.06);padding:1px 5px;border-radius:4px;color:var(--ink2)}
</style></head>
<body><div class="card">
  <div class="logo">W</div>
  <h1 id="t-title">需要管理令牌</h1>
  <p id="t-desc">首次打开管理页需要在地址后带 <code>?token=你的令牌</code>，或在下方输入令牌。验证通过后会记住在当前浏览器，之后刷新不再需要重新输入。</p>
  <form id="t-form"><label for="t-input">管理令牌（WB_ADMIN_TOKEN）</label><div class="row"><input id="t-input" type="password" placeholder="粘贴管理令牌…" autocomplete="off" autofocus/><button type="submit" id="t-btn">进入</button></div><div class="err" id="t-err"></div></form>
  <div class="hint">令牌只保存在你自己的浏览器本地，不会写入 URL 历史或发送给第三方；后续 API 请求一律通过请求头鉴权。</div>
</div>
<script>
(function(){
  var STORAGE_KEY = 'wb-admin-token';
  function save(t){ try { localStorage.setItem(STORAGE_KEY, t); } catch(_){} }
  function read(){ try { return localStorage.getItem(STORAGE_KEY) || ''; } catch(_){ return ''; } }
  function clear(){ try { localStorage.removeItem(STORAGE_KEY); } catch(_){} }
  function go(t){ location.replace('/admin?token=' + encodeURIComponent(t)); }
  function verify(t, fromCache){
    t = String(t || '').trim();
    if (!t) { showErr('请输入管理令牌'); return; }
    document.getElementById('t-btn').disabled = true;
    fetch('/api/api-compat', { headers: { 'x-wb-token': t } }).then(function(r){
      if (r.ok) { save(t); go(t); return; }
      clear();
      document.getElementById('t-btn').disabled = false;
      showErr(fromCache ? '浏览器中保存的令牌已失效，请重新输入当前管理令牌。' : '令牌不正确，请核对 WB_ADMIN_TOKEN 后重试。');
    }).catch(function(){
      document.getElementById('t-btn').disabled = false;
      showErr('无法连接管理服务，请稍后重试。');
    });
  }
  function showErr(m){ document.getElementById('t-err').textContent = m; }
  document.getElementById('t-form').addEventListener('submit', function(e){ e.preventDefault(); verify(document.getElementById('t-input').value, false); });
  var saved = read();
  if (saved) {
    document.getElementById('t-title').textContent = '正在恢复登录…';
    verify(saved, true);
  }
})();
</script></body></html>`;
}

/**
 * 启动本地 HTTP 服务：
 *  - /login            → 最近一次登录
 *  - /login/:id        → 指定登录会话
 *  - /api/status/:id   → 状态 JSON
 *  - /api/qr/:id       → 二维码 PNG
 *  - /mcp              → （可选）Streamable HTTP MCP 入口
 */
export async function startHttpServer({
  port = 7666,
  host = '127.0.0.1',
  mcp = false,
  apiDeps = {},
  adminToken = process.env.WB_ADMIN_TOKEN,
} = {}) {
  const admin = createAdminGate({ host, token: adminToken });
  const transports = new Map();
  const activeSockets = new Set();
  const activeWebSockets = new Set();
  // Persistence belongs to this server instance, not the process. This keeps
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    try {
      if (mcp && p === '/mcp') {
        await handleMcp(req, res, transports);
        return;
      }

      if (p === '/health' && req.method === 'GET') {
        return json(res, 200, { status: 'ok' });
      }

      if (p.startsWith('/v1/')) {
        if (await handleApiRequest({ req, res, url, deps: apiDeps })) return;
      }

      if (p === '/api/api-compat' || p.startsWith('/api/api-compat/')) {
        if (!admin.allows(req)) {
          return json(res, 401, { ok: false, error: '需要管理令牌' });
        }
        await handleApiSettingsApi(req, res, url);
        return;
      }

      if (p.startsWith('/admin/assets/')) {
        const asset = adminAsset(p);
        if (!asset) return send(res, 404, 'not found');
        res.writeHead(200, {
          'content-type': asset.type,
          'cache-control': 'no-cache',
        });
        res.end(asset.body);
        return;
      }

      if (p === '/' || p === '/admin') {
        if (!admin.allowsPage(req, url)) return send(res, 401, tokenPromptPage(), 'text/html; charset=utf-8');
        send(res, 200, adminPage({ home: BRIDGE_HOME, token: admin.required ? String(adminToken) : '' }), 'text/html; charset=utf-8');
        return;
      }

      // ------------------------------------------------------- 号池 API
      if (p === '/api/stats') {
        if (!admin.allows(req)) return json(res, 401, { ok: false, error: '需要管理令牌' });
        let range = url.searchParams.get('range') || 'today';
        if (!RANGES[range]) range = 'today';
        const pool = loadPool();
        const stats = buildStats(pool, range);
        // 积分历史与 token 历史共用 range 窗口，但保持独立口径；前端无需自行累计。
        const creditUsage = buildCreditUsageReport(pool.series?.creditHistory, range, stats.generatedAt);
        return json(res, 200, { ok: true, ...stats, creditUsage });
      }

      if (p.startsWith('/api/pool')) {
        if (!admin.allows(req)) return json(res, 401, { ok: false, error: '需要管理令牌' });
        if (await handlePoolApi(req, res, url, p)) return;
      }

      // ------------------------------------------------------- 积分 API
      if (p === '/api/credits') {
        if (!admin.allows(req)) return json(res, 401, { ok: false, error: '需要管理令牌' });
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' });
        const force = url.searchParams.get('refresh') === '1';
        const snapshot = await refreshCredits({ force });
        return json(res, 200, snapshot);
      }

      if (p === '/api/checkin') {
        if (!admin.allows(req)) return json(res, 401, { ok: false, error: '需要管理令牌' });
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
        const body = await readBody(req);
        // 管理页与 CLI 都会打这里：面板要求一键即领，所以默认 claim 为真，
        // 只有显式传 false 才是「只查状态」的预览。
        const result = await runCheckin({
          accounts: Array.isArray(body.accounts) ? body.accounts.map(String) : undefined,
          claim: body.claim !== false,
          concurrency: Number(body.concurrency) || undefined,
        });
        return json(res, 200, { ok: true, ...result }), true;
      }

      if (p === '/api/login/sms/start' || p === '/api/login/sms/send' || p === '/api/login/sms/verify') {
        if (!admin.allows(req)) return json(res, 401, { ok: false, error: '需要管理令牌' });
        if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
        try {
          const body = await readBody(req, 16 * 1024);
          if (p === '/api/login/sms/start') {
            const { sessionState } = await startSmsLogin();
            return json(res, 200, { ok: true, sessionState });
          }
          const sessionState = String(body.sessionState || '').trim();
          const phone = String(body.phone || '').trim();
          if (!sessionState) return json(res, 400, { ok: false, error: '缺少 sessionState' });
          if (!phone) return json(res, 400, { ok: false, error: '缺少手机号' });
          if (p === '/api/login/sms/send') {
            const sent = await sendSmsCode(sessionState, phone);
            return json(res, 200, { ok: true, ...sent });
          }
          const code = String(body.code || '').trim();
          if (!code) return json(res, 400, { ok: false, error: '缺少验证码' });
          const account = String(body.account || '').trim() || undefined;
          const result = await verifySmsLogin({ account, sessionState, phone, code });
          if (result.ok) refreshCredits({ force: true }).catch(() => {});
          return json(res, 200, result);
        } catch (err) {
          const status = Number(err && err.status);
          return json(res, status >= 400 && status < 600 ? status : 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (p === '/login') {
        const s = latestSession();
        send(res, 200, page(s?.id || '', s ? s.snapshot() : null, url.searchParams.has('embed')), 'text/html; charset=utf-8');
        return;
      }

      const m = p.match(/^\/login\/([\w.-]+)$/);
      if (m) {
        const s = getSession(m[1]);
        if (!s) return send(res, 404, '会话不存在或已过期');
        send(res, 200, page(s.id, s.snapshot(), url.searchParams.has('embed')), 'text/html; charset=utf-8');
        return;
      }

      const st = p.match(/^\/api\/status\/([\w.-]+)$/);
      if (st) {
        const s = getSession(st[1]);
        if (!s) return send(res, 404, JSON.stringify({ ok: false, error: 'not found' }), 'application/json');
        send(res, 200, JSON.stringify({ ok: true, session: s.snapshot() }), 'application/json');
        return;
      }

      const qr = p.match(/^\/api\/qr\/([\w.-]+)$/);
      if (qr) {
        const s = getSession(qr[1]);
        if (!s?.url) return send(res, 404, 'no qr');
        const dataUrl = await pngDataUrl(s.url);
        const b64 = dataUrl.split(',')[1];
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(Buffer.from(b64, 'base64'));
        return;
      }

      if (p === '/api/sessions') {
        send(res, 200, JSON.stringify({ ok: true, sessions: listSessions() }), 'application/json');
        return;
      }

      send(res, 404, 'Not Found');
    } catch (err) {
      warn(`HTTP ${p}: ${err.message}`);
      send(res, 500, 'internal error');
    }
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  // Applied to every accepted TCP session, including the WebSocket upgrade.
  server.prependListener('connection', (socket) => {
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/v1/responses' && url.pathname !== '/v1/responses/') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let result;
    try {
      const auth = createApiAuthCheck(apiDeps)(req);
      if (!auth.ok) {
        socket.write(`HTTP/1.1 ${auth.status} ${auth.status === 401 ? 'Unauthorized' : 'Not Found'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        socket.destroy();
        return;
      }
      const accept = assertHandshake(req);
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'));
      result = auth;
    } catch {
      socket.destroy();
      return;
    }
    let session;
    const ws = createWebSocketTransport(socket, {
      observer: true,
      // Responses owns an upstream account lease while a generation is active.
      // Production always requires peer liveness; fixtures may only shorten
      // the intervals so CI does not wait for the 15s/10s defaults.
      requireClientPong: true,
      pingMs: apiDeps.wsPingMs ?? WS_PING_MS,
      pongGraceMs: apiDeps.wsPongGraceMs ?? WS_PONG_GRACE_MS,
      onMessage(message) {
        if (message?.type === 'response.interrupt') {
          session?.interrupt();
          return;
        }
        if (message?.type === 'response.create' || message?.type === 'create') {
          session?.create(message);
          return;
        }
        ws.send({
          type: 'error',
          error: { code: 'unsupported_command', message: 'expected response.create or response.interrupt' },
        });
      },
      onClose(info) {
        activeWebSockets.delete(ws);
        warn(`Responses WebSocket closed: ${info.kind}`);
        return session?.close(info);
      },
    });
    activeWebSockets.add(ws);
    session = result.responses.wsSession({
      ws,
      send: (message) => ws.send(message),
      config: result.config,
      clientKey: result.clientKey,
    });
    if (head?.length) socket.emit('data', head);
  });

  const actual = server.address().port;
  info(`登录页：http://${host === '0.0.0.0' ? 'localhost' : host}:${actual}/login`);
  if (mcp) info(`MCP over HTTP：http://${host}:${actual}/mcp`);

  return {
    server,
    port: actual,
    sockets: activeSockets,
    waitForConnections: (predicate = (items) => items.length === 0, timeoutMs = 3000) => (
      waitForConnections(activeSockets, predicate, timeoutMs)
    ),
    close: ({ graceMs = 3000 } = {}) => closeServer({
      server,
      sockets: activeSockets,
      graceMs,
      webSockets: activeWebSockets,
    }),
  };
}

async function waitForConnections(sockets, predicate, timeoutMs = 3000, intervalMs = 10) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (!predicate([...sockets])) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return true;
}

async function closeServer({ server, sockets, webSockets, graceMs }) {
  for (const ws of webSockets) ws.close(1001, 'server shutting down');
  let closeError = null;
  server.close((error) => {
    closeError = error;
  });
  await waitForConnections(sockets, (items) => items.length === 0, graceMs);
  for (const socket of sockets) socket.destroy();
  for (const ws of webSockets) ws.terminate();
  const cleared = await waitForConnections(
    sockets,
    (items) => items.length === 0,
    Math.min(500, graceMs),
  );
  if (!cleared) {
    throw Object.assign(
      new Error(`server connections did not close (${sockets.size} remaining)`),
      { code: 'SERVER_CLOSE_TIMEOUT' },
    );
  }
  if (closeError) throw closeError;
}

/** 号池 REST 接口。返回 true 表示已处理，false 交给后续路由。 */
async function handlePoolApi(req, res, url, p) {
  const parts = p.split('/').filter(Boolean); // api / pool / :name / :action
  const name = parts[2] ? decodeURIComponent(parts[2]) : null;
  const action = parts[3] || null;

  try {
    if (!name) {
      if (req.method === 'GET') {
        return json(res, 200, { ok: true, ...poolView() }), true;
      }
      if (req.method === 'PATCH') {
        const body = await readBody(req);
        const strategy = setStrategy(body.strategy);
        return json(res, 200, { ok: true, strategy }), true;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const account = String(body.name || '').trim();
        if (!account) throw new Error('缺少账号名');
        ensureAccount(account);
        return json(res, 200, { ok: true, account }), true;
      }
      return json(res, 405, { ok: false, error: 'method not allowed' }), true;
    }

    if (action === 'action') {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' }), true;
      const body = await readBody(req);

      if (body.action === 'reset') {
        resetCooldown(name);
        return json(res, 200, { ok: true }), true;
      }
      if (body.action === 'test') {
        const result = await probeDirectAccount(name);
        return json(res, 200, {
          ok: true,
          result,
          message: result.ok
            ? `${name} 可用 · ${(result.durationMs / 1000).toFixed(1)}s`
            : `${name} 失败：${result.error}`,
        }), true;
      }
      if (body.action === 'login') {
        const session = await startLogin({ account: name });
        return json(res, 200, { ok: true, sessionId: session.id, url: session.url || null }), true;
      }
      return json(res, 400, { ok: false, error: `未知操作 ${body.action}` }), true;
    }

    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const entry = updateAccount(name, body);
      return json(res, 200, { ok: true, account: entry }), true;
    }
    if (req.method === 'DELETE') {
      const removed = removeAccount(name);
      return json(res, 200, { ok: true, removed }), true;
    }
    return false;
  } catch (err) {
    json(res, 400, { ok: false, error: err.message });
    return true;
  }
}

async function handleMcp(req, res, transports) {
  const { StreamableHTTPServerTransport } = await import(
    '@modelcontextprotocol/sdk/server/streamableHttp.js'
  );

  const sid = req.headers['mcp-session-id'];

  if (req.method === 'POST') {
    let transport = sid ? transports.get(sid) : null;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => transports.set(id, transport),
      });
      transport.onclose = () => {
        if (transport.sessionId) transports.delete(transport.sessionId);
      };
      const server = createServer();
      await server.connect(transport);
    }
    await transport.handleRequest(req, res);
    return;
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    const transport = sid ? transports.get(sid) : null;
    if (!transport) {
      res.writeHead(400).end('unknown session');
      return;
    }
    await transport.handleRequest(req, res);
    return;
  }

  res.writeHead(405).end('method not allowed');
}
