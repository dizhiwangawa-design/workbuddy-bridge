/**
 * API 兼容设置与客户端 Key 管理。
 */
import { $, state, api, toast, act, num, int, h, hooks } from './core.js';
import { closeModal, copyText } from './dialogs.js';
import { defaultKeyName, keyUsageHtml, openAiEndpointRows, usageLine } from './endpoints.js';

/* ------------------------------------------------------------ API 兼容 */


function renderApi(){
  var s=state.api;
  if(!s) return;
  var byApi=state.stats&&state.stats.byApi||{};
  var enabled=!!(s.enabled&&s.anthropicEnabled);
  $('api-state').textContent=enabled?'已启用':'已关闭';
  $('api-state').className='api-state'+(enabled?'':' off');
  $('api-switch').setAttribute('aria-checked',enabled?'true':'false');
  var anthropicEndpoint=location.origin+'/v1/messages';
  $('api-endpoint').textContent=anthropicEndpoint;
  $('api-copy-endpoint').setAttribute('data-url',anthropicEndpoint);
  $('api-usage').textContent='当前区间 · '+usageLine(byApi.anthropic);
  var openaiEnabled=!!(s.enabled&&s.openai);
  $('api-openai-state').textContent=openaiEnabled?'已启用':'已关闭';
  $('api-openai-state').className='api-state'+(openaiEnabled?'':' off');
  $('api-openai-switch').setAttribute('aria-checked',openaiEnabled?'true':'false');
  $('api-openai-endpoints').innerHTML=openAiEndpointRows(location.origin,byApi);
  $('api-openai-meta').innerHTML=
    '<span>Chat <b>SSE / JSON</b></span>'+
    '<span>Responses <b>HTTP / WS</b></span>'+
    '<span>Base <b>'+h(location.origin+'/v1')+'</b></span>'+
    '<span>模型目录 <b>/v1/models</b></span>'+
    '<span>Tools <b>'+(s.tools?'已开放':'已关闭')+'</b></span>';
  var persistenceEnabled=!!(openaiEnabled&&s.responsesPersistence);
  $('api-responses-persistence-switch').setAttribute('aria-checked',persistenceEnabled?'true':'false');
  $('api-responses-persistence-switch').disabled=!openaiEnabled;
  var nudgeEnabled=!!(persistenceEnabled&&s.responsesNudge);
  $('api-responses-nudge-switch').setAttribute('aria-checked',nudgeEnabled?'true':'false');
  $('api-responses-nudge-switch').disabled=!persistenceEnabled;
  // 回合续跑约束与协议无关（三条协议都会注入），只受总开关约束。
  // 注意不能读下面的 masterEnabled —— var 会提升但此刻还是 undefined。
  var continuationNudgeOn=!!(s.enabled&&s.continuationNudge);
  $('api-continuation-nudge-switch').setAttribute('aria-checked',continuationNudgeOn?'true':'false');
  $('api-continuation-nudge-switch').disabled=!s.enabled;
  // 判定层续跑默认开启：缺字段时按 true 显示，与 paths.js 的 defaultConfig 对齐。
  var continuationRetryOn=!!(s.enabled&&s.continuationRetry!==false);
  $('api-continuation-retry-switch').setAttribute('aria-checked',continuationRetryOn?'true':'false');
  $('api-continuation-retry-switch').disabled=!s.enabled;
  var authMode=s.requireApiKey?'所有连接强制 Key':
    !s.remoteRequireKey?'不强制 Key':
    s.trustProxy?'可信代理强制 Key':'回环免 Key · 远程强制 Key';
  $('api-meta').innerHTML=
    '<span>鉴权 <b>'+authMode+'</b></span>'+
    '<span>流超时 <b>'+Math.round(s.idleTimeoutMs/1000)+'s</b></span>'+
    '<span>DSML 上限 <b>'+num(s.dsmlMaxBufferBytes)+' B</b></span>';
  var masterEnabled=!!s.enabled;
  $('api-master-state').textContent=masterEnabled?'已启用':'已关闭';
  $('api-master-state').className='api-state'+(masterEnabled?'':' off');
  $('api-master-switch').setAttribute('aria-checked',masterEnabled?'true':'false');
  document.querySelectorAll('[data-api-config]').forEach(function(el){
    el.checked=!!s[el.getAttribute('data-api-config')];
  });
  document.querySelectorAll('[data-api-field]').forEach(function(el){
    var field=el.getAttribute('data-api-field');
    if(document.activeElement!==el) el.value=s[field]===undefined?'':s[field];
  });
  var keys=Array.isArray(s.keys)?s.keys:[];
  if(!keys.length){
    $('api-keys').innerHTML='<div class="key-empty">还没有客户端 Key。回环地址可直接调试；远程调用请先生成 Key。</div>';
    return;
  }
  $('api-keys').innerHTML=keys.map(function(k){
    var when=k.createdAt?new Date(k.createdAt).toLocaleString('zh-CN'):'';
    var usage=state.stats&&state.stats.byKey&&state.stats.byKey[k.id]||{};
    return '<div class="key-row"><span class="key-dot"></span><div class="key-main">'+
      '<div class="key-name">'+h(k.name||'default')+'</div>'+
      '<div class="key-time">sk-wb_•••••••• · '+when+'</div>'+
      keyUsageHtml(usage.apis)+
      '</div>'+
      '<button class="mini danger" data-act="api-key-delete" data-id="'+k.id+'">删除</button></div>';
  }).join('');
}


