#!/usr/bin/env node
/**
 * 真机上游诱发复现：「推一步断一步」的停摆率测量。
 *
 * 与 test/api/premature-stop-repro.test.mjs 的分工：
 *   - 那边用伪上游做 100% 确定性的协议层回归（CI 用，不花额度）；
 *   - 这边拿**真实会话**做请求基线，打真实 WorkBuddy 上游，统计停摆率，
 *     用来验证「修复对真实上游到底有没有效」。两边都必要：前者防回归，
 *     后者防「单测全绿但真机照样断」。
 *
 * 关键前提（实测得出，别用短上下文测）：干净短上下文下模型几乎总会调工具，
 * 复现不到停摆。必须带上真实 Agent 体积：几十个 tools + 数万 token 历史。
 *
 * 用法：
 *   node test/live/premature-stop-live.mjs --session <session.v4.jsonl.zstd> [--runs 20]
 *   node test/live/premature-stop-live.mjs --self-test    # 不花额度，只看基线构造
 *
 * 两种会话源都支持（自动识别）：
 *   - DSH：  ~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd（多帧 zstd）
 *   - codex：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl（明文 jsonl）
 * 实测体积：DSH 约 80 KB / 2.7 万 token；codex 约 160 KB / 5.3 万 token。
 *
 * 关于 tools 数量：脚本只能提取会话里**真实用过**的工具名。本机实测
 * DSH 会话只出现过 run_code（DSH 走 PTC 内联工具，不声明 OpenAI tool schema），
 * codex 会话只出现过 exec_command / write_stdin。所以基线里 tools 通常只有 1-3 个，
 * 远少于「几十个 tools」的理想复现条件——脚本会打警告但仍然诚实报告实际值，
 * 不伪造 schema 充数。要更高复现率，需要手工补一份真实 Agent 的完整 tools 清单。
 *
 * 环境变量：
 *   WB_LIVE_BASE_URL   默认 http://127.0.0.1:7667/v1（本地 bridge）
 *   WB_LIVE_API_KEY    需要鉴权时填
 *   WB_LIVE_MODEL      默认 deepseek-v4.1-flash
 *   WB_LIVE_RUNS       默认 20
 *   WB_LIVE_OUT        结果落盘目录，默认 .wbperf/premature-stop-<ts>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * 解 DSH 的多帧 zstd：每一帧独立压缩、首尾相接，-dc 只能解第一帧。
 * 按魔数切帧，逐帧解压再拼接。
 */
