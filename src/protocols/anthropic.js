import { ApiError } from '../api-errors.js';
import { budgetEffort } from '../reasoning-effort.js';
import { withContinuationNudge } from '../continuation-nudge.js';
import { normalizeReasoningMessages } from './reasoning-history.ts';

function requestError(message) {
  return new ApiError(400, message, {
    type: 'invalid_request_error',
    code: 'invalid_request',
  });
}

function textFromBlocks(blocks, context) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) throw requestError(`${context} must be a string or content block array`);
  const parts = [];
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') {
      throw requestError(`${context} only supports text blocks`);
    }
    parts.push(block.text);
  }
  return parts.join('\n');
}

function toolResultText(content) {
  if (content === undefined || content === null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) throw requestError('tool_result content must be a string or block array');
  const parts = [];
  const images = [];
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block?.type === 'image') {
      images.push(anthropicImage(block));
    } else if (block?.type === 'tool_reference') {
      const name = String(block.tool_name || '').trim();
      parts.push(`[tool_reference] ${name || JSON.stringify(block)}`);
    } else if (block && typeof block === 'object') {
      // 其它未知块不静默丢弃：转成可读 JSON 文本附上，避免参数不可解析时打断会话。
      parts.push(JSON.stringify(block));
    } else {
      parts.push(String(block ?? ''));
    }
  }
  return { text: parts.join('\n'), images };
}

function anthropicImage(block) {
  const source = block?.source;
  if (!source || typeof source !== 'object') throw requestError('image block is missing source');
  if (source.type === 'url') {
    if (typeof source.url !== 'string' || !source.url) throw requestError('image URL is missing');
    return {
      type: 'image_url',
      image_url: { url: source.url },
    };
  }
  if (source.type === 'base64') {
    if (typeof source.data !== 'string' || !source.data) throw requestError('base64 image is missing data');
    if (typeof source.media_type !== 'string' || !source.media_type) {
      throw requestError('base64 image is missing media_type');
    }
    return {
      type: 'image_url',
      image_url: { url: `data:${source.media_type};base64,${source.data}` },
    };
  }
  throw requestError(`unsupported image source type: ${source.type || 'missing'}`);
}

function normalizeToolChoice(choice) {
  if (choice === undefined) return undefined;
  if (choice === 'auto' || choice === 'none') return choice;
  if (choice === 'any') return 'required';
  if (choice?.type === 'auto') return 'auto';
  if (choice?.type === 'none') return 'none';
  if (choice?.type === 'any') return 'required';
  if (choice?.type === 'tool') {
    const name = String(choice.name || '').trim();
    if (!name) throw requestError('tool_choice tool name must not be empty');
    return { type: 'function', function: { name } };
  }
  throw requestError('unsupported tool_choice');
}

