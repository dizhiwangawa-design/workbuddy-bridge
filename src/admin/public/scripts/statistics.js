/**
 * KPI 概览、环形卡与最近请求流。
 */
import { $, state, num, int, pct, dur, clock, h, deltaHtml } from './core.js';
import { sparkline } from './charts.js';
import { summaryView } from './credits-render.js';

let firstPaint = true;
let lastEventSeq = 0;

/* ------------------------------------------------------------ KPI */
function kpiCard(o){
  return '<div class="kpi">'+
    '<div class="kpi-top"><span class="ico">'+o.icon+'</span><span class="k">'+o.label+'</span>'+
      (o.badge?'<span class="kpi-state '+o.status+'">'+o.badge+'</span>':'')+'</div>'+
    '<div class="kpi-v">'+o.value+(o.unit?'<small>'+o.unit+'</small>':'')+'</div>'+
    (o.delta!==undefined?deltaHtml(o.delta):'')+
    '<div class="kpi-lines">'+
      o.lines.map(function(x,i){return '<div'+(i?' class="dim"':'')+'>'+x+'</div>'}).join('')+
    '</div>'+
    (o.spark?'<div class="spark">'+o.spark+'</div>':'')+
  '</div>';
}
function ringCard(o){
  return '<div class="kpi ring-card">'+
    '<div class="kpi-top"><span class="ico">'+o.icon+'</span><span class="k">'+o.label+'</span></div>'+
    '<div class="ring-line">'+
      '<div class="ring" style="--p:'+o.percent+';--c:'+o.color+'"><div class="in"><b>'+o.value+'</b><span>'+o.caption+'</span></div></div>'+
      '<div class="ring-meta">'+o.meta+'</div>'+
    '</div>'+
  '</div>';
}

function renderHead(){
  var s=state.stats, t=s.totals;
  $('head-sub').innerHTML='区间 <b>'+num(t.tokens)+'</b> tokens · <b>'+int(t.req)+'</b> 次请求 · 更新于 '+clock(s.generatedAt);
}

function renderKpis(){
  var s=state.stats, t=s.totals, d=s.deltas||{};
  var pts=s.series;
  var rate=t.successRate;
  var succColor=rate===null?'var(--idle)':rate>=0.98?'var(--ok)':rate>=0.9?'var(--warn)':'var(--bad)';

  var credit=summaryView(state.credits);

  $('kpis').innerHTML=
    kpiCard({
      icon:'◈', label:'TOKEN 消耗', value:num(t.tokens),
      delta:d.tokens,
      lines:['输入 '+num(t.tin)+' · 输出 '+num(t.tout),'缓存读 '+num(t.cacheRead)+' · 新输入 '+num(t.freshIn)],
      spark:sparkline(pts,'tokens','var(--brand)')
    })+
    kpiCard({
      icon:'≋', label:'请求数', value:int(t.req), unit:'次',
      delta:d.req,
      lines:['失败 '+int(t.fail)+' · 成功率 '+pct(t.successRate),'活跃账号 '+int(t.activeAccounts)+' 个'],
      spark:sparkline(pts,'req','var(--brand)')
    })+
    kpiCard({
      icon:'⚡', label:'解码速度', value:(t.decodeThroughput||0).toFixed(1), unit:'tok/s',
      delta:undefined,
      lines:[
        '首字 '+(t.ttftMs===null?'—':dur(t.ttftMs))+' · 端到端 '+(t.throughput||0).toFixed(1)+' tok/s',
        '按首增量→结束计算 · 样本 '+int(t.ttftReq||0)+' 次',
      ],
      spark:sparkline(pts,'decodeThroughput','var(--brand)')
    })+
    kpiCard({
      icon:'❄', label:'缓存命中率', value:pct(t.cacheHitRate,1),
      delta:d.cacheHitRate,
      lines:['缓存复用 '+num(t.cacheRead)+' tokens','缓存写入 '+num(t.cacheWrite)+' tokens'],
      spark:sparkline(pts,'cacheRead','var(--brand)')
    })+
    kpiCard({
      icon:'✦', label:'总积分', value:credit.value,
      badge:credit.label, status:credit.state,
      lines:credit.lines
    })+
    ringCard({
      icon:'◔', label:'请求成功率',
      percent:rate===null?0:Math.round(rate*100),
      value:rate===null?'—':(rate>=1?'100%':rate>=0.999?(rate*100).toFixed(2)+'%':(rate*100).toFixed(1)+'%'),
      caption:'成功', color:succColor,
      meta:int(t.ok)+' 次成功<br/>'+int(t.fail)+' 次失败'
    });
}

/* ------------------------------------------------------------ 请求流 */
function renderFeed(){
  var s=state.stats, ev=s.events||[];
  $('feed-sub').textContent=ev.length?('共 '+ev.length+' 条记录'):'';
  if(!ev.length){
    $('feed').innerHTML='<div class="feed-empty">这个区间还没有调用记录<br/>把任务交给 WorkBuddy 后会实时出现在这里</div>';
    return;
  }
  var newest=ev[0].seq;
  var animate=!firstPaint&&newest>lastEventSeq;
  lastEventSeq=Math.max(lastEventSeq,newest);

  $('feed').innerHTML=ev.map(function(e){
    var tokens=(e.tin||0)+(e.tout||0);
    var isNew=animate&&e.seq===newest;
    return '<div class="feed-row'+(e.ok?'':' bad')+(isNew?' new-row':'')+'">'+
      '<span class="t">'+clock(e.at)+'</span>'+
      '<span class="mdl">'+(e.model||'auto')+'</span>'+
      '<span class="arr">→</span>'+
      '<span class="acc">'+e.account+'</span>'+
      '<span class="rt"><b>'+num(tokens)+'</b> tok · '+dur(e.ms)+'</span>'+
    '</div>';
  }).join('');

  // 内容超过容器时给底部一个渐隐，避免最后一行露半截显得脏
  var f=$('feed');
  requestAnimationFrame(function(){
    f.classList.toggle('more', f.scrollHeight > f.clientHeight + 2);
  });
}


/** 首屏渲染结束后调用：之后的请求流变化才播放入场动画。 */
export function markPainted(){ firstPaint = false; }

export { renderHead, renderKpis, renderFeed };