function openCreateApiKey(){
  var name=defaultKeyName(state.api&&state.api.keys||[],'dashboard');
  $('mask').className='mask on';
  $('modal').innerHTML='<h2>命名客户端 Key</h2>'+
    '<p>同一个 Key 同时用于 <code>Anthropic Messages</code>、<code>OpenAI Chat</code> 与 <code>OpenAI Responses</code>。本机回环地址可免 Key；远程访问需携带此 Key。</p>'+
    '<input id="new-key-name" maxlength="40" autocomplete="off" value="'+h(name)+'" placeholder="例如 codex-mac 或 claude-laptop"/>'+
    '<p class="key-generated-name">重名时服务端会自动追加数字后缀。</p>'+
    '<div class="row"><button data-x="close">取消</button><button class="primary" id="do-create-key">生成 Key</button></div>';
  var input=$('new-key-name');
  input.focus(); input.select();
  $('modal').querySelector('[data-x=close]').onclick=closeModal;
  $('do-create-key').onclick=function(){
    var chosen=(input.value||'').trim();
    if(!chosen) return toast('请输入 Key 名称',true);
    this.disabled=true;
    api('/api/api-compat/keys',{method:'POST',body:JSON.stringify({name:chosen})})
      .then(function(j){ return hooks.reload().then(function(){ openApiKey(j.key,j.record&&j.record.name) }) })
      .catch(function(e){ toast(e.message,true); this.disabled=false }.bind(this));
  };
  input.addEventListener('keydown',function(e){ if(e.key==='Enter') $('do-create-key').click() });
}

function openApiKey(key,name){
  $('mask').className='mask on';
  $('modal').innerHTML='<h2>客户端 Key 已生成</h2>'+
    (name?'<div class="key-generated-name">名称 · <b>'+h(name)+'</b> · 适用于 Anthropic 与 OpenAI</div>':'')+
    '<p>同一个 Key 同时用于 Anthropic SDK 的 <code>apiKey</code>，以及 OpenAI Chat / Responses 的 <code>Authorization: Bearer</code>。关闭后将无法再次查看明文。</p>'+
    '<div class="key-secret"><input id="new-api-key" type="password" readonly value="'+String(key).replace(/"/g,'&quot;')+'"/>'+
    '<button id="toggle-api-key">显示</button><button id="copy-api-key">复制</button></div>'+
    '<p class="key-warning">请像密码一样保管。服务端只保留摘要，无法帮你找回这个 Key。</p>'+
    '<div class="row"><button class="primary" data-x="close">我已保存</button></div>';
  var input=$('new-api-key');
  $('toggle-api-key').onclick=function(){
    input.type=input.type==='password'?'text':'password';
    this.textContent=input.type==='password'?'显示':'隐藏';
  };
  $('copy-api-key').onclick=function(){ copyText(input.value,'客户端 Key 已复制') };
  $('modal').querySelector('[data-x=close]').onclick=closeModal;
  input.focus(); input.select();
}

export { renderApi, openCreateApiKey, openApiKey };