function normalizeMessages(messages, warnings) {
  const output = [];
  let lastAssistantTools = new Set();
  const pendingSystems = [];

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (!message || !['user', 'assistant', 'system'].includes(message.role)) {
      throw requestError(`messages[${messageIndex}].role must be user, assistant or system`);
    }
    // Claude Code 2.1+ 的 mid-conversation-system 把环境/上下文说明放在 messages 中间的
    // role:'system' 里；OpenAI Chat 原生支持任意位置的 system 消息，1:1 映射不丢文本。
    // 若它插在 tool_use 与 tool_result 之间，不能清空 lastAssistantTools，否则后续
    // tool_result 会因找不到归属工具而报错；把 system 顺延到这批 tool 结果之后再输出。
    if (message.role === 'system') {
      if (Array.isArray(message.content) && !message.content.length) {
        throw requestError(`messages[${messageIndex}].content must not be empty`);
      }
      const content = textFromBlocks(message.content, `messages[${messageIndex}]`);
      if (!content) throw requestError(`messages[${messageIndex}].content must not be empty`);
      pendingSystems.push({ role: 'system', content });
      if (lastAssistantTools.size === 0) {
        output.push(...pendingSystems.splice(0));
      }
      continue;
    }

    if (typeof message.content === 'string') {
      output.push({ role: message.role, content: message.content });
      lastAssistantTools = new Set();
      if (pendingSystems.length) output.push(...pendingSystems.splice(0));
      continue;
    }
    if (!Array.isArray(message.content) || !message.content.length) {
      throw requestError(`messages[${messageIndex}].content must not be empty`);
    }

    if (message.role === 'assistant') {
      const texts = [];
      const toolCalls = [];
      const thinking = [];
      const toolIds = new Set();
      for (const block of message.content) {
        if (block?.type === 'thinking') {
          // 历史思考走 reasoning_content 字段回传，不能进正文：折成可见文本会让
          // 模型把「自己的思考」当成「上一轮说过的话」并沿用格式（<prior_reasoning>
          // 泄漏）。签名只是传输元数据，不当正文回放。
          if (typeof block.thinking === 'string' && block.thinking.trim()) {
            thinking.push(block.thinking);
          }
          continue;
        }
        if (block?.type === 'redacted_thinking') {
          // 加密思考没有可读文本，上游也不产生可验证签名，只能忽略。
          continue;
        }
        if (block?.type === 'text') {
          if (typeof block.text !== 'string') throw requestError('assistant text block is invalid');
          texts.push(block.text);
          continue;
        }
        if (block?.type !== 'tool_use') {
          throw requestError(`unsupported assistant content block: ${block?.type || 'missing'}`);
        }
        const id = String(block.id || '').trim();
        const name = String(block.name || '').trim();
        if (!id || !name) throw requestError('tool_use requires id and name');
        if (toolIds.has(id)) throw requestError(`duplicate tool_use id: ${id}`);
        if (!block.input || typeof block.input !== 'object' || Array.isArray(block.input)) {
          throw requestError(`tool_use ${id} input must be a JSON object`);
        }
        toolIds.add(id);
        toolCalls.push({
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(block.input) },
        });
      }
      if (!texts.length && !toolCalls.length && !thinking.length) continue;
      const converted = {
        role: 'assistant',
        content: texts.length ? texts.join('\n') : null,
      };
      if (thinking.length) converted.reasoning_content = thinking.join('\n');
      if (toolCalls.length) converted.tool_calls = toolCalls;
      output.push(converted);
      lastAssistantTools = toolIds;
      if (pendingSystems.length) output.push(...pendingSystems.splice(0));
      continue;
    }

    const toolResults = [];
    const toolImages = [];
    let hasImageToolResult = false;
    const remaining = [];
    let sawNonResult = false;
    let reordered = false;
    for (const block of message.content) {
      if (block?.type === 'tool_result') {
        if (sawNonResult) reordered = true;
        const id = String(block.tool_use_id || '').trim();
        if (!id || !lastAssistantTools.has(id)) {
          throw requestError(`tool_result references unknown tool_use: ${id || 'missing id'}`);
        }
        const parsed = toolResultText(block.content);
        let content = parsed.text;
        if (parsed.images.length) {
          hasImageToolResult = true;
          toolImages.push(...parsed.images);
          // 工具引用的图片在随后的 user 消息里转发给模型，文本里留索引提示让模型知道图从哪来。
          content = content
            ? `${content}\n[图片见附件 user 消息，来自 tool_use ${id}]`
            // 纯图片工具结果也要给 tool.content 留非空文本：上游拒绝空 tool.content。
            : `[图片见附件 user 消息，来自 tool_use ${id}]`;
        }
        if (block.is_error === true) content = `[tool_error]${content}`;
        toolResults.push({ role: 'tool', tool_call_id: id, content });
        continue;
      }
      sawNonResult = true;
      if (block?.type === 'text') {
        if (typeof block.text !== 'string') throw requestError('user text block is invalid');
        remaining.push({ type: 'text', text: block.text });
      } else if (block?.type === 'image') {
        remaining.push(anthropicImage(block));
      } else {
        throw requestError(`unsupported user content block: ${block?.type || 'missing'}`);
      }
    }
    if (reordered) {
      warnings.push({
        code: 'TOOL_RESULT_REORDERED',
        messageIndex,
      });
    }
    output.push(...toolResults);
    if (toolImages.length) {
      remaining.push({ type: 'text', text: '[以下是上面工具调用结果附带的图片：]' });
      remaining.push(...toolImages);
    }
    if ((toolResults.length || toolImages.length) && pendingSystems.length) {
      output.push(...pendingSystems.splice(0));
    }
    if (remaining.length) {
      output.push({
        role: 'user',
        content: remaining.length === 1 && remaining[0].type === 'text'
          ? remaining[0].text
          : remaining,
      });
    }
    lastAssistantTools = new Set();
    if (pendingSystems.length) {
      output.push(...pendingSystems.splice(0));
    }
  }
  // 跨轮重复的历史思考只留一份，避免长会话反复累加同一段旧推理。
  normalizeReasoningMessages(output);
  return output;
}

