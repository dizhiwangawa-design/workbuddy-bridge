/**
 * API 地址与用量摘要渲染：纯函数，不碰 DOM/网络，Node 单测可直接 import。
 */
import { h, int, num } from './format.ts';

interface UsageShape { req?: number; tokens?: number }

function usageLine(usage?: UsageShape | null): string {
  return int(usage && usage.req) + ' 次 · ' + num(usage && usage.tokens) + ' tok';
}

function openAiEndpointRows(origin: string, byApi?: Record<string, UsageShape> | null): string {
  const usageByApi = byApi || {};
  const rows = [
    { label: 'Base URL', path: '/v1', note: '客户端填这里，不要带 /responses 或 /chat/completions' },
    { label: 'Chat', path: '/v1/chat/completions', usage: usageByApi.openai_chat },
    { label: 'Responses', path: '/v1/responses', usage: usageByApi.openai_responses },
    { label: 'Models', path: '/v1/models', note: '模型目录；“获取可用模型”使用此地址' },
  ];
  return rows.map(function(row) {
    const url = origin + row.path;
    const copyTitle = row.label === 'Base URL' ? '复制 OpenAI Base URL' : '复制 OpenAI ' + row.label + ' 接口地址';
    const detail = row.note || ('当前区间 · ' + usageLine(row.usage));
    return '<div class="api-endpoint">' +
      '<span class="api-endpoint-tag">' + row.label + '</span>' +
      '<div class="api-endpoint-copy"><code>' + h(url) + '</code>' +
        '<small>' + h(detail) + '</small></div>' +
      '<button class="mini" data-act="api-copy-endpoint" data-url="' + h(url) + '" title="' + h(copyTitle) + '">复制</button>' +
    '</div>';
  }).join('');
}

function defaultKeyName(keys: Array<{ name?: string }> | null | undefined, base?: string): string {
  const fallback = String(base || 'dashboard').trim().slice(0, 40) || 'dashboard';
  const used: Record<string, boolean> = Object.create(null);
  (keys || []).forEach(function(k) { used[String((k && k.name) || '')] = true; });
  if (!used[fallback]) return fallback;
  let n = 2;
  while (used[fallback + '-' + n]) n++;
  return fallback + '-' + n;
}

function keyUsageHtml(apis?: Record<string, UsageShape> | null): string {
  const map = apis || {};
  const rows = [
    { label: 'Anthropic', usage: map.anthropic },
    { label: 'Chat', usage: map.openai_chat },
    { label: 'Responses', usage: map.openai_responses },
  ];
  return '<div class="key-usage">' + rows.map(function(row) {
    return '<div class="key-usage-item"><b>' + row.label + '</b><span>' + usageLine(row.usage) + '</span></div>';
  }).join('') + '</div>';
}

export { usageLine, openAiEndpointRows, defaultKeyName, keyUsageHtml };
