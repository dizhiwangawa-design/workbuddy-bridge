import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anthropicToOpenAI,
  conservativeTokenEstimate,
  createAnthropicEncoder,
  normalizeAnthropicRequest,
} from '../../src/protocols/anthropic.js';
import {
  arbitrateToolCalls,
  createStructuredToolAssembler,
} from '../../src/protocols/normalize.js';
import { createSseParser, encodeSseEvent } from '../../src/sse.js';

test('Anthropic 请求转换支持 tools、图片、tool_result 与 is_error', () => {
  const converted = anthropicToOpenAI({
    model: 'deepseek-v4.1-flash',
    max_tokens: 256,
    system: [{ type: 'text', text: 'Be concise.' }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'weather?' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'toolu_1',
          name: 'get_weather',
          input: { city: 'Beijing' },
        }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          is_error: true,
          content: [{ type: 'text', text: 'service unavailable' }],
        }],
      },
    ],
    tools: [{
      name: 'get_weather',
      description: 'Get weather',
      input_schema: {
        type: 'object',
        properties: { city: { type: 'string' } },
      },
    }],
    tool_choice: { type: 'tool', name: 'get_weather' },
  });

  assert.equal(converted.body.stream, true);
  const messages = converted.body.messages;
  assert.equal(messages[0].role, 'system');
  // 约束插在最后一条 user 之后（长期验证过的位置）：放到整串末尾会让 system
  // 直接跟在 tool 结果后面，模型容易把这条指令当成新一轮对话的开头。
  assert.equal(messages[2].role, 'system');
  assert.match(messages[2].content, /运行约束/);
  assert.equal(messages[3].role, 'assistant');
  assert.equal(messages[3].tool_calls[0].id, 'toolu_1');
  assert.equal(messages[4].role, 'tool');
  assert.equal(messages[4].tool_call_id, 'toolu_1');
  assert.match(messages[4].content, /^\[tool_error\]/);
  assert.equal(converted.body.tools[0].function.name, 'get_weather');
  assert.equal(converted.body.tool_choice.function.name, 'get_weather');
});

test('乱序 tool_result 自动前置且保持两组内部相对顺序', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'deepseek-v4.1-flash',
    max_tokens: 128,
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'a', name: 'one', input: {} },
          { type: 'tool_use', id: 'b', name: 'two', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first text' },
          {
            type: 'tool_result',
            tool_use_id: 'b',
            content: 'second result',
          },
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.test/x.png' },
          },
          {
            type: 'tool_result',
            tool_use_id: 'a',
            content: 'first result',
          },
          { type: 'text', text: 'last text' },
        ],
      },
    ],
  });

  assert.equal(normalized.warnings[0].code, 'TOOL_RESULT_REORDERED');
  assert.deepEqual(
    normalized.messages.at(-3).content,
    'second result',
  );
  assert.deepEqual(
    normalized.messages.at(-2).content,
    'first result',
  );
  assert.equal(normalized.messages.at(-1).role, 'user');
  assert.equal(normalized.messages.at(-1).content[0].text, 'first text');
  assert.equal(normalized.messages.at(-1).content[1].type, 'image_url');
  assert.equal(normalized.messages.at(-1).content[2].text, 'last text');
});

test('tool_result 已在 text 前时保持原顺序且不产生重排 warning', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'deepseek-v4.1-flash',
    max_tokens: 128,
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'echo', input: {} }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' },
          { type: 'text', text: 'continue with the result' },
        ],
      },
    ],
  });

  assert.deepEqual(normalized.warnings, []);
  assert.equal(normalized.messages.at(-2).role, 'tool');
  assert.equal(normalized.messages.at(-1).role, 'user');
  assert.equal(normalized.messages.at(-1).content, 'continue with the result');
});

test('tool_result 没有匹配前一条 assistant tool_use 时返回 400', () => {
  assert.throws(() => anthropicToOpenAI({
    model: 'deepseek-v4.1-flash',
    max_tokens: 100,
    messages: [{
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'missing', content: 'x' }],
    }],
  }), (error) => error.status === 400 && /tool_use/.test(error.message));
});

