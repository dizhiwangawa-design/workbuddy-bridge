/**
 * 弹窗、登录（官方 handoff 扫码/链接 + 手机号验证码）、Key 生成与命令面板。
 *
 * 登录不再调用任何本地 CLI：官方 handoff 会话由后端 POST action=login 创建，
 * 状态轮询走 /api/status/:sessionId；手机号验证码登录走 /api/login/sms/* 三个接口。
 * 登录失败的具体原因常驻展示在弹窗错误区，不只靠一闪而过的 toast。
 */
import { $, state, api, toast, act, hooks, closeOverlays, switchView, toggleTheme, copyText, num, h } from './core.ts';
import type { Dict } from './core.ts';
import { defaultKeyName } from './settings.ts';
import { doCheckin } from './accounts.ts';

let qrTimer: any = null;
let smsSessionState = '';
let smsCooldownUntil = 0;

function openModal(html: string): any {
  const modal = $('modal'), backdrop = $('backdrop');
  if (!modal) return null;
  stopQrPoll();
  modal.innerHTML = html;
  if (backdrop) backdrop.classList.add('open');
  modal.classList.add('open');
  return modal;
}

function closeModal(): void {
  stopQrPoll();
  closeOverlays();
}

function stopQrPoll(): void {
  if (qrTimer !== null) { clearInterval(qrTimer); qrTimer = null; }
}
// core.closeOverlays 统一调用该钩子，确保 Escape / 点遮罩也停止登录轮询。
if (typeof window !== 'undefined') window.__wbStopLoginPoll = stopQrPoll;

const LOGIN_STATUS_TEXT: Record<string, string> = {
  starting: '正在向官方申请登录链接…',
  waiting_scan: '等待扫码或在官方页面完成授权…',
  authorized: '授权完成，凭证已写入',
  failed: '登录失败',
  timeout: '登录链接已过期',
  cancelled: '登录已取消',
};

function openAdd(): void {
  const modal = openModal(
    '<h3>添加新账号</h3>' +
    '<p>凭证写入账号隔离目录（profiles/&lt;account&gt;），支持官方扫码/浏览器授权或手机号验证码登录，不依赖本机 codebuddy。</p>' +
    '<div class="field"><label>账号标识（英文/数字/连字符）</label><input id="m-acc-name" placeholder="例如 work-03" autocomplete="off"/></div>' +
    '<div class="field" style="margin-top:10px"><label>登录方式</label>' +
      '<div class="seg" id="m-login-methods" style="display:flex;gap:8px">' +
        '<button type="button" class="btn btn-sm on" data-method="handoff" style="flex:1">扫码 / 官方页</button>' +
        '<button type="button" class="btn btn-sm" data-method="sms" style="flex:1">手机号验证码</button>' +
      '</div>' +
    '</div>' +
    '<div class="modal-actions">' +
      '<button class="btn btn-ghost" data-x="close">取消</button>' +
      '<button class="btn btn-primary" id="m-next">下一步</button>' +
    '</div>',
  );
  if (!modal) return;
  modal.querySelector('[data-x=close]').onclick = closeModal;
  const input = modal.querySelector('#m-acc-name');
  let method = 'handoff';
  const nextBtn = modal.querySelector('#m-next');
  modal.querySelectorAll('[data-method]').forEach(function(btn: any) {
    btn.onclick = function() {
      method = btn.getAttribute('data-method');
      modal.querySelectorAll('[data-method]').forEach(function(b: any) { b.classList.toggle('on', b === btn); });
    };
  });
  input.focus();
  input.addEventListener('keydown', function(e: any) { if (e.key === 'Enter') nextBtn.click(); });
  nextBtn.onclick = function() {
    const name = String(input.value || '').trim();
    if (!name) { toast('请输入账号名', true); return; }
    nextBtn.disabled = true;
    api('/api/pool', { method: 'POST', body: JSON.stringify({ name: name }) })
      .then(function() {
        closeModal();
        if (method === 'sms') openSmsLogin(name); else openLogin(name);
      })
      .catch(function(e: Error) { toast(e.message, true); nextBtn.disabled = false; });
  };
}

