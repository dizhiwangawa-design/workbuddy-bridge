/**
 * 通用弹窗：关闭、复制，以及扫码登录流程（含轮询）。
 */
import { $, api, toast, hooks } from './core.js';

let loginPoll = null;

/* ------------------------------------------------------------ 弹窗 */
function closeModal(){
  $('mask').className='mask';
  $('modal').innerHTML='';
  clearInterval(loginPoll);
}

function copyText(text,okMessage){
  var done=function(){toast(okMessage||'已复制')};
  if(navigator.clipboard&&navigator.clipboard.writeText){
    return navigator.clipboard.writeText(text).then(done).catch(function(){toast('复制失败，请手动选择',true)});
  }
  var input=document.createElement('textarea');
  input.value=text; input.style.position='fixed'; input.style.opacity='0';
  document.body.appendChild(input); input.select();
  var ok=document.execCommand('copy');
  input.remove();
  ok?done():toast('复制失败，请手动选择',true);
}

$('mask').addEventListener('click',function(e){ if(e.target===$('mask')) closeModal() });

function openLogin(name){
  $('mask').className='mask on';
  $('modal').innerHTML='<h2>扫码登录 · '+name+'</h2><p>用 WorkBuddy / 微信扫码，授权后会自动关闭。</p>'+
    '<div class="qrbox"><div style="padding:40px;text-align:center;color:#6b7280;font-size:13px">正在启动登录流程…</div></div>'+
    '<div class="row"><button data-x="close">关闭</button></div>';
  $('modal').querySelector('[data-x=close]').onclick=closeModal;

  api('/api/pool/'+encodeURIComponent(name)+'/action',{method:'POST',body:JSON.stringify({action:'login'})})
    .then(function(j){
      var sid=j.sessionId;
      $('modal').querySelector('.qrbox').innerHTML='<iframe src="/login/'+sid+'?embed=1"></iframe>';
      clearInterval(loginPoll);
      loginPoll=setInterval(function(){
        api('/api/status/'+sid).then(function(r){
          var st=r.session&&r.session.status;
          if(st==='authorized'||st==='already_logged_in'){
            clearInterval(loginPoll); toast('✓ '+name+' 已登录'); closeModal(); hooks.reload();
          }else if(st==='failed'||st==='timeout'||st==='cancelled'){
            clearInterval(loginPoll); toast('登录未完成：'+st,true);
          }
        }).catch(function(){});
      },1500);
    })
    .catch(function(e){ toast('启动登录失败：'+e.message,true) });
}

export { closeModal, copyText, openLogin };
