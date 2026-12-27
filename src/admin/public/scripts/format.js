/**
 * 纯格式化函数：数字、时长、时间、HTML 转义与环比徽标。
 *
 * 不依赖 DOM、状态或网络，供浏览器模块与 Node 单测共用。
 */
/* ------------------------------------------------------------ 格式化 */
function num(n){
  if(n===null||n===undefined) return '—';
  n=Number(n);
  if(!isFinite(n)) return '—';
  var a=Math.abs(n);
  if(a>=1e9) return (n/1e9).toFixed(2)+'B';
  if(a>=1e6) return (n/1e6).toFixed(1)+'M';
  if(a>=1e4) return (n/1e3).toFixed(1)+'K';
  if(a>=1e3) return (n/1e3).toFixed(2)+'K';
  if(a>0&&a<10&&a%1!==0) return n.toFixed(1);
  return String(Math.round(n));
}
function int(n){ return (Math.round(Number(n)||0)).toLocaleString('zh-CN') }
function pct(v,d){ return v===null||v===undefined?'—':(v*100).toFixed(d===undefined?1:d)+'%' }
function dur(ms){
  if(!ms) return '0s';
  if(ms<1000) return Math.round(ms)+'ms';
  if(ms<60000) return (ms/1000).toFixed(1)+'s';
  return Math.round(ms/60000)+'m';
}
function clock(ts){
  var d=new Date(ts), p=function(n){return String(n).padStart(2,'0')};
  return p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}
function hhmm(ts){
  var d=new Date(ts), p=function(n){return String(n).padStart(2,'0')};
  return p(d.getHours())+':'+p(d.getMinutes());
}
function mmdd(ts){
  var d=new Date(ts), p=function(n){return String(n).padStart(2,'0')};
  return p(d.getMonth()+1)+'-'+p(d.getDate());
}
function fullDate(ts){
  var d=new Date(ts), p=function(n){return String(n).padStart(2,'0')};
  return (d.getMonth()+1)+' 月 '+d.getDate()+' 日';
}
function ago(ts){
  if(!ts) return '';
  var d=Date.now()-ts;
  if(d<60000) return '刚刚用过';
  if(d<3600000) return Math.floor(d/60000)+' 分钟前用过';
  if(d<86400000) return Math.floor(d/3600000)+' 小时前用过';
  return Math.floor(d/86400000)+' 天前用过';
}
function initials(name){
  var s=String(name||'?').trim();
  return (s[0]||'?').toUpperCase();
}
function h(s){
  return String(s==null?'':s).replace(/[&<>"']/g,function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
  });
}
function deltaHtml(v){
  if(v===null||v===undefined||!isFinite(v)) return '<span class="kpi-d flat">环比 —</span>';
  if(Math.abs(v)<0.0005) return '<span class="kpi-d flat">— 持平</span>';
  var up=v>=0;
  return '<span class="kpi-d '+(up?'up':'down')+'">'+(up?'▲':'▼')+' '+Math.abs(v*100).toFixed(1)+'%</span>';
}

export { num, int, pct, dur, clock, hhmm, mmdd, fullDate, ago, initials, h, deltaHtml };