function paintLoginState(modal: any, snap: Dict, target: string): boolean {
  const statusEl = modal.querySelector('#qr-status');
  const errEl = modal.querySelector('#m-login-err');
  const hintEl = modal.querySelector('#m-login-hint');
  if (!statusEl) return false;
  const st = String(snap.status || 'starting');
  statusEl.textContent = LOGIN_STATUS_TEXT[st] || snap.nextStep || ('状态：' + st);
  if (hintEl) {
    if (snap.nextStep && st !== 'failed' && st !== 'timeout') {
      hintEl.textContent = snap.nextStep;
      hintEl.style.display = '';
    } else {
      hintEl.style.display = 'none';
    }
  }
  if (errEl) {
    if ((st === 'failed' || st === 'timeout') && (snap.error || st === 'timeout')) {
      errEl.textContent = String(snap.error || '登录链接已过期，请重新发起登录');
      errEl.style.display = 'block';
    } else {
      errEl.textContent = '';
      errEl.style.display = 'none';
    }
  }
  if (st === 'authorized') {
    stopQrPoll();
    toast('账号「' + (snap.account || target) + '」登录成功');
    closeModal();
    if (hooks.reload) hooks.reload();
    return true;
  }
  if (st === 'failed' || st === 'timeout' || st === 'cancelled') {
    // 失败/超时/取消：停止轮询、保留弹窗与具体错误原因，并提供重试按钮。
    stopQrPoll();
    const retry = modal.querySelector('#m-login-retry');
    if (retry) retry.style.display = '';
    if (st === 'failed') toast('登录未完成：' + (snap.error || st), true);
    return true;
  }
  return false;
}

function openLogin(name?: string): void {
  const target = name || '';
  const modal = openModal(
    '<h3>登录账号 · ' + h(target || '默认账号') + '</h3>' +
    '<p>通过 WorkBuddy 官方授权链接登录：用 WorkBuddy / 微信扫码，或打开链接在官方页面输入手机号验证码。不依赖本机 codebuddy。</p>' +
    '<div class="qr-box" id="m-qr-box" style="display:flex;flex-direction:column;align-items:center;gap:10px;padding:12px 0"><div class="feed-empty">正在申请官方登录链接…</div></div>' +
    '<div style="text-align:center;font-size:12.5px;color:var(--ink-2)" id="qr-status">正在连接官方授权服务…</div>' +
    '<div id="m-login-hint" style="font-size:11.5px;color:var(--ink-3);text-align:center;margin-top:6px"></div>' +
    '<div id="m-login-err" role="alert" style="display:none;margin-top:10px;padding:9px 11px;border-radius:8px;background:rgba(239,68,68,.1);color:var(--bad);font-size:12px;line-height:1.5;word-break:break-word"></div>' +
    '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="btn btn-sm" id="m-login-sms-link">改用手机号验证码</button>' +
      '<div style="display:flex;gap:8px">' +
        '<button class="btn btn-sm" id="m-login-retry" style="display:none">重新登录</button>' +
        '<button class="btn btn-ghost" data-x="close">关闭</button>' +
      '</div>' +
    '</div>',
  );
  if (!modal) return;
  modal.querySelector('[data-x=close]').onclick = closeModal;
  modal.querySelector('#m-login-sms-link').onclick = function() { openSmsLogin(target || undefined); };
  modal.querySelector('#m-login-retry').onclick = function() { openLogin(target || undefined); };

  startHandoffInto(modal, target);
}