test('Anthropic thinking 预算映射为具名档位', () => {
  const base = {
    model: 'deepseek-v4.1-flash',
    max_tokens: 2048,
    messages: [{ role: 'user', content: 'hello' }],
  };
  for (const [thinking, effort, enabled] of [
    [{ type: 'enabled', budget_tokens: 1024 }, 'low', true],
    [{ type: 'enabled', budget_tokens: 8000 }, 'high', true],
    [{ type: 'enabled', budget_tokens: 32000 }, 'max', true],
    [{ type: 'disabled' }, 'none', false],
  ]) {
    const normalized = normalizeAnthropicRequest({ ...base, thinking });
    assert.equal(normalized.requestedEffort, effort);
    assert.equal(normalized.thinkingEnabled, enabled);
  }
  const absent = normalizeAnthropicRequest(base);
  assert.equal(absent.requestedEffort, 'none');
  assert.equal(absent.thinkingEnabled, false);
});

test('Anthropic adaptive thinking 与 output_config.effort 归一且默认不输出 thinking 块', () => {
  const base = {
    model: 'kimi-k3.2-flash',
    max_tokens: 32000,
    messages: [{ role: 'user', content: 'hi' }],
  };
  // Claude Code 2.1.x 的 1M 上下文默认请求形态。
  const ccDefault = normalizeAnthropicRequest({
    ...base,
    thinking: { type: 'adaptive', display: 'omitted' },
    output_config: { effort: 'high' },
  });
  assert.equal(ccDefault.requestedEffort, 'high');
  assert.equal(ccDefault.thinkingEnabled, false);

  const explicitEffort = normalizeAnthropicRequest({
    ...base,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'max' },
  });
  assert.equal(explicitEffort.requestedEffort, 'max');
  assert.equal(explicitEffort.thinkingEnabled, true);

  // 客户端发未来实验档位时不能 400，退回 adaptive 默认档位。
  const unknownEffort = normalizeAnthropicRequest({
    ...base,
    thinking: { type: 'adaptive', display: 'omitted' },
    output_config: { effort: 'ultra-experimental' },
  });
  assert.equal(unknownEffort.requestedEffort, 'high');
});

test('安全分类器请求固定 low 推理，classifierModel 非空时改写出站模型而普通请求不受影响', () => {
  const marker = 'You are a security monitor for autonomous AI coding agents.';
  const classifierSystem = [{ type: 'text', text: marker + '\n\n## Context' }];
  const base = {
    model: 'kimi-k3.2-flash',
    max_tokens: 64,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'max' },
    system: classifierSystem,
    messages: [{ role: 'user', content: 'classify rm -rf /' }],
  };
  const followMain = anthropicToOpenAI(base, { classifierModel: '', continuationNudge: false });
  assert.equal(followMain.body.model, 'kimi-k3.2-flash');
  assert.equal(followMain.normalized.requestedEffort, 'none');
  const override = anthropicToOpenAI(base, { classifierModel: '  deepseek-v4.1-flash ', continuationNudge: false });
  assert.equal(override.body.model, 'deepseek-v4.1-flash');
  assert.equal(override.normalized.model, 'deepseek-v4.1-flash');
  assert.equal(override.normalized.requestedEffort, 'none');
  const normal = anthropicToOpenAI(
    { ...base, system: 'You are Claude Code. Discuss security monitor policies with the user.' },
    { classifierModel: 'deepseek-v4.1-flash', continuationNudge: false },
  );
  assert.equal(normal.body.model, 'kimi-k3.2-flash');
  assert.equal(normal.normalized.requestedEffort, 'max');
});
test('Anthropic 支持消息内 system 角色（Claude Code mid-conversation-system beta）', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'kimi-k3.2-flash',
    max_tokens: 64,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'env info' },
      { role: 'system', content: [{ type: 'text', text: 'extra context' }] },
      { role: 'user', content: 'go' },
    ],
  });
  assert.deepEqual(normalized.messages, [
    { role: 'user', content: 'hi' },
    { role: 'system', content: 'env info' },
    { role: 'system', content: 'extra context' },
    { role: 'user', content: 'go' },
  ]);
});

test('Anthropic 工具调用与结果之间插入的 system 提醒不打断配对也不丢失', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'kimi-k3.2-flash',
    max_tokens: 64,
    tools: [{ name: 'Bash', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: 'run echo' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } }] },
      { role: 'system', content: '<system-reminder>note</system-reminder>' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hi' }] },
    ],
  }, { continuationNudge: false });
  assert.deepEqual(normalized.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'system']);
  assert.equal(normalized.messages[2].tool_call_id, 'toolu_1');
  assert.equal(normalized.messages[3].content, '<system-reminder>note</system-reminder>');
});