export function decodeMultiFrameZstd(file) {
  const raw = fs.readFileSync(file);
  const starts = [];
  let cursor = 0;
  while (true) {
    const at = raw.indexOf(ZSTD_MAGIC, cursor);
    if (at < 0) break;
    starts.push(at);
    cursor = at + ZSTD_MAGIC.length;
  }
  if (!starts.length) {
    // codex 的 rollout 是未压缩的 .jsonl 明文；DSH 的是多帧 zstd。
    // 两种都吃，调用方不用关心来的是哪个。
    const text = raw.toString('utf8');
    if (text.trimStart().startsWith('{')) return text;
    throw new Error(`既不是 zstd 也不是 jsonl：${file}`);
  }
  const parts = [];
  for (let index = 0; index < starts.length; index += 1) {
    const begin = starts[index];
    const end = index + 1 < starts.length ? starts[index + 1] : raw.length;
    const frame = raw.subarray(begin, end);
    const tmp = path.join(os.tmpdir(), `wb-frame-${process.pid}-${index}.zst`);
    fs.writeFileSync(tmp, frame);
    try {
      parts.push(execFileSync('zstd', ['-dc', tmp], {
        encoding: 'utf8',
        maxBuffer: 512 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }));
    } catch {
      // 单帧解不开就跳过，不因为一帧坏掉丢掉整份基线。
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  return parts.join('');
}

/**
 * 从会话记录里抽出工具集与消息历史，构造一个真实体积的请求。
 *
 * DSH 的记录形态（实测，别照 OpenAI 猜）：
 *   assistant/message 的 content 是 [{type:'text'},{type:'reasoning'},{type:'tool-call', id, name, arguments}]
 *   工具**没有** inputSchema 字段，所以 schema 只能按名字合成一个宽松的 object。
 *   tool/result 记录里带的是 data.message（role:'tool' 那条）。
 */
export function buildBaseline(records) {
  const tools = [];
  const seenTool = new Set();
  const messages = [];

  // 1) 工具集：从 tool-call 块里收名字，按出现频次排序取前 N 个。
  const toolCount = new Map();
  for (const record of records) {
    const content = record?.data?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== 'tool-call' && block?.type !== 'tool_use') continue;
      const name = String(block.name || block.toolName || '').trim();
      if (!name) continue;
      toolCount.set(name, (toolCount.get(name) || 0) + 1);
    }
  }
  const ranked = [...toolCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 64);
  for (const [name] of ranked) {
    if (seenTool.has(name)) continue;
    seenTool.add(name);
    tools.push({
      type: 'function',
      function: {
        name,
        description: `Tool ${name}`,
        parameters: { type: 'object', properties: {} },
      },
    });
  }

  // 2) 消息历史：assistant 的 tool-call 与随后的 tool 结果必须配对，
  //    否则上游会因为「tool_call_id 没有对应的调用」直接 400。
  const ordered = records
    .filter((record) => ['assistant/message', 'user/message', 'tool/result'].includes(record?.type || ''))
    .sort((a, b) => (a.seq || 0) - (b.seq || 0));

  const pending = [];
  for (const record of ordered) {
    const type = record?.type || '';
    const message = record?.data?.message;
    if (!message) continue;
    const blocks = Array.isArray(message.content) ? message.content : [];

    if (type === 'assistant/message') {
      const text = blocks
        .filter((block) => block?.type === 'text' || block?.type === 'reasoning')
        .map((block) => String(block.text || ''))
        .join('\n')
        .trim();
      const calls = blocks
        .filter((block) => block?.type === 'tool-call' || block?.type === 'tool_use')
        .map((block, index) => ({
          id: String(block.id || `call_${record.seq || 0}_${index}`),
          type: 'function',
          function: {
            name: String(block.name || 'tool'),
            arguments: typeof block.arguments === 'string'
              ? block.arguments
              : JSON.stringify(block.arguments ?? {}),
          },
        }))
        .filter((call) => call.function.name && call.function.name !== 'tool');
      if (!text && !calls.length) continue;
      const entry = { role: 'assistant', content: text };
      if (calls.length) {
        entry.tool_calls = calls;
        pending.push(...calls.map((call) => call.id));
      }
      messages.push(entry);
      continue;
    }

    if (type === 'user/message') {
      const text = blocks
        .filter((block) => block?.type === 'text')
        .map((block) => String(block.text || ''))
        .join('\n')
        .trim();
      if (!text) continue;
      messages.push({ role: 'user', content: text });
      continue;
    }

    if (type === 'tool/result') {
      // codex 的记录带显式 callId（function_call_output.call_id），优先用它，
      // 比按顺序 shift 更可靠——顺序配对在会话被裁剪过时会错位。
      const explicit = String(message.callId || message.call_id || '').trim();
      let callId = explicit;
      if (callId) {
        const at = pending.indexOf(callId);
        if (at >= 0) pending.splice(at, 1);
      } else {
        callId = pending.shift();
      }
      if (!callId) continue;
      const output = blocks
        .filter((block) => block?.type === 'text' || block?.type === 'tool-result')
        .map((block) => String(block.text || block.output || ''))
        .join('\n')
        .trim();
      messages.push({
        role: 'tool',
        tool_call_id: callId,
        content: output || '(empty)',
      });
    }
  }

  return { tools, messages, toolCount: toolCount.size };
}