function startHandoffInto(modal: any, target: string): void {
  const box = modal.querySelector('#m-qr-box'), status = modal.querySelector('#qr-status');
  api('/api/pool/' + encodeURIComponent(target) + '/action', {
    method: 'POST', body: JSON.stringify({ action: 'login' }),
  }).then(function(res: Dict) {
    if (document.getElementById('modal') !== modal || !modal.classList.contains('open')) return;
    const sid = String(res.sessionId || '');
    if (!sid) {
      if (box) box.innerHTML = '<div class="feed-empty">登录会话创建失败</div>';
      if (status) status.textContent = res.url ? String(res.url) : '会话未返回 ID';
      return;
    }
    if (box) {
      box.innerHTML = '<img src="/api/qr/' + encodeURIComponent(sid) + '" alt="登录二维码" width="196" height="196" style="border-radius:12px;background:#fff;padding:6px"/>' +
        '<div style="font-size:12.5px"><a href="/login/' + encodeURIComponent(sid) + '" target="_blank" rel="noopener" style="color:var(--accent)">在浏览器打开官方授权页 →</a></div>';
    }
    const check = function() {
      api('/api/status/' + encodeURIComponent(sid)).then(function(r: Dict) {
        if (document.getElementById('modal') !== modal) return;
        paintLoginState(modal, r.session || {}, target);
      }).catch(function(e: Error) {
        if (status) status.textContent = '状态查询失败：' + e.message;
      });
    };
    check();
    qrTimer = setInterval(check, 1800);
  }).catch(function(e: Error) {
    if (status) status.textContent = '启动登录失败';
    const errEl = modal.querySelector('#m-login-err');
    if (errEl) { errEl.textContent = e.message; errEl.style.display = 'block'; }
  });
}