const OUTPUT_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function anthropicRequestedEffort(body) {
  if (body.thinking === undefined) return 'none';
  if (body.thinking?.type === 'adaptive') {
    // adaptive 模式由 output_config.effort 表达客户端期望强度；未知实验值不抛 400，
    // 回退到 budgetEffort 的默认档位，避免客户端把协议参数错误误报成模型不可用。
    const raw = body.output_config?.effort;
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (OUTPUT_EFFORTS.has(normalized)) return normalized;
  }
  return budgetEffort(body.thinking);
}

// Claude Code auto 模式安全分类器的固定 system 首句（已核对 2.1.282 二进制与分类器错误转储）。
// 只有带这句的 system 提示才视为分类器调用，普通用户对话不会包含它。
const AUTO_MODE_CLASSIFIER_MARKER = 'You are a security monitor for autonomous AI coding agents.';

function isAutoModeClassifierRequest(body) {
  const sources = [body.system];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message?.role === 'system') sources.push(message.content);
  }
  return sources.some((source) => {
    if (typeof source === 'string') return source.includes(AUTO_MODE_CLASSIFIER_MARKER);
    if (Array.isArray(source)) {
      return source.some((block) => block?.type === 'text' && typeof block.text === 'string'
        && block.text.includes(AUTO_MODE_CLASSIFIER_MARKER));
    }
    return false;
  });
}

export function normalizeAnthropicRequest(body, {
  requireMaxTokens = true,
  continuationNudge = true,
  classifierModel = '',
} = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw requestError('request body must be a JSON object');
  }
  const isClassifier = isAutoModeClassifierRequest(body);
  const classifierTargetModel = isClassifier ? String(classifierModel || '').trim() : '';
  // 分类器只需产出 <block>/<severity> 短标记；实测 hy4 在 low 档仍会强制思考 1500+ token（10s+），
  // 下发 none 直接关闭思考（实测 0 思考 token、<8 个输出 token，Claude Code 解析器兼容）。
  const requestedEffort = isClassifier ? 'none' : anthropicRequestedEffort(body);
  // display:'omitted' 是客户端显式声明不把推理块展示给用户（Claude Code adaptive 默认形态）；
  // 此时不能往 Anthropic SSE 发 thinking 块，否则下游 UI 会多出它没预期的事件。
  const thinkingEnabled = body.thinking?.type === 'enabled'
    || (body.thinking?.type === 'adaptive' && body.thinking?.display !== 'omitted');
  if (body.mcp_servers !== undefined || body.container !== undefined) {
    throw requestError('mcp_servers and container are not supported');
  }
  if (body.top_k !== undefined) {
    throw requestError('top_k is not supported');
  }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw requestError('messages must be a non-empty array');
  }
  const maxTokens = body.max_tokens;
  if (
    (requireMaxTokens || maxTokens !== undefined)
    && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)
  ) {
    throw requestError('max_tokens must be a positive integer');
  }

  // cache_control 只是 Anthropic 的 KV 缓存断点提示，不改变会话文本或语义（上游自行管理缓存）；
  // 归一化只提取文本与工具参数，出站 body 天然不带它（兼容 Claude Code 安全分类器的硬编码标记）。
  const warnings = [];
  const messages = [];
  if (body.system !== undefined) {
    const system = textFromBlocks(body.system, 'system');
    if (system) messages.push({ role: 'system', content: system });
  }
  messages.push(...normalizeMessages(body.messages, warnings));

  const tools = [];
  const toolNames = new Set();
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw requestError('tools must be an array');
    for (const tool of body.tools) {
      const name = String(tool?.name || '').trim();
      if (!name) throw requestError('tool name must not be empty');
      if (toolNames.has(name)) throw requestError(`duplicate tool name: ${name}`);
      if (!tool.input_schema || typeof tool.input_schema !== 'object') {
        throw requestError(`tool ${name} is missing input_schema`);
      }
      toolNames.add(name);
      tools.push({
        type: 'function',
        function: {
          name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters: tool.input_schema,
        },
      });
    }
  }

  let toolChoice;
  if (body.tool_choice !== undefined) {
    if (!tools.length) throw requestError('tool_choice requires at least one tool');
    toolChoice = normalizeToolChoice(body.tool_choice);
  }

  return {
    isClassifierRequest: isClassifier,
    messages: withContinuationNudge(messages, {
      tools: tools.length,
      enabled: continuationNudge,
      toolChoice,
    }),
    tools,
    toolChoice,
    toolNames,
    warnings,
    maxTokens,
    model: classifierTargetModel || body.model,
    requestedEffort,
    thinkingEnabled,
    temperature: body.temperature,
    topP: body.top_p,
    stopSequences: body.stop_sequences,
  };
}

