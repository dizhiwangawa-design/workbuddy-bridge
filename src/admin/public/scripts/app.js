/**
 * 管理页入口：保留 .js 路径兼容既有契约与构建脚本，
 * 具体状态机、渲染和事件委派全部在 TypeScript 控制器中。
 * 注意 $ 与 state 来自 core.ts，不能从不导出它们的 controller.ts 引入。
 */
import { $, state } from './core.ts';
import { hooks, load, render, renderCredits, registerEvents, startCredits } from './controller.ts';

hooks.reload = load;
hooks.render = render;
hooks.renderCredits = renderCredits;
registerEvents();

$('btn-refresh').addEventListener('click',function(){ load(true); });
  load();
startCredits();
var timer=setInterval(function(){
  if(document.hidden) return;
  var backdrop=$('backdrop');
  if(backdrop&&backdrop.className.indexOf('open')>=0) return;
  if(!state.pollOn) return;
  load();
},5000)