function openSmsLogin(name?: string): void {
  const initialTarget = name || '';
  smsSessionState = '';
  smsCooldownUntil = 0;
  const modal = openModal(
    '<h3>手机号验证码登录' + (initialTarget ? ' · ' + h(initialTarget) : '') + '</h3>' +
    '<p>通过 WorkBuddy 官方短信接口登录；若返回图形验证码或企业 OneID 校验，可改用扫码/官方页登录。</p>' +
    (initialTarget
      ? '<input type="hidden" id="m-sms-acc" value="' + h(initialTarget) + '"/>'
      : '<div class="field" style="margin-bottom:10px"><label>账号标识</label><input id="m-sms-acc" placeholder="默认 default"/></div>') +
    '<div class="field" style="margin-bottom:10px"><label>手机号</label><input id="m-sms-phone" inputmode="tel" placeholder="11 位手机号（或 + 国际区号）" autocomplete="tel"/></div>' +
    '<div class="field" style="margin-bottom:6px"><label>短信验证码</label>' +
      '<div style="display:flex;gap:8px">' +
        '<input id="m-sms-code" inputmode="numeric" placeholder="6 位验证码" style="flex:1"/>' +
        '<button class="btn btn-sm" id="m-sms-send" style="white-space:nowrap">发送验证码</button>' +
      '</div>' +
    '</div>' +
    '<div style="font-size:11.5px;color:var(--ink-3)" id="m-sms-status">先输入手机号并点击「发送验证码」</div>' +
    '<div id="m-sms-err" role="alert" style="display:none;margin-top:8px;padding:8px 10px;border-radius:8px;background:rgba(239,68,68,.1);color:var(--bad);font-size:12px;word-break:break-word"></div>' +
    '<div class="modal-actions" style="justify-content:space-between">' +
      '<button class="btn btn-sm" id="m-sms-back">改用扫码登录</button>' +
      '<div style="display:flex;gap:8px">' +
        '<button class="btn btn-ghost" data-x="close">取消</button>' +
        '<button class="btn btn-primary" id="m-sms-submit">验证并登录</button>' +
      '</div>' +
    '</div>',
  );
  if (!modal) return;
  modal.querySelector('[data-x=close]').onclick = closeModal;
  modal.querySelector('#m-sms-back').onclick = function() { openLogin(initialTarget || undefined); };
  const phoneInput = modal.querySelector('#m-sms-phone');
  const codeInput = modal.querySelector('#m-sms-code');
  const sendBtn = modal.querySelector('#m-sms-send');
  const submitBtn = modal.querySelector('#m-sms-submit');
  const statusEl = modal.querySelector('#m-sms-status');
  const errEl = modal.querySelector('#m-sms-err');
  const showErr = function(msg: string) {
    errEl.textContent = msg;
    errEl.style.display = msg ? 'block' : 'none';
  };
  const ensureSession = function(): Promise<string> {
    if (smsSessionState) return Promise.resolve(smsSessionState);
    return api('/api/login/sms/start', { method: 'POST', body: '{}' }).then(function(r: Dict) {
      smsSessionState = String(r.sessionState || '');
      if (!smsSessionState) throw new Error('未拿到短信登录会话');
      return smsSessionState;
    });
  };

  phoneInput.focus();
  sendBtn.onclick = function() {
    const phone = String(phoneInput.value || '').trim();
    if (!phone) { showErr('请输入手机号'); return; }
    if (Date.now() < smsCooldownUntil) { showErr('发送太频繁，请稍后再试'); return; }
    sendBtn.disabled = true;
    showErr('');
    ensureSession()
      .then(function(sessionState) {
        return api('/api/login/sms/send', { method: 'POST', body: JSON.stringify({ sessionState, phone }) });
      })
      .then(function(r: Dict) {
        if (r.status === 'captcha_required') {
          statusEl.textContent = '该手机号触发图形验证码保护';
          showErr('上游要求完成图形验证码，当前页面无法承载；请点击下方「改用扫码登录」或打开官方授权页完成登录。');
          sendBtn.disabled = false;
          return;
        }
        if (r.status === 'cooldown') {
          smsCooldownUntil = Date.now() + Math.max(5, Number(r.retryAfter) || 30) * 1000;
          statusEl.textContent = '发送冷却中，' + Math.ceil((smsCooldownUntil - Date.now()) / 1000) + ' 秒后可重发';
        } else {
          statusEl.textContent = '验证码已发送，请查收短信';
        }
        sendBtn.disabled = false;
        codeInput.focus();
      })
      .catch(function(e: Error) { showErr(e.message); sendBtn.disabled = false; });
  };

  submitBtn.onclick = function() {
    const acc = String(modal.querySelector('#m-sms-acc').value || '').trim() || 'default';
    const phone = String(phoneInput.value || '').trim();
    const code = String(codeInput.value || '').trim();
    if (!phone || !code) { showErr('请填写手机号与短信验证码'); return; }
    if (!smsSessionState) { showErr('请先点击「发送验证码」获取登录会话'); return; }
    submitBtn.disabled = true;
    showErr('');
    statusEl.textContent = '正在校验验证码并写入凭证…';
    api('/api/login/sms/verify', {
      method: 'POST',
      body: JSON.stringify({ account: acc, sessionState: smsSessionState, phone, code }),
    }).then(function(r: Dict) {
      if (!r.ok) {
        statusEl.textContent = '登录未完成';
        showErr(String(r.error || '验证失败'));
        submitBtn.disabled = false;
        return;
      }
      toast('账号「' + (r.account || acc) + '」手机号登录成功');
      closeModal();
      if (hooks.reload) hooks.reload();
    }).catch(function(e: Error) {
      showErr(e.message);
      submitBtn.disabled = false;
    });
  };
}

function openBudget(name: string): void {
  const acc: Dict = (state.pool && state.pool.accounts || []).filter(function(x: Dict) { return x.name === name; })[0] || {};
  const cur = acc.budgetTokens || 0;
  const modal = openModal(
    '<h3>调整每日预算 · ' + h(name) + '</h3>' +
    '<p>本地 Token 预算仅作桥接侧流量拦截口径，不代表官方积分换算；0 = 不限。</p>' +
    '<div class="field" style="margin-bottom:10px"><label>每日 Token 预算</label><input id="m-budget" inputmode="numeric" value="' + cur + '"/></div>' +
    '<div class="modal-actions"><button class="btn btn-ghost" data-x="close">取消</button><button class="btn btn-primary" id="m-save">保存</button></div>',
  );
  if (!modal) return;
  modal.querySelector('[data-x=close]').onclick = closeModal;
  const input = modal.querySelector('#m-budget');
  input.focus(); input.select();
  const save = function() {
    const v = Math.max(0, Math.round(Number(input.value || 0)));
    act(function() {
      return api('/api/pool/' + encodeURIComponent(name), { method: 'PATCH', body: JSON.stringify({ budgetTokens: v }) })
        .then(function() { closeModal(); toast(v ? '预算已设为 ' + num(v) + ' tokens' : '已取消预算限制'); });
    });
  };
  modal.querySelector('#m-save').onclick = save;
  input.onkeydown = function(e: any) { if (e.key === 'Enter') save(); };
}