export function anthropicToOpenAI(body, options = {}) {
  const normalized = normalizeAnthropicRequest(body, options);
  const outbound = {
    messages: normalized.messages,
    stream: true,
  };
  if (normalized.model !== undefined) outbound.model = normalized.model;
  if (normalized.maxTokens !== undefined) outbound.max_tokens = normalized.maxTokens;
  if (normalized.temperature !== undefined) outbound.temperature = normalized.temperature;
  if (normalized.topP !== undefined) outbound.top_p = normalized.topP;
  if (normalized.stopSequences !== undefined) outbound.stop = normalized.stopSequences;
  if (normalized.tools.length) outbound.tools = normalized.tools;
  if (normalized.toolChoice !== undefined) outbound.tool_choice = normalized.toolChoice;
  return {
    body: outbound,
    normalized,
    warnings: normalized.warnings,
  };
}

export function conservativeTokenEstimate(value) {
  const text = typeof value === 'string'
    ? value
    : JSON.stringify(value ?? '');
  const bytes = Buffer.byteLength(text, 'utf8');
  return Math.max(1, Math.ceil(bytes / 3));
}

function stopReason(finishReason, hasTools) {
  if (hasTools) return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'refusal' || finishReason === 'content_filter') return 'refusal';
  return 'end_turn';
}

