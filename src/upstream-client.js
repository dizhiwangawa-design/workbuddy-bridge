import { randomUUID } from 'node:crypto';
import { loadConfig } from './paths.js';
import { normalizeReasoningMessages } from './protocols/reasoning-history.ts';

const DEFAULT_BASE_URL = 'https://copilot.tencent.com';
const DEFAULT_TIMEOUT_MS = 900_000;
const PRODUCT_VERSION = '5.5.6';
const USER_AGENT = 'WorkBuddy/5.5.6 (CLI/2.137.1)';

const SIGNATURES = [
  ['You are an AI agent powered by DeepSeek Harness.', 'You are an AI coding agent.'],
  ['Tokens prefixed with @ are paths the user explicitly referenced.', 'Paths may begin with @ when the user references them.'],
  ['DeepSeek Harness Web GUI', 'Web GUI'],
  [
    'Codex CLI is an open source project led by OpenAI.',
    'Codex CLI is an open source coding interface.',
  ],
  [
    "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    'You are an AI coding agent.',
  ],
  [
    "You are Claude Code, Anthropic's official CLI for Claude.",
    'You are an AI coding agent.',
  ],
];

// Claude Code 把计费通道标识注入 system 首行（x-anthropic-billing-header），
// 上游渠道风控见到该标记会直接报 11128（非官方客户端拦截）；只从 system 通道提示里剥掉。
const CLAUDE_BILLING_HEADER = /^x-anthropic-billing-header:[^\r\n]*(?:\r?\n|$)/gm;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubValue(value) {
  if (typeof value === 'string') {
    const before = value;
    value = value.replace(CLAUDE_BILLING_HEADER, '');
    for (const [from, to] of SIGNATURES) {
      value = value.replace(new RegExp(escapeRegExp(from), 'gi'), to);
    }
    return { value, changed: value !== before };
  }

  if (Array.isArray(value)) {
    let changed = false;
    for (let i = 0; i < value.length; i += 1) {
      const next = scrubValue(value[i]);
      value[i] = next.value;
      changed ||= next.changed;
    }
    return { value, changed };
  }

  if (value && typeof value === 'object') {
    let changed = false;
    for (const key of Object.keys(value)) {
      const next = scrubValue(value[key]);
      value[key] = next.value;
      changed ||= next.changed;
    }
    return { value, changed };
  }

  return { value, changed: false };
}

export function sanitizeChatBody(input) {
  const body = structuredClone(input);
  let developerRoles = 0;
  let scrubbedStrings = 0;
  let normalizedReasoning = 0;

  for (const message of body?.messages || []) {
    if (message?.role === 'developer') {
      message.role = 'system';
      developerRoles += 1;
    }
    if (message?.role === 'system' && message?.content !== undefined) {
      const next = scrubValue(message.content);
      message.content = next.value;
      if (next.changed) scrubbedStrings += 1;
    }
  }

  // 纯计费头被剥掉后会留下空 system 消息；上游不接受 content 为空的 system 角色。
  const messages = (body?.messages || []).filter(
    (message) => !(message?.role === 'system'
      && typeof message.content === 'string'
      && message.content.trim() === ''),
  );
  body.messages = messages;
  // 历史思考归一化放在三条协议都汇入的出站点：客户端可能通过任意协议送来别名/
  // content part/重复副本，这里统一折叠成单份 reasoning_content，避免各适配器口径漂移。
  normalizedReasoning = normalizeReasoningMessages(messages);

  return { body, developerRoles, scrubbedStrings, normalizedReasoning };
}

async function request(fetchImpl, url, init, {
  signal,
  timeoutMs,
}) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener('abort', onAbort, { once: true });

  const timer = setTimeout(() => {
    controller.abort(new Error('upstream timeout'));
  }, timeoutMs);

  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function baseHeaders(credentials) {
  const headers = {
    'x-product': 'WorkBuddy',
    'x-product-version': PRODUCT_VERSION,
    'x-ide-type': 'WorkBuddy',
    'x-ide-name': 'WorkBuddy',
    'x-ide-version': PRODUCT_VERSION,
    'user-agent': USER_AGENT,
  };
  if (credentials.uid) headers['x-user-id'] = String(credentials.uid);
  return headers;
}

function workbuddyToolChoice(choice) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return choice;
  // 上游把 tool_choice 声明成 Go 的 string：对象形态会被直接拒绝——
  //   json: cannot unmarshal object into Go struct field Request.tool_choice of type string
  // 所以这里必须拍平成裸工具名，不能透传对象（实测见 test/live/sentinel-compat.mjs）。
  // 注意：裸名字只是「语法上被接受」，实测并不构成强制——模型仍会挑自己的工具。
  // 想强制某个具体工具，只有 'required' 可用，它强制的是「发出某个调用」而不是指定哪一个。
  if (choice.type === 'function' && choice.function?.name) {
    return String(choice.function.name);
  }
  if (choice.type === 'auto' || choice.type === 'none') return choice.type;
  if (choice.type === 'any' || choice.type === 'required') return 'required';
  return choice;
}

