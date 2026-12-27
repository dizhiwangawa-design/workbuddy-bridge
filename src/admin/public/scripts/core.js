/**
 * 管理页共享内核：注入的 token、DOM 助手、状态、fetch 封装、格式化函数。
 *
 * 其他模块从这里取 + 展示层状态；不要再各自定义一份格式化或 fetch。
 */
export const TOKEN = (window.__WB_ADMIN__ && window.__WB_ADMIN__.token) || '';

/* 首次引导可以带 ?token=，但它不该留在地址栏（浏览器历史、截图、反代日志都会记下来）。
   读进内存后立刻用 replaceState 抹掉；之后的请求一律走 x-wb-token 请求头。 */
(function(){
  try{
    var u=new URL(location.href);
    if(u.searchParams.has('token')){
      u.searchParams.delete('token');
      history.replaceState(null,'',u.pathname+(u.searchParams.toString()?'?'+u.searchParams:'')+u.hash);
    }
  }catch(e){}
})();

const $=function(id){return document.getElementById(id)};
const state={pool:null,stats:null,api:null,credits:null,range:'today',metric:'tokens',hover:false,chartSel:null,chartPin:false};

export const hooks = { reload: null };

export * from './format.js';


function api(path,opts){
  opts=opts||{};
  opts.headers=Object.assign({'content-type':'application/json'},opts.headers||{});
  if(TOKEN) opts.headers['x-wb-token']=TOKEN;
  return fetch(path,opts).then(function(r){
    return r.json().then(function(j){
      if(!r.ok||j.ok===false) throw new Error(j.error||('HTTP '+r.status));
      return j;
    });
  });
}
function toast(msg,bad){
  var t=$('toast'); t.textContent=msg; t.className='toast on'+(bad?' bad':'');
  clearTimeout(t._t); t._t=setTimeout(function(){t.className='toast'},2600);
}


/** 执行一次动作后统一刷新；reload 由 app.js 在启动时注入，避免模块环。 */
export function act(fn){
  return fn().then(function(){ return hooks.reload && hooks.reload() }).catch(function(e){ toast(e.message,true) });
}

export { $, state, api, toast };
