/**
 * API 地址与用量摘要渲染：纯函数，不碰 DOM/网络，Node 单测可直接 import。
 */
import { h, int, num } from './format.js';

function usageLine(usage){
  return int(usage&&usage.req)+' 次 · '+num(usage&&usage.tokens)+' tok';
}

function openAiEndpointRows(origin, byApi){
  byApi=byApi||{};
  var rows=[
    {label:'Base URL',path:'/v1',note:'客户端填这里，不要带 /responses 或 /chat/completions'},
    {label:'Chat',path:'/v1/chat/completions',usage:byApi.openai_chat},
    {label:'Responses',path:'/v1/responses',usage:byApi.openai_responses},
    {label:'Models',path:'/v1/models',note:'模型目录；“获取可用模型”使用此地址'}
  ];
  return rows.map(function(row){
    var url=origin+row.path;
    var copyTitle=row.label==='Base URL'?'复制 OpenAI Base URL':'复制 OpenAI '+row.label+' 接口地址';
    var detail=row.note||('当前区间 · '+usageLine(row.usage));
    return '<div class="api-endpoint">'+
      '<span class="api-endpoint-tag">'+row.label+'</span>'+
      '<div class="api-endpoint-copy"><code>'+h(url)+'</code>'+
        '<small>'+h(detail)+'</small></div>'+
      '<button class="mini" data-act="api-copy-endpoint" data-url="'+h(url)+'" title="'+h(copyTitle)+'">复制</button>'+
    '</div>';
  }).join('');
}


function defaultKeyName(keys, base){
  base=String(base||'dashboard').trim().slice(0,40)||'dashboard';
  var used=Object.create(null);
  (keys||[]).forEach(function(k){ used[String(k&&k.name||'')]=true });
  if(!used[base]) return base;
  var n=2;
  while(used[base+'-'+n]) n++;
  return base+'-'+n;
}

function keyUsageHtml(apis){
  apis=apis||{};
  var rows=[
    {label:'Anthropic',usage:apis.anthropic},
    {label:'Chat',usage:apis.openai_chat},
    {label:'Responses',usage:apis.openai_responses}
  ];
  return '<div class="key-usage">'+rows.map(function(row){
    return '<div class="key-usage-item"><b>'+row.label+'</b><span>'+usageLine(row.usage)+'</span></div>';
  }).join('')+'</div>';
}

export { usageLine, openAiEndpointRows, defaultKeyName, keyUsageHtml };
