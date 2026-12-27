/**
 * 号池：账号卡片、调度策略入口与账号相关弹窗（新增/登录/预算/并发）。
 */
import { $, state, api, toast, act, num, int } from './core.js';
import { closeModal, openLogin } from './dialogs.js';
import { card } from './accounts-render.js';

function renderPool(){
  var p=state.pool;
  if(!p) return;
  $('strategy').value=p.strategy;
  var s=p.summary;
  $('pool-sub').innerHTML=s.available+'/'+s.total+' 可用 · 今日 '+num(s.todayTokens)+' tokens · '+
    int(s.todayReq)+' 次请求 · '+p.strategyText;

  if(!p.accounts.length){
    $('grid').innerHTML='';
    $('empty').style.display='block';
    $('empty').innerHTML='<div class="empty"><h3>还没有账号</h3>'+
      '<p>扫码添加第一个 WorkBuddy 账号，之后可以继续加号组成号池。</p>'+
      '<button class="primary" data-act="add">+ 添加账号</button></div>';
    return;
  }
  $('empty').style.display='none';
  var credits=state.credits&&Array.isArray(state.credits.accounts)?state.credits.accounts:[];
  var byName={};
  credits.forEach(function(c){ if(c&&c.account) byName[c.account]=c });
  var creditsFailed=!!(state.credits&&state.credits.ok===false);
  $('grid').innerHTML=p.accounts.map(function(a){
    return card(a,byName[a.name]||(creditsFailed?{account:a.name,ok:false,message:state.credits.message}:null),state.credits===null);
  }).join('');
}


function openAdd(){
  $('mask').className='mask on';
  $('modal').innerHTML='<h2>添加账号</h2><p>每个账号有独立的凭证目录，扫码后互不影响。</p>'+
    '<input id="new-name" placeholder="账号名，例如 alice 或 work" autocomplete="off"/>'+
    '<div class="row"><button data-x="close">取消</button><button class="primary" id="do-add">开始扫码</button></div>';
  $('new-name').focus();
  $('new-name').addEventListener('keydown',function(e){ if(e.key==='Enter') $('do-add').click() });
  $('do-add').onclick=function(){
    var name=($('new-name').value||'').trim();
    if(!name) return toast('请输入账号名',true);
    api('/api/pool',{method:'POST',body:JSON.stringify({name:name})})
      .then(function(){ openLogin(name) })
      .catch(function(e){ toast(e.message,true) });
  };
  $('modal').querySelector('[data-x=close]').onclick=closeModal;
}

function openBudget(name){
  var acc=state.pool.accounts.filter(function(x){return x.name===name})[0]||{};
  var cur=acc.budgetTokens||0;
  $('mask').className='mask on';
  $('modal').innerHTML='<h2>每日预算 · '+name+'</h2>'+
    '<p>按 token 计。填 0 表示不限额，此时只显示用量、不做额度拦截。超过预算的账号会自动停派，直到次日重置。</p>'+
    '<input id="budget" type="number" min="0" step="1000" value="'+cur+'" placeholder="例如 120000"/>'+
    '<div class="row"><button data-x="close">取消</button><button class="primary" id="do-budget">保存</button></div>';
  var input=$('budget');
  input.focus(); input.select();
  $('modal').querySelector('[data-x=close]').onclick=closeModal;
  $('do-budget').onclick=function(){
    var v=Math.max(0,Math.round(Number(input.value||0)));
    act(function(){
      return api('/api/pool/'+encodeURIComponent(name),{method:'PATCH',body:JSON.stringify({budgetTokens:v})})
        .then(function(){ closeModal(); toast(v?('预算已设为 '+num(v)+' tokens'):'已取消预算限制') });
    });
  };
}

function openConcurrency(name){
  var acc=state.pool.accounts.filter(function(x){return x.name===name})[0]||{};
  var cur=acc.maxConcurrency||1;
  var cap=state.pool.maxConcurrencyMax||10;
  $('mask').className='mask on';
  $('modal').innerHTML='<h2>单号并发 · '+name+'</h2>'+
    '<p>同一个账号同时在跑的请求上限，'+1+'–'+cap+'。默认 1（串行）；实测安全区是 3，'+
    '再高吞吐不会变多，只会更早撞限流——撞一次可能要等几小时。</p>'+
    '<input id="conc" type="number" min="1" max="'+cap+'" step="1" value="'+cur+'"/>'+
    '<div class="row"><button data-x="close">取消</button><button class="primary" id="do-conc">保存</button></div>';
  var input=$('conc');
  input.focus(); input.select();
  $('modal').querySelector('[data-x=close]').onclick=closeModal;
  $('do-conc').onclick=function(){
    var v=Math.max(1,Math.min(cap,Math.round(Number(input.value||1))));
    act(function(){
      return api('/api/pool/'+encodeURIComponent(name),{method:'PATCH',body:JSON.stringify({maxConcurrency:v})})
        .then(function(){ closeModal(); toast('并发槽位已设为 '+v+(v>3?'（高于推荐值 3）':'')) });
    });
  };
}

/**
 * 签到：把 REST 结果折成一句 toast。
 *
 * 后端已经把「已领 / 未领 / 失败」分开了，这里只做汇总，不要在前端重算
 * 业务码——那会变成第三份「业务码→状态」映射，前两份已经漂移过一次。
 */
function doCheckin(names){
  var scope = names && names.length ? names[0] : '全部账号';
  return api('/api/checkin',{method:'POST',body:JSON.stringify(names&&names.length?{accounts:names}:{})})
    .then(function(r){
      var s=r.summary||{};
      var failed=(r.accounts||[]).filter(function(a){return !a.ok});
      var msg=scope+' · 领取 '+s.claimed+' · 今日已领 '+s.already+' · 共 +'+(s.credit||0)+' 积分';
      if(failed.length) msg+=' · 失败 '+failed.length+'（'+failed.map(function(a){return a.account}).join('、')+'）';
      toast(msg, failed.length>0);
      return r;
    });
}

export { renderPool, openAdd, openBudget, openConcurrency, doCheckin };
