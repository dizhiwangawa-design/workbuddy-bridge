/**
 * 账号卡片渲染：纯函数，不碰 DOM/网络，Node 单测可直接 import。
 *
 * 第二参数 credit 可选；旧调用 card(a) 仍渲染「未查询」，不伪造 0。
 */
import { pct, num, dur, ago, initials, h } from './format.js';
import { accountCreditText, creditTimes } from './credits-render.js';

/* ------------------------------------------------------------ 号池 */
function ringColor(a){
  if(a.status==='cooling') return 'var(--warn)';
  if(a.status!=='ready') return 'var(--idle)';
  var p=a.quota&&a.quota.percent;
  if(p===null||p===undefined) return 'var(--brand)';
  if(p>=90) return 'var(--bad)';
  if(p>=70) return 'var(--warn)';
  return 'var(--ok)';
}
function pill(a){
  return '<span class="pill '+a.status+'"><i></i>'+a.statusText+'</span>';
}
function creditPanel(credit, loading){
  var view=accountCreditText(credit, loading);
  var times=creditTimes(credit||{});
  var detail='';
  if(view.state==='error'||view.state==='unknown') detail='<span class="credit-note">'+h(view.detail)+'</span>';
  else detail='<span class="credit-note">'+h(view.detail)+'</span>';
  return '<div class="credit-card '+view.state+'">'+
    '<div class="credit-main"><span class="credit-label">'+h(view.label)+'</span>'+
      '<b class="credit-value">'+h(view.value)+'</b></div>'+
    '<div class="credit-meta">'+detail+
      '<span>过期 '+h(times.expire)+'</span><span>刷新 '+h(times.refresh)+'</span>'+
    '</div>'+
  '</div>';
}
function card(a, credit, loading){
  var q=a.quota||{}, limit=q.limit||0, used=q.used||0, rem=q.remaining;
  var budget=a.budgetTokens||0;
  var tokenBudget=budget>0?num(a.today.tokens)+' / '+num(budget):num(a.today.tokens)+' / —';
  var fill,centerBig,centerSmall,qline;
  if(limit>0){
    fill=rem===null?100:Math.max(0,Math.round((rem/limit)*100));
    centerBig=pct(rem===null?null:rem/limit);
    centerSmall='剩余';
    qline='<div class="qline"><span class="muted">剩余额度</span><b style="color:'+ringColor(a)+'">'+h(num(rem))+
          ' <span class="muted">/ '+h(num(limit))+'</span></b></div>'+
          '<div class="qline sub2"><span>今日已用 '+h(num(used))+' tok</span><span>'+h(a.today.req)+' 次</span></div>';
  }else{
    fill=100;
    centerBig=used?num(used):'—';
    centerSmall='今日 tokens';
    qline='<div class="qline"><span class="muted">今日已用</span><b>'+h(num(used))+
          ' <span class="muted">tok</span></b></div>'+
          '<div class="qline sub2"><span>未设每日预算</span><span>'+h(a.today.req)+' 次</span></div>';
  }
  var cdModels=(a.cooldownModels||[]).filter(Boolean).map(function(m){return m==='*'?'全部模型':m;}).join(', ');
  var cd=a.cooldownLeftMs>0?'<div class="cd" data-until="'+(Date.now()+a.cooldownLeftMs)+'">冷却剩余 '+Math.ceil(a.cooldownLeftMs/1000)+'s'+(cdModels?' · '+h(cdModels):'')+'</div>':'';
  var err=a.lastError?'<div class="err">'+h(String(a.lastError))+'</div>':'';
  var sub=a.lastUsedAt?ago(a.lastUsedAt):a.auth;
  var cacheRate=a.today.cacheHitRate;
  var peak=a.today.peakInflight;
  var rateLimited=a.today.rateLimited;

  return '<div class="card'+(a.enabled?'':' off')+'" style="--st:'+ringColor(a)+'">'+
    '<div class="head">'+
      '<div class="avatar">'+initials(a.name)+'</div>'+
      '<div class="who"><div class="name">'+h(a.name)+
        (a.isDefault?' <span class="tag">默认</span>':'')+
        (a.model?' <span class="tag">'+h(a.model)+'</span>':'')+
      '</div><div class="meta">'+h(sub)+'</div></div>'+
      pill(a)+
      '<button class="switch" role="switch" aria-checked="'+(a.enabled?'true':'false')+'" data-act="toggle" data-name="'+h(a.name)+'" title="启用/停用"></button>'+
    '</div>'+
    creditPanel(credit, loading)+
    '<div class="quota">'+
      '<div class="ring sm'+(limit?'':' none')+'" style="--p:'+fill+';--c:'+ringColor(a)+'"><div class="in">'+
        '<b>'+centerBig+'</b><span>'+centerSmall+'</span></div></div>'+
      '<div class="qinfo">'+qline+
        '<div class="bar"><span style="width:'+(limit?Math.max(2,Math.min(100,100-fill)):0)+'%;background:'+ringColor(a)+'"></span></div>'+
        '<div class="qline sub2"><span>缓存 '+(cacheRate===null?'—':h(pct(cacheRate,0)))+'</span><span>'+(a.today.avgMs===null?'—':h(dur(a.today.avgMs)))+' 均耗时</span></div>'+
      '</div>'+
    '</div>'+
    '<div class="stats-label">今日统计</div>'+
    '<div class="kpis2">'+
      '<div class="kpi2"><b>'+h(a.today.req)+'</b><span>今日请求</span></div>'+
      '<div class="kpi2"><b>'+h(pct(a.today.successRate))+'</b><span>成功率</span></div>'+
      '<div class="kpi2"><b>'+h(tokenBudget)+'</b><span>今日 token / 预算</span></div>'+
      '<div class="kpi2"><b>'+(a.inflight===null||a.inflight===undefined?'—':h(a.inflight))+'/'+(a.maxConcurrency===null||a.maxConcurrency===undefined?'—':h(a.maxConcurrency))+'</b><span>并发</span></div>'+
      '<div class="kpi2"><b>'+(peak===null||peak===undefined?'—':h(String(peak))+'/'+h(a.maxConcurrency))+'</b><span>峰值并发</span></div>'+
      '<div class="kpi2"><b>'+(rateLimited===null||rateLimited===undefined?'—':h(String(rateLimited))+' 次')+'</b><span>今日 429</span></div>'+
      '<div class="kpi2"><b>'+(cacheRate===null||cacheRate===undefined?'—':h(pct(cacheRate,0)))+'</b><span>缓存命中率</span></div>'+
      '<div class="kpi2"><b>'+(a.today.avgMs===null||a.today.avgMs===undefined?'—':h(dur(a.today.avgMs)))+'</b><span>均耗时</span></div>'+
    '</div>'+
    '<div class="foot">'+
      '<button class="mini" data-act="login" data-name="'+h(a.name)+'">扫码登录</button>'+
      '<button class="mini" data-act="test" data-name="'+h(a.name)+'">测试</button>'+
      '<button class="mini" data-act="checkin" data-name="'+h(a.name)+'" title="先查状态，未领取则领取今日积分">签到</button>'+
      '<button class="mini" data-act="budget" data-name="'+h(a.name)+'">预算</button>'+
      '<button class="mini" data-act="concurrency" data-name="'+h(a.name)+'" title="单号并发槽位：默认 1，建议不超过 3">并发 '+h(a.maxConcurrency)+'</button>'+
      (a.cooldownLeftMs>0?'<button class="mini" data-act="reset" data-name="'+h(a.name)+'">重置冷却</button>':'')+
      '<span class="grow"></span>'+
      '<span class="stepper" title="权重：越高分到的任务越多">'+
        '<button data-act="w-" data-name="'+h(a.name)+'">−</button>'+
        '<span class="val">×'+h(a.weight)+'</span>'+
        '<button data-act="w+" data-name="'+h(a.name)+'">+</button>'+
      '</span>'+
      '<button class="mini danger" data-act="remove" data-name="'+h(a.name)+'">删除</button>'+
    '</div>'+
    cd+err+
  '</div>';
}

export { ringColor, pill, card };