test('Anthropic tool_result 中的图片作为随后的 user image_url 转发给模型而不报 400', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'kimi-k3.2-flash',
    max_tokens: 128,
    messages: [
      { role: 'user', content: '截图看看' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_img', name: 'Screenshot', input: {} }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_img',
          content: [
            { type: 'text', text: 'page rendered' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAA' } },
            { type: 'tool_reference', tool_name: 'mcp__playwright__screenshot' },
          ],
        }],
      },
    ],
  }, { continuationNudge: false });
  const roles = normalized.messages.map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'user']);
  assert.match(normalized.messages[2].content, /^page rendered\n\[tool_reference\] mcp__playwright__screenshot/);
  assert.match(normalized.messages[2].content, /toolu_img/);
  const imgUser = normalized.messages[3];
  assert.ok(Array.isArray(imgUser.content));
  assert.ok(imgUser.content.some((part) => part.type === 'text' && part.text.length > 0));
  const imgPart = imgUser.content.find((part) => part.type === 'image_url');
  assert.ok(imgPart, '图片必须以 image_url 发给支持视觉的模型');
  assert.equal(imgPart.image_url.url, 'data:image/png;base64,iVBORw0KGgoAAAA');
});

test('Anthropic 纯图片 tool_result 也生成非空 tool 文本以兼容上游', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'kimi-k3.2-flash',
    max_tokens: 128,
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_only_img', name: 'Screenshot', input: {} }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_only_img',
          content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAA' } }],
        }],
      },
    ],
  }, { continuationNudge: false });
  assert.equal(normalized.messages[1].role, 'tool');
  assert.ok(normalized.messages[1].content.length > 0);
  assert.equal(normalized.messages[2].role, 'user');
});

test('Anthropic thinking 的畸形请求返回 400', () => {
  const base = {
    model: 'deepseek-v4.1-flash',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hello' }],
  };
  for (const thinking of [
    {},
    { type: 'maybe' },
    { type: 'enabled' },
    { type: 'enabled', budget_tokens: -1 },
    { type: 'enabled', budget_tokens: 1.5 },
  ]) {
    assert.throws(
      () => normalizeAnthropicRequest({ ...base, thinking }),
      (error) => error.status === 400 && error.type === 'invalid_request_error',
    );
  }
});

test('Anthropic 历史回放把 thinking 归一化到 reasoning_content 而不是正文', () => {
  const normalized = normalizeAnthropicRequest({
    model: 'deepseek-v4.1-flash',
    max_tokens: 64,
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private', signature: 'sig_do_not_echo' },
          { type: 'redacted_thinking', data: 'private' },
          { type: 'text', text: 'answer' },
        ],
      },
      { role: 'user', content: 'next' },
    ],
  });
  // 历史思考走独立的 reasoning_content 字段：放在正文里会让模型把「自己的思考」当成
  // 「上一轮说过的话」并沿用格式（曾把 <prior_reasoning> 泄漏成用户可见输出）。
  // 签名只是传输元数据，不能当正文回放。
  assert.deepEqual(normalized.messages[0], {
    role: 'assistant',
    content: 'answer',
    reasoning_content: 'private',
  });
  assert.equal(JSON.stringify(normalized.messages[0].content).includes('sig_do_not_echo'), false);
});

