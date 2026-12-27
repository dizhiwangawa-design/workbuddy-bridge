/**
 * 页面入口：总渲染、数据加载、事件委派、轮询。
 */
import { $, state, api, toast, act, hooks } from './core.js';
import { renderHead, renderKpis, renderFeed, markPainted } from './statistics.js';
import { renderChart, renderHeat } from './charts.js';
import { renderPool, openAdd, openBudget, openConcurrency, doCheckin } from './accounts.js';
import { renderApi, openCreateApiKey, openApiKey } from './settings.js';
import { copyText, openLogin } from './dialogs.js';
import { createCreditsLoader } from './credits-loader.js';

let timer = null;
var creditsLoader;

/* ------------------------------------------------------------ 总渲染 */
function render(){
  if(!state.stats||!state.pool||!state.api) return;
  renderHead();
  renderKpis();
  renderChart();
  renderFeed();
  renderPool();
  renderApi();
  renderHeat();
  markPainted();
}

function renderCredits(){
  if(!state.stats||!state.pool) return;
  renderKpis();
  renderPool();
}

function load(forceCredits){
  var range=state.range;
  var core=Promise.all([
    api('/api/pool'),
    api('/api/stats?range='+encodeURIComponent(range)),
    api('/api/api-compat')
  ]).then(function(res){
    state.pool=res[0];
    state.stats=res[1];
    state.api=res[2];
    render();
  }).catch(function(e){
    toast('加载失败：'+e.message,true);
  });
  // 只有手动刷新按钮显式强制积分刷新；页面 5 秒轮询复用 load()，
  // 若在这里无条件 refresh 会把 30 秒积分周期变成 5 秒。
  // loader 自己吞掉积分失败，不拖垮号池、统计和 API 配置。
  var credits=forceCredits===true&&creditsLoader
    ? creditsLoader.refresh()
    : Promise.resolve();
  return Promise.all([core,credits]);
}