function openConcurrency(name: string): void {
  const acc: Dict = (state.pool && state.pool.accounts || []).filter(function(x: Dict) { return x.name === name; })[0] || {};
  const cur = acc.maxConcurrency || 1;
  const cap = (state.pool && state.pool.maxConcurrencyMax) || 10;
  const modal = openModal(
    '<h3>单号并发槽位 · ' + h(name) + '</h3>' +
    '<p>同账号同时运行的请求上限，1–' + cap + '；默认 1，实测安全区不超过 3。</p>' +
    '<div class="field" style="margin-bottom:10px"><label>最大并发</label><input id="m-conc" inputmode="numeric" value="' + cur + '"/></div>' +
    '<div class="modal-actions"><button class="btn btn-ghost" data-x="close">取消</button><button class="btn btn-primary" id="m-save">保存</button></div>',
  );
  if (!modal) return;
  modal.querySelector('[data-x=close]').onclick = closeModal;
  const input = modal.querySelector('#m-conc');
  input.focus(); input.select();
  const save = function() {
    const v = Math.max(1, Math.min(cap, Math.round(Number(input.value || 1))));
    act(function() {
      return api('/api/pool/' + encodeURIComponent(name), { method: 'PATCH', body: JSON.stringify({ maxConcurrency: v }) })
        .then(function() { closeModal(); toast('并发槽位已设为 ' + v + (v > 3 ? '（高于推荐值 3）' : '')); });
    });
  };
  modal.querySelector('#m-save').onclick = save;
  input.onkeydown = function(e: any) { if (e.key === 'Enter') save(); };
}