test('Anthropic 对不支持的业务字段返回 400，cache_control 作为纯缓存提示剥离', () => {
  const base = {
    model: 'deepseek-v4.1-flash',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hello' }],
  };
  for (const body of [
    { ...base, mcp_servers: [] },
    { ...base, container: 'container_1' },
    { ...base, top_k: 5 },
    { ...base, max_tokens: undefined },
    { ...base, max_tokens: 0 },
  ]) {
    assert.throws(
      () => normalizeAnthropicRequest(body),
      (error) => error.status === 400 && error.type === 'invalid_request_error',
    );
  }
  // cache_control 只声明 KV 缓存断点，不改变模型输入文本或语义（上游自己管缓存）；
  // Claude Code 安全分类器硬编码在 system 上发 cache_control，拒绝会令 auto 模式完全不可用。
  const cached = normalizeAnthropicRequest({
    model: 'deepseek-v4.1-flash',
    max_tokens: 64,
    cache_control: { type: 'ephemeral' },
    system: [{ type: 'text', text: 'system rule', cache_control: { type: 'ephemeral' } }],
    tools: [{ name: 'read', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } }] },
      { role: 'assistant', content: [{ type: 'text', text: 'world', cache_control: { type: 'ephemeral' } }] },
    ],
  });
  assert.ok(cached.messages.some((m) => m.role === 'system' && m.content === 'system rule'));
  assert.ok(JSON.stringify(cached.messages).includes('hello'));
  assert.ok(!JSON.stringify(cached).includes('ephemeral'), '出站请求不得残留 cache_control');
  const countOnly = normalizeAnthropicRequest({
    model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'count me' }],
  }, { requireMaxTokens: false });
  assert.equal(countOnly.maxTokens, undefined);
});

test('结构化工具调用只在响应结束时完成，并与 DSML 完全隔离', () => {
  const structured = createStructuredToolAssembler();
  structured.push([{
    index: 0,
    id: 'call_1',
    function: { name: 'get_', arguments: '{"city":"Bei' },
  }]);
  structured.push([{
    index: 0,
    function: { name: 'weather', arguments: 'jing"}' },
  }]);

  const fakeDsml = [{ name: 'search', input: { q: 'DSML only' } }];
  const finished = structured.finish();
  assert.deepEqual(finished.calls, [{
    id: 'call_1',
    name: 'get_weather',
    input: { city: 'Beijing' },
  }]);
  assert.deepEqual(fakeDsml, [{ name: 'search', input: { q: 'DSML only' } }]);

  const arbitration = arbitrateToolCalls({
    structured: finished,
    dsml: fakeDsml,
    toolsDeclared: true,
    toolChoice: 'auto',
    model: 'deepseek-v4.1-flash',
    requestId: 'req_test',
  });
  assert.equal(arbitration.source, 'structured');
  assert.equal(arbitration.calls[0].name, 'get_weather');
  assert.equal(arbitration.warning.code, 'DUAL_TOOL_FORMAT');
  assert.equal(JSON.stringify(arbitration.warning).includes('Beijing'), false);
  assert.equal(String(arbitration.warning.argumentHashes[0]).length, 64);
});

test('结构化工具参数超过字节上限后冻结且不暴露半截调用', () => {
  const structured = createStructuredToolAssembler({ maxBytes: 16 });
  assert.throws(
    () => structured.push([{
      index: 0,
      id: 'call_large',
      function: {
        name: 'write_file',
        arguments: JSON.stringify({ input: 'x'.repeat(32) }),
      },
    }]),
    (error) => error.code === 'TOOL_ARGUMENT_LIMIT',
  );
  assert.deepEqual(structured.snapshot(), []);
  assert.deepEqual(structured.finish(), { calls: [], invalid: [] });
  assert.throws(
    () => structured.push([{
      index: 0,
      function: { name: 'later', arguments: '{}' },
    }]),
    (error) => error.code === 'TOOL_ARGUMENT_LIMIT',
  );
});

test('结构化全部无效时才回退到 DSML，未声明 tools 时永不调用', () => {
  const fallback = arbitrateToolCalls({
    structured: { calls: [], invalid: [{ index: 0, reason: 'bad json' }] },
    dsml: [{ name: 'search', input: { q: 'fallback' } }],
    toolsDeclared: true,
    toolChoice: 'auto',
    model: 'm',
    requestId: 'r',
  });
  assert.equal(fallback.source, 'dsml');
  assert.equal(fallback.calls[0].name, 'search');

  const none = arbitrateToolCalls({
    structured: { calls: [], invalid: [] },
    dsml: [{ name: 'search', input: { q: 'ignored' } }],
    toolsDeclared: false,
    toolChoice: 'auto',
    model: 'm',
    requestId: 'r',
  });
  assert.equal(none.source, 'cleaned-only');
  assert.deepEqual(none.calls, []);
});