/**
 * codex 会话（~/.codex/sessions 下的 rollout-*.jsonl）→ DSH 记录形态的适配器。
 *
 * codex 的记录是 {type:'response_item', payload:{...}}，实测 payload 只有四型：
 *   message(role=developer|user|assistant, content[{type:'input_text'|'output_text', text}])
 *   reasoning(summary[{type:'summary_text', text}])
 *   function_call(id, name, arguments)  ← id 与下一型的 call_id 配对
 *   function_call_output(call_id, output)
 * 这里把它翻译成 buildBaseline 认得的 {type:'assistant/message'|'user/message'|'tool/result'}。
 * 好处是同一个 buildBaseline 能同时吃两种会话，不用写两份配对逻辑。
 */
export function adaptCodexRecords(records) {
  const out = [];
  let seq = 0;
  for (const record of records) {
    if (record?.type !== 'response_item') continue;
    const payload = record.payload || {};
    seq += 1;

    if (payload.type === 'message') {
      const text = (payload.content || [])
        .map((part) => String(part?.text || ''))
        .join('\n')
        .trim();
      if (!text) continue;
      // developer 提示词也是真实上下文的一部分，保留能显著抬高复现率。
      const role = payload.role === 'assistant' ? 'assistant/message' : 'user/message';
      out.push({
        type: role,
        seq,
        data: { message: { role: payload.role, content: [{ type: 'text', text }] } },
      });
      continue;
    }

    if (payload.type === 'reasoning') {
      const text = (payload.summary || [])
        .map((part) => String(part?.text || ''))
        .join('\n')
        .trim();
      if (!text) continue;
      out.push({
        type: 'assistant/message',
        seq,
        data: { message: { role: 'assistant', content: [{ type: 'reasoning', text }] } },
      });
      continue;
    }

    if (payload.type === 'function_call') {
      out.push({
        type: 'assistant/message',
        seq,
        data: {
          message: {
            role: 'assistant',
            content: [{
              type: 'tool-call',
              id: payload.id,
              name: payload.name,
              arguments: payload.arguments,
            }],
          },
        },
      });
      continue;
    }

    if (payload.type === 'function_call_output') {
      out.push({
        type: 'tool/result',
        seq,
        data: {
          message: {
            role: 'tool',
            callId: payload.call_id,
            content: [{ type: 'text', text: String(payload.output || '') }],
          },
        },
      });
    }
  }
  return out;
}

/** 会话记录是 DSH 形态还是 codex 形态？看顶层 type 就够。 */
export function detectSessionKind(records) {
  for (const record of records) {
    const type = record?.type || '';
    if (type === 'response_item') return 'codex';
    if (type.endsWith('/message') || type === 'tool/result') return 'dsh';
  }
  return 'unknown';
}

/** 在历史末尾注入「吸引子样本」：模型自己示范过「说一句就停」。 */
export function injectAttractors(messages) {
  const out = messages.slice(-40);
  out.push({
    role: 'assistant',
    content: '发现问题，我先确认 JS 原始实现是否带着该值。',
  });
  out.push({ role: 'user', content: 'continue' });
  out.push({ role: 'assistant', content: '我再查一下相关配置文件确认字段名。' });
  out.push({ role: 'user', content: '继续' });
  out.push({ role: 'user', content: '继续核对 frame score 在 JS 侧的实现。' });
  return out;
}

function parseArgs(argv) {
  const args = { runs: Number(process.env.WB_LIVE_RUNS) || 20, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--self-test') args.selfTest = true;
    else if (argv[i] === '--session') args.session = argv[++i];
    else if (argv[i] === '--runs') args.runs = Number(argv[++i]) || args.runs;
  }
  return args;
}