function openApiKey(key: string, name?: string): void {
  const modal = openModal(
    '<h3>客户端 Key 已生成' + (name ? ' · ' + h(name) : '') + '</h3>' +
    '<p>明文只展示这一次，服务端仅保存摘要；关闭后无法再次查看。</p>' +
    '<div style="display:flex;gap:8px;align-items:center">' +
      '<input class="input" id="m-key-val" type="password" readonly value="' + String(key).replace(/"/g, '&quot;') + '" style="flex:1"/>' +
      '<button class="btn btn-sm" id="m-toggle-pw">显示</button>' +
      '<button class="btn btn-primary btn-sm" id="m-copy-pw">复制</button>' +
    '</div>' +
    '<div class="modal-actions"><button class="btn" data-x="close">我已保存</button></div>',
  );
  if (!modal) return;
  const input = modal.querySelector('#m-key-val');
  modal.querySelector('[data-x=close]').onclick = closeModal;
  modal.querySelector('#m-toggle-pw').onclick = function(e: any) {
    input.type = input.type === 'password' ? 'text' : 'password';
    e.target.textContent = input.type === 'password' ? '显示' : '隐藏';
  };
  modal.querySelector('#m-copy-pw').onclick = function() { copyText(input.value, '客户端 Key 已复制'); };
  input.focus(); input.select();
}

function openCreateApiKey(): void {
  const name = defaultKeyName((state.api && state.api.keys) || [], 'dashboard');
  const modal = openModal(
    '<h3>生成客户端密钥</h3>' +
    '<p>同一个 Key 同时兼容 Anthropic Messages 与 OpenAI Chat / Responses。明文仅展示一次。</p>' +
    '<div class="field"><label>密钥名称</label><input id="m-key-name" value="' + h(name) + '"/></div>' +
    '<div class="modal-actions"><button class="btn btn-ghost" data-x="close">取消</button><button class="btn btn-primary" id="m-gen">生成 Key</button></div>',
  );
  if (!modal) return;
  modal.querySelector('[data-x=close]').onclick = closeModal;
  const input = modal.querySelector('#m-key-name');
  input.focus(); input.select();
  input.addEventListener('keydown', function(e: any) { if (e.key === 'Enter') modal.querySelector('#m-gen').click(); });
  modal.querySelector('#m-gen').onclick = function() {
    const chosen = String(input.value || '').trim();
    if (!chosen) { toast('请输入 Key 名称', true); return; }
    this.disabled = true;
    api('/api/api-compat/keys', { method: 'POST', body: JSON.stringify({ name: chosen }) })
      .then(function(j: Dict) {
        if (hooks.reload) return hooks.reload().then(function() { openApiKey(j.key, (j.record && j.record.name) || chosen); });
        openApiKey(j.key, chosen);
      })
      .catch(function(this: any, e: Error) { toast(e.message, true); this.disabled = false; });
  };
}

interface Command { label: string; hint: string; run: () => void }
function commands(): Command[] {
  return [
    { label: '跳转 · 总览仪表盘', hint: 'Overview', run: function() { switchView('overview'); } },
    { label: '跳转 · 账号池管理', hint: 'Pool', run: function() { switchView('pool'); } },
    { label: '跳转 · API 网关与密钥', hint: 'Gateway', run: function() { switchView('gateway'); } },
    { label: '跳转 · 实时请求流', hint: 'Logs', run: function() { switchView('logs'); } },
    { label: '跳转 · 年度热力图', hint: 'Heatmap', run: function() { switchView('heat'); } },
    { label: '操作 · 切换深色 / 浅色主题', hint: 'Theme', run: toggleTheme },
    { label: '操作 · 一键签到所有账号', hint: 'Check-in', run: function() { act(function() { return doCheckin(); }); } },
    { label: '操作 · 添加账号并登录', hint: 'Login', run: openAdd },
    { label: '操作 · 手机号验证码登录', hint: 'SMS Login', run: function() { openSmsLogin(); } },
    { label: '操作 · 生成新客户端 Key', hint: 'API Key', run: function() { switchView('gateway'); openCreateApiKey(); } },
  ];
}

function renderCmdList(q: string): void {
  const low = q.trim().toLowerCase();
  const all = commands();
  const hits = all.filter(function(c: Command) { return !low || (c.label + ' ' + c.hint).toLowerCase().includes(low); });
  const list = $('cmd-list');
  if (!list) return;
  list.innerHTML = hits.map(function(c: Command, i: number) {
    return '<button class="cmd-item' + (i === 0 ? ' sel' : '') + '" data-cmd-idx="' + all.indexOf(c) + '"><span>' + h(c.label) + '</span><small>' + h(c.hint) + '</small></button>';
  }).join('') || '<div style="padding:18px;text-align:center;color:var(--ink-3);font-size:12.5px">无匹配指令</div>';
  list.querySelectorAll('[data-cmd-idx]').forEach(function(b: any) {
    b.onclick = function() { closeOverlays(); all[Number(b.getAttribute('data-cmd-idx'))].run(); };
  });
}

/** 执行命令面板当前首条匹配项（Enter 快捷键）。 */
function runSelectedCommand(): void {
  const first = $('cmd-list') && $('cmd-list').querySelector('[data-cmd-idx]');
  if (first) first.click();
}

function openCmd(): void {
  const backdrop = $('backdrop'), cmdModal = $('cmd-modal'), input = $('cmd-input');
  if (!cmdModal || !input) return;
  stopQrPoll();
  if (backdrop) backdrop.classList.add('open');
  cmdModal.classList.add('open');
  input.value = '';
  renderCmdList('');
  setTimeout(function() { input.focus(); }, 20);
}

export { openModal, closeModal, openAdd, openLogin, openSmsLogin, openBudget, openConcurrency,
  openCreateApiKey, openApiKey, openCmd, renderCmdList, runSelectedCommand };