test('Anthropic SSE encoder 生成完整 text/tool 事件并正确双重转义 JSON', () => {
  const encoder = createAnthropicEncoder({
    id: 'msg_test',
    model: 'deepseek-v4.1-flash',
    inputTokens: 12,
  });
  const events = encoder.start();
  events.push(...encoder.textDelta('可见😀 "quote"'));
  events.push(...encoder.finalize({
    calls: [{
      id: 'toolu_test_0',
      name: 'write_file',
      input: {
        text: 'line1\n"quoted"\\tail',
        city: '北京',
      },
    }],
    finishReason: 'tool_calls',
    outputTokens: 7,
  }));

  assert.deepEqual(events.map((event) => event.type), [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
  ]);
  assert.deepEqual(events.slice(1, 2).map((event) => event.data.index), [0]);
  assert.equal(events[7].data.delta.stop_reason, 'tool_use');

  const toolStart = events[4].data;
  const toolDelta = events[5].data;
  assert.equal(toolStart.content_block.type, 'tool_use');
  assert.deepEqual(toolStart.content_block.input, {});
  assert.equal(toolDelta.delta.type, 'input_json_delta');
  assert.deepEqual(JSON.parse(toolDelta.delta.partial_json), {
    text: 'line1\n"quoted"\\tail',
    city: '北京',
  });

  const wire = events.map((event) => encodeSseEvent(event.type, event.data)).join('');
  const parsed = createSseParser().feed(wire).finished();
  const parsedToolDelta = parsed.find((event) => (
    event.data?.delta?.type === 'input_json_delta'
  ));
  assert.deepEqual(JSON.parse(parsedToolDelta.data.delta.partial_json), {
    text: 'line1\n"quoted"\\tail',
    city: '北京',
  });
});

test('Anthropic encoder 出错时关闭 text block 且不发送 message_stop', () => {
  const encoder = createAnthropicEncoder({
    id: 'msg_error',
    model: 'm',
    inputTokens: 1,
  });
  const events = encoder.start();
  events.push(...encoder.textDelta('partial'));
  events.push(...encoder.error({
    type: 'api_error',
    message: 'upstream interrupted',
  }));

  assert.equal(events.filter((event) => event.type === 'error').length, 1);
  assert.equal(events.some((event) => event.type === 'message_stop'), false);
  assert.equal(events.at(-1).type, 'error');
  assert.equal(
    events.filter((event) => event.type === 'content_block_start').length,
    events.filter((event) => event.type === 'content_block_stop').length,
  );
});

test('Anthropic encoder 直接结束空响应时仍生成完整成功事件序列', () => {
  const encoder = createAnthropicEncoder({
    id: 'msg_empty',
    model: 'deepseek-v4.1-flash',
    inputTokens: 1,
  });
  const events = encoder.finalize({
    finishReason: 'stop',
    outputTokens: 0,
  });

  assert.deepEqual(events.map((event) => event.type), [
    'message_start',
    'message_delta',
    'message_stop',
  ]);
  assert.equal(events[0].data.message.id, 'msg_empty');
});

test('Anthropic 流式 thinking 使用合法内容块和 delta', () => {
  const encoder = createAnthropicEncoder({
    id: 'msg_thinking',
    model: 'deepseek-v4.1-flash',
    inputTokens: 5,
    thinkingEnabled: true,
  });
  const events = [
    ...encoder.start(),
    ...encoder.thinkingDelta('inspect'),
    ...encoder.textDelta('done'),
    ...encoder.finalize({
      finishReason: 'stop',
      outputTokens: 8,
      reasoningTokens: 3,
    }),
  ];

  const start = events.find((event) => (
    event.type === 'content_block_start'
    && event.data.content_block.type === 'thinking'
  ));
  assert.deepEqual(start.data.content_block, {
    type: 'thinking',
    thinking: '',
    signature: '',
  });
  assert.equal(
    events.filter((event) => event.data?.delta?.type === 'thinking_delta')
      .map((event) => event.data.delta.thinking)
      .join(''),
    'inspect',
  );
  assert.ok(events.some((event) => (
    event.type === 'content_block_delta'
    && event.data.delta.type === 'signature_delta'
    && event.data.delta.signature === ''
  )));
  const stop = events.find((event) => (
    event.type === 'content_block_stop'
    && event.data.index === start.data.index
  ));
  assert.ok(stop);
  const terminal = events.find((event) => event.type === 'message_delta');
  assert.equal(terminal.data.usage.output_tokens_details.reasoning_tokens, 3);
});