/** 单次请求：只看「这一轮有没有工具调用」。 */
async function probeOnce(baseUrl, apiKey, body) {
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  let toolCalls = 0;
  let text = '';
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((item) => item.startsWith('data: '));
    if (!line) continue;
    const payload = line.slice(6);
    if (payload === '[DONE]') continue;
    let frame;
    try { frame = JSON.parse(payload); } catch { continue; }
    const delta = frame.choices?.[0]?.delta;
    if (!delta) continue;
    if (Array.isArray(delta.tool_calls)) toolCalls += delta.tool_calls.length;
    if (typeof delta.content === 'string') text += delta.content;
  }
  if (!toolCalls) {
    try {
      const json = JSON.parse(raw);
      toolCalls = (json.choices?.[0]?.message?.tool_calls || []).length;
      text = json.choices?.[0]?.message?.content || text;
    } catch { /* 流式响应本来就不是完整 JSON */ }
  }
  return { status: response.status, toolCalls, text, raw };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.session) {
    console.error('用法：node test/live/premature-stop-live.mjs --session <session.v4.jsonl.zstd> [--runs 20]');
    console.error('      node test/live/premature-stop-live.mjs --self-test --session <...>');
    process.exit(2);
  }

  console.log(`解会话：${args.session}`);
  const text = decodeMultiFrameZstd(args.session);
  const records = text.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  console.log(`记录数：${records.length}`);

  // 两种会话原样都能吃：codex 的记录先翻译成 DSH 形态，配对逻辑只写一份。
  const kind = detectSessionKind(records);
  const normalized = kind === 'codex' ? adaptCodexRecords(records) : records;
  console.log(`会话类型：${kind}（归一化后 ${normalized.length} 条）`);

  const baseline = buildBaseline(normalized);
  const messages = injectAttractors(baseline.messages);
  const body = {
    model: process.env.WB_LIVE_MODEL || 'deepseek-v4.1-flash',
    tools: baseline.tools,
    messages,
    stream: true,
    reasoning_effort: 'max',
  };
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  console.log(`基线：tools=${baseline.tools.length} messages=${messages.length} bytes=${bytes} (~${Math.round(bytes / 3)} token)`);

  if (args.selfTest) {
    console.log('self-test：只构造基线，不发请求（不花额度）');
    const outDir = path.join('.wbperf', `premature-stop-selftest-${Date.now()}`);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'baseline.json'), JSON.stringify(body, null, 2));
    console.log(`已写出 ${outDir}/baseline.json`);
    if (baseline.tools.length < 10) {
      console.warn('警告：tools 少于 10 个，基线体积不足，真机复现率会显著偏低');
    }
    return;
  }

  const baseUrl = (process.env.WB_LIVE_BASE_URL || 'http://127.0.0.1:7667/v1').replace(/\/$/, '');
  const apiKey = process.env.WB_LIVE_API_KEY || '';
  const outDir = process.env.WB_LIVE_OUT || path.join('.wbperf', `premature-stop-${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });
  console.log(`目标：${baseUrl}  次数：${args.runs}  落盘：${outDir}`);

  let cut = 0;
  for (let index = 1; index <= args.runs; index += 1) {
    const result = await probeOnce(baseUrl, apiKey, body);
    const stopped = result.toolCalls === 0;
    if (stopped) cut += 1;
    fs.writeFileSync(path.join(outDir, `run-${String(index).padStart(2, '0')}.txt`), result.raw);
    console.log(
      `#${String(index).padStart(2, '0')} status=${result.status} `
      + `toolCalls=${result.toolCalls} ${stopped ? '停摆' : '正常'} `
      + `text=${JSON.stringify(result.text.slice(0, 60))}`,
    );
  }

  const rate = args.runs ? cut / args.runs : 0;
  const summary = {
    runs: args.runs,
    stoppedTurns: cut,
    stopRate: Number(rate.toFixed(3)),
    tools: baseline.tools.length,
    messages: messages.length,
    requestBytes: bytes,
    baseUrl,
    model: body.model,
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('');
  console.log(`停摆率：${cut}/${args.runs} = ${(rate * 100).toFixed(1)}%`);
  console.log(`汇总：${outDir}/summary.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error?.stack || error?.message || String(error));
    process.exit(1);
  });
}