export function createAnthropicEncoder({
  id,
  model,
  inputTokens = 0,
  thinkingEnabled = false,
}) {
  let started = false;
  let finished = false;
  let nextIndex = 0;
  let textIndex = null;
  let thinkingIndex = null;

  function event(type, data) {
    return { type, data };
  }

  function closeText() {
    if (textIndex === null) return [];
    const index = textIndex;
    textIndex = null;
    return [event('content_block_stop', {
      type: 'content_block_stop',
      index,
    })];
  }

  function closeThinking() {
    if (thinkingIndex === null) return [];
    const index = thinkingIndex;
    thinkingIndex = null;
    return [
      event('content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'signature_delta', signature: '' },
      }),
      event('content_block_stop', {
        type: 'content_block_stop',
        index,
      }),
    ];
  }

  // Anthropic 的 prompt 缓存是原生字段；上游没报（或为 0）时不输出，
  // 保持既有响应形状，避免严格 schema 的客户端因多出字段报错。
  function usage(
    outputTokens,
    reasoningTokens,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    inputTokens = null,
  ) {
    return {
      // message_start 只能给估算值（上游还没上报）。message_delta 是最后一次机会，
      // 客户端（Anthropic SDK / pi-ai）会用这里的 input_tokens 覆盖初值，
      // 因此有真实值时必须带上，否则上下文占用会一直停在 bytes/3 的估算上。
      ...(Number.isFinite(inputTokens) && inputTokens > 0
        ? { input_tokens: Math.max(0, inputTokens) }
        : {}),
      output_tokens: Math.max(0, Number(outputTokens) || 0),
      output_tokens_details: {
        reasoning_tokens: Math.max(0, Number(reasoningTokens) || 0),
      },
      ...(Number(cacheReadTokens) > 0
        ? { cache_read_input_tokens: Math.max(0, Number(cacheReadTokens)) }
        : {}),
      ...(Number(cacheWriteTokens) > 0
        ? { cache_creation_input_tokens: Math.max(0, Number(cacheWriteTokens)) }
        : {}),
    };
  }

  return {
    start() {
      if (started) return [];
      started = true;
      return [event('message_start', {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inputTokens },
        },
      })];
    },

    textDelta(text) {
      if (!started || finished || !text) return [];
      const events = closeThinking();
      if (textIndex === null) {
        textIndex = nextIndex;
        nextIndex += 1;
        events.push(event('content_block_start', {
          type: 'content_block_start',
          index: textIndex,
          content_block: { type: 'text', text: '' },
        }));
      }
      events.push(event('content_block_delta', {
        type: 'content_block_delta',
        index: textIndex,
        delta: { type: 'text_delta', text: String(text) },
      }));
      return events;
    },

    thinkingDelta(text) {
      if (!thinkingEnabled || !started || finished || !text) return [];
      const events = closeText();
      if (thinkingIndex === null) {
        thinkingIndex = nextIndex;
        nextIndex += 1;
        events.push(event('content_block_start', {
          type: 'content_block_start',
          index: thinkingIndex,
          content_block: {
            type: 'thinking',
            thinking: '',
            signature: '',
          },
        }));
      }
      events.push(event('content_block_delta', {
        type: 'content_block_delta',
        index: thinkingIndex,
        delta: {
          type: 'thinking_delta',
          thinking: String(text),
        },
      }));
      return events;
    },

    finalize({
      calls = [],
      finishReason,
      outputTokens = 0,
      reasoningTokens = 0,
      cacheReadTokens = 0,
      cacheWriteTokens = 0,
      inputTokens = null,
    } = {}) {
      if (finished) return [];
      finished = true;
      const events = started ? [] : this.start();
      events.push(...closeThinking());
      events.push(...closeText());
      for (const call of calls) {
        const index = nextIndex;
        nextIndex += 1;
        events.push(event('content_block_start', {
          type: 'content_block_start',
          index,
          content_block: {
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: {},
          },
        }));
        events.push(event('content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify(call.input ?? {}),
          },
        }));
        events.push(event('content_block_stop', {
          type: 'content_block_stop',
          index,
        }));
      }
      events.push(event('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason(finishReason, calls.length > 0),
          stop_sequence: null,
        },
        usage: usage(
          outputTokens,
          reasoningTokens,
          cacheReadTokens,
          cacheWriteTokens,
          inputTokens,
        ),
      }));
      events.push(event('message_stop', {
        type: 'message_stop',
      }));
      return events;
    },

    ping() {
      if (!started || finished) return [];
      return [event('ping', { type: 'ping' })];
    },

    cancel({
      outputTokens = 0,
      reasoningTokens = 0,
      cacheReadTokens = 0,
      cacheWriteTokens = 0,
    } = {}) {
      if (finished) return [];
      finished = true;
      const events = started ? [...closeThinking(), ...closeText()] : this.start();
      events.push(event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'canceled', stop_sequence: null },
        usage: usage(outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens),
      }));
      events.push(event('message_stop', { type: 'message_stop' }));
      return events;
    },

    error(error) {
      if (finished) return [];
      finished = true;
      const events = started ? [...closeThinking(), ...closeText()] : [];
      events.push(event('error', {
        type: 'error',
        error: {
          type: error?.type || 'api_error',
          message: error?.message || 'upstream error',
        },
      }));
      return events;
    },
  };
}