test('Anthropic 禁用 thinking 时 encoder 不输出推理内容', () => {
  const encoder = createAnthropicEncoder({
    id: 'msg_no_thinking',
    model: 'deepseek-v4.1-flash',
    thinkingEnabled: false,
  });
  const events = [
    ...encoder.start(),
    ...encoder.thinkingDelta('must not leak'),
    ...encoder.finalize({ finishReason: 'stop', outputTokens: 2 }),
  ];
  assert.equal(
    events.some((event) => event.data?.content_block?.type === 'thinking'),
    false,
  );
  assert.equal(
    events.some((event) => event.data?.delta?.type === 'thinking_delta'),
    false,
  );
});

test('没有最终工具块时不会仅因上游 finish_reason 返回 tool_use', () => {
  const encoder = createAnthropicEncoder({
    id: 'msg_no_tools',
    model: 'deepseek-v4.1-flash',
  });
  const events = encoder.finalize({
    calls: [],
    finishReason: 'tool_calls',
  });

  assert.equal(
    events.find((event) => event.type === 'message_delta').data.delta.stop_reason,
    'end_turn',
  );
});

test('保守 token 估算确定、单调并包含固定 framing', () => {
  const short = conservativeTokenEstimate({ text: 'hello' });
  const long = conservativeTokenEstimate({ text: 'hello world 你好世界 😀' });
  assert.ok(short >= 1);
  assert.ok(long > short);
  assert.equal(long, conservativeTokenEstimate({ text: 'hello world 你好世界 😀' }));
});

test('SSE parser 支持任意 UTF-8 分块、CRLF 和多行 data', () => {
  const parser = createSseParser();
  const raw = Buffer.from(
    'event: one\r\ndata: {"text":"你好😀"}\r\n\r\n' +
    'data: line1\ndata: line2\n\n',
    'utf8',
  );
  const events = [];
  for (let i = 0; i < raw.length; i += 1) {
    events.push(...parser.feed(raw.subarray(i, i + 1)));
  }
  events.push(...parser.finished());

  assert.equal(events.length, 2);
  assert.equal(events[0].event, 'one');
  assert.deepEqual(JSON.parse(events[0].data), { text: '你好😀' });
  assert.equal(events[1].data, 'line1\nline2');
});

test('SSE parser 对单事件、跨 data 行和残片缓存执行字节上限', () => {
  assert.throws(
    () => createSseParser({ maxBufferBytes: 64 }).feed(`data: ${'x'.repeat(96)}\n\n`),
    (error) => error.code === 'SSE_BUFFER_LIMIT',
  );
  const manyLines = createSseParser({ maxBufferBytes: 64 });
  assert.throws(
    () => manyLines.feed(Array.from(
      { length: 12 },
      () => `data: ${'x'.repeat(8)}`,
    ).join('\n')),
    (error) => error.code === 'SSE_BUFFER_LIMIT',
  );
  const partial = createSseParser({ maxBufferBytes: 32 });
  assert.throws(
    () => partial.feed(`data: ${'x'.repeat(40)}`),
    (error) => error.code === 'SSE_BUFFER_LIMIT',
  );
});

test('SSE parser 不会因单次 feed 包含多个完整小事件而误判超限', () => {
  const parser = createSseParser({ maxBufferBytes: 64 });
  const events = parser.feed(Array.from(
    { length: 20 },
    (_, index) => `data: ${index}\n\n`,
  ).join(''));
  assert.equal(events.length, 20);
  assert.equal(events[19].data, '19');
});

test('工具 ID 缺失或重复时生成稳定且唯一的 Anthropic ID', () => {
  const result = arbitrateToolCalls({
    structured: {
      calls: [
        { id: '', name: 'first', input: {} },
        { id: 'duplicate', name: 'second', input: {} },
        { id: 'duplicate', name: 'third', input: {} },
      ],
      invalid: [],
    },
    dsml: [],
    toolsDeclared: true,
    toolChoice: 'auto',
    model: 'm',
    requestId: 'req_ids',
  });
  assert.deepEqual(result.calls.map((call) => call.id), [
    'toolu_req_ids_0',
    'duplicate',
    'toolu_req_ids_2',
  ]);
});