creditsLoader=createCreditsLoader({
  request:function(path){return api(path)},
  isPaused:function(){
    return document.hidden || state.hover || ($('mask').className.indexOf('on')>=0);
  },
  onUpdate:function(credit,meta){
    state.credits=credit;
    state.creditsLoading=!!(meta&&meta.loading);
    renderCredits();
  }
});
/* ------------------------------------------------------------ 交互 */
document.addEventListener('click',function(ev){
  var r=ev.target.closest('[data-range]');
  if(r){
    document.querySelectorAll('#ranges button').forEach(function(b){b.classList.toggle('on',b===r)});
    state.range=r.getAttribute('data-range');
    load();
    return;
  }
  var m=ev.target.closest('[data-metric]');
  if(m){
    document.querySelectorAll('#metrics button').forEach(function(b){b.classList.toggle('on',b===m)});
    state.metric=m.getAttribute('data-metric');
    renderChart();
    return;
  }
  var el=ev.target.closest('[data-act]');
  if(!el) return;
  var a=el.getAttribute('data-act'), name=el.getAttribute('data-name');
  if(a==='add') return openAdd();
  if(a==='checkin-all'||a==='checkin'){
    var targets=a==='checkin'&&name?[name]:null;
    el.disabled=true;
    return act(function(){ return doCheckin(targets) })
      .then(function(){ el.disabled=false },
            function(){ el.disabled=false });
  }
  if(a==='api-master-toggle'){
    var masterOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({enabled:!masterOn})})
        .then(function(){toast(!masterOn?'API 总开关已启用':'API 总开关已关闭')});
    });
  }
  if(a==='api-save-settings'){
    var patch={};
    document.querySelectorAll('[data-api-config]').forEach(function(input){
      patch[input.getAttribute('data-api-config')]=!!input.checked;
    });
    document.querySelectorAll('[data-api-field]').forEach(function(input){
      var field=input.getAttribute('data-api-field');
      var value=input.value.trim();
      if(/Ms$/.test(field)) value=Number(value);
      patch[field]=value;
    });
    el.disabled=true;
    return api('/api/api-compat',{method:'PATCH',body:JSON.stringify(patch)})
      .then(function(){toast('API 配置已保存')})
      .catch(function(e){toast(e.message,true)})
      .then(function(){el.disabled=false;return load()});
  }
  if(a==='api-test-openai'||a==='api-test-anthropic'){
    var protocol=a==='api-test-openai'?'openai':'anthropic';
    el.disabled=true;
    return api('/api/api-compat/test',{method:'POST',body:JSON.stringify({protocol:protocol})})
      .then(function(result){
        var prefix=protocol==='openai'?'OpenAI':'Anthropic';
        $('api-test-result').textContent=prefix+' · '+(result.ok?'ok':'失败')+
          ' · '+(result.account||'unknown')+' · '+Math.round(result.durationMs||0)+'ms'+
          ' · '+(result.code||'UNKNOWN');
        toast(result.ok?prefix+' 连接测试通过':prefix+' 连接测试失败',!result.ok);
      })
      .catch(function(e){toast(e.message,true)})
      .then(function(){el.disabled=false});
  }
  if(a==='api-toggle'){
    var apiOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({anthropic:!apiOn})})
        .then(function(){toast(!apiOn?'Anthropic API 已启用':'Anthropic API 已关闭')});
    });
  }
  if(a==='api-openai-toggle'){
    var openaiOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({openai:!openaiOn})})
        .then(function(){toast(!openaiOn?'OpenAI API 已启用':'OpenAI API 已关闭')});
    });
  }
  if(a==='api-responses-persistence-toggle'){
    var persistenceOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({responsesPersistence:!persistenceOn})})
        .then(function(){toast(!persistenceOn?'Responses 持久化已启用':'Responses 持久化已关闭')});
    });
  }
  if(a==='api-responses-nudge-toggle'){
    var nudgeOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({responsesNudge:!nudgeOn})})
        .then(function(){toast(!nudgeOn?'Responses 续跑提示已启用':'Responses 续跑提示已关闭')});
    });
  }
  if(a==='api-continuation-nudge-toggle'){
    var continuationOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({continuationNudge:!continuationOn})})
        .then(function(){toast(!continuationOn?'回合续跑约束已启用':'回合续跑约束已关闭')});
    });
  }
  if(a==='api-continuation-retry-toggle'){
    var retryOn=el.getAttribute('aria-checked')==='true';
    return act(function(){
      return api('/api/api-compat',{method:'PATCH',body:JSON.stringify({continuationRetry:!retryOn})})
        .then(function(){toast(!retryOn?'截停续跑已启用':'截停续跑已关闭')});
    });
  }
  if(a==='api-key-create'){
    return openCreateApiKey();
  }
  if(a==='api-key-reset'){
    if(!confirm('重置全部客户端 Key？现有客户端会立即无法访问 API。')) return;
    el.disabled=true;
    return api('/api/api-compat/keys/reset',{method:'POST',body:JSON.stringify({name:'dashboard-reset'})})
      .then(function(j){ return load().then(function(){ openApiKey(j.key) }) })
      .catch(function(e){ toast(e.message,true) })
      .then(function(){ el.disabled=false });
  }
  if(a==='api-key-delete'){
    var keyId=el.getAttribute('data-id');
    if(!confirm('删除这个客户端 Key？使用它的客户端会立即无法访问 API。')) return;
    return act(function(){
      return api('/api/api-compat/keys/'+encodeURIComponent(keyId),{method:'DELETE'})
        .then(function(){toast('客户端 Key 已删除')});
    });
  }
  if(a==='api-copy-endpoint'){
    return copyText(el.getAttribute('data-url')||location.origin+'/v1/messages','接口地址已复制');
  }
  if(a==='api-copy-openai-endpoint'){
    return copyText(location.origin+'/v1/chat/completions','OpenAI Chat 接口地址已复制');
  }
  if(a==='toggle'){
    var cur=el.getAttribute('aria-checked')==='true';
    return act(function(){return api('/api/pool/'+encodeURIComponent(name),{method:'PATCH',body:JSON.stringify({enabled:!cur})})});
  }
  if(a==='w+'||a==='w-'){
    var acc=state.pool.accounts.filter(function(x){return x.name===name})[0];
    var w=Math.max(1,Math.min(20,(acc?acc.weight:1)+(a==='w+'?1:-1)));
    return act(function(){return api('/api/pool/'+encodeURIComponent(name),{method:'PATCH',body:JSON.stringify({weight:w})})});
  }
  if(a==='reset'){
    return act(function(){
      return api('/api/pool/'+encodeURIComponent(name)+'/action',{method:'POST',body:JSON.stringify({action:'reset'})})
        .then(function(){toast('已重置 '+name)});
    });
  }
  if(a==='test'){
    el.disabled=true;
    return act(function(){
      return api('/api/pool/'+encodeURIComponent(name)+'/action',{method:'POST',body:JSON.stringify({action:'test'})})
        .then(function(j){ toast(j.message||((j.result&&j.result.ok)?'可用':'失败'), !(j.result&&j.result.ok)); });
    }).then(function(){el.disabled=false});
  }
  if(a==='login') return openLogin(name);
  if(a==='budget') return openBudget(name);
  if(a==='concurrency') return openConcurrency(name);
  if(a==='remove'){
    if(!confirm('删除账号「'+name+'」？其本地凭证目录也会一并删除，需要重新扫码。')) return;
    return act(function(){return api('/api/pool/'+encodeURIComponent(name),{method:'DELETE'}).then(function(){toast('已删除 '+name)})});
  }
});

$('strategy').addEventListener('change',function(ev){
  var v=ev.target.value;
  act(function(){
    return api('/api/pool',{method:'PATCH',body:JSON.stringify({strategy:v})}).then(function(){toast('策略已切换')});
  });
});
$('btn-refresh').addEventListener('click',function(){ load(true); });
$('btn-add').addEventListener('click',openAdd);

/* 冷却倒计时，不触发网络请求 */
setInterval(function(){
  document.querySelectorAll('.cd[data-until]').forEach(function(el){
    var left=Number(el.getAttribute('data-until'))-Date.now();
    if(left<=0){ el.textContent='冷却结束'; return }
    el.textContent='冷却剩余 '+Math.ceil(left/1000)+'s';
  });
},1000);

load();
creditsLoader.start();
timer=setInterval(function(){
  if(document.hidden) return;
  if($('mask').className.indexOf('on')>=0) return;
  if(state.hover) return;
  load();
},5000);

hooks.reload = load;