async function readJsonResponse(response, operation) {
  if (!response.ok) {
    throw Object.assign(
      new Error(`upstream ${operation} HTTP ${response.status}`),
      { status: response.status },
    );
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`upstream ${operation} returned invalid JSON`);
  }
}

export function createUpstreamClient({
  fetchImpl = globalThis.fetch,
  baseUrl,
  timeoutMs,
} = {}) {
  // 端点与超时都做成「每次请求读一次配置」：管理页保存后立刻生效。
  // 以前是启动时把值固化进闭包，PATCH 返回 200、页面显示已保存，但真正发请求还是老地址，
  // 属于最糟的那种假热更新——看起来生效了，实际要重启。
  const pinnedEndpoint = baseUrl === undefined ? null : String(baseUrl).replace(/\/+$/, '');
  const pinnedTimeoutMs = timeoutMs === undefined ? null : Number(timeoutMs);

  function currentEndpoint() {
    if (pinnedEndpoint !== null) return pinnedEndpoint;
    const live = loadConfig().apiCompat || {};
    return String(live.upstreamBaseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  }

  function currentTimeoutMs() {
    if (pinnedTimeoutMs !== null && Number.isFinite(pinnedTimeoutMs)) return pinnedTimeoutMs;
    const live = loadConfig().apiCompat || {};
    return Number(live.timeoutMs) > 0 ? Number(live.timeoutMs) : DEFAULT_TIMEOUT_MS;
  }

  return {
    get endpoint() {
      // 解析器（api-server 的模型目录缓存键）每次读都会拿到当前值；
      // 换地址后缓存键随之变化，不会继续复用旧 endpoint 的目录快照。
      return currentEndpoint();
    },

    async chat({
      accountId,
      credentials,
      model,
      body,
      sanitize = true,
      signal,
    }) {
      const outbound = { ...body, model, stream: true };
      delete outbound.stream_options;
      outbound.tool_choice = workbuddyToolChoice(outbound.tool_choice);
      const prepared = sanitize
        ? sanitizeChatBody(outbound).body
        : outbound;
      const requestId = randomUUID();
      const accountSuffix = String(accountId || '')
        .replace(/[^a-zA-Z0-9]/g, '')
        .slice(0, 12);
      const headers = {
        ...baseHeaders(credentials),
        authorization: `Bearer ${credentials.accessToken}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'x-requested-with': 'XMLHttpRequest',
        'x-model-id': model,
        'x-request-id': requestId,
        'x-agent-intent': 'craft',
        'x-agent-type': 'main',
        'x-codebuddy-request': '1',
        'x-conversation-id': `wbbridge-${accountSuffix}`,
        'x-conversation-request-id': requestId,
        'x-conversation-message-id': requestId,
      };

      return request(
        fetchImpl,
        `${currentEndpoint()}/v2/chat/completions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(prepared),
        },
        { signal, timeoutMs: currentTimeoutMs() },
      );
    },

    async refresh(credentials) {
      if (!credentials.refreshToken) throw new Error('账号没有可用的 refresh token');
      const response = await request(
        fetchImpl,
        `${currentEndpoint()}/v2/plugin/auth/token/refresh`,
        {
          method: 'POST',
          headers: {
            ...baseHeaders(credentials),
            'x-refresh-token': credentials.refreshToken,
            'x-auth-refresh-source': 'plugin',
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: '{}',
        },
        { timeoutMs: currentTimeoutMs() },
      );
      const document = await readJsonResponse(response, 'token refresh');
      const data = document?.data;
      if (typeof data?.accessToken !== 'string' || !data.accessToken) {
        throw new Error('upstream token refresh response is missing accessToken');
      }
      return {
        accessToken: data.accessToken,
        refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : undefined,
        expiresIn: data.expiresIn,
        refreshExpiresIn: data.refreshExpiresIn,
      };
    },

    async models(credentials) {
      const response = await request(
        fetchImpl,
        `${currentEndpoint()}/v2/enterprises/personal/models`,
        {
          method: 'GET',
          headers: {
            ...baseHeaders(credentials),
            authorization: `Bearer ${credentials.accessToken}`,
            accept: 'application/json',
          },
        },
        { timeoutMs: currentTimeoutMs() },
      );
      return readJsonResponse(response, 'models');
    },
  };
}
