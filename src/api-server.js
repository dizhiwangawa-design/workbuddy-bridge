import { randomUUID } from 'node:crypto';
import { runWithTraceContext, setTraceSummary, summarizeTraceBody } from './trace-context.js';
import {
  createApiKey,
  deleteApiKey,
  publicApiSettings,
  updateApiSettings,
  getApiSettings,
  resolveApiKey,
  resetApiKey,
} from './api-settings.js';
import { ApiError, sendApiError } from './api-errors.js';
import { createAnthropicRuntime, createOpenAIRuntime } from './api-runtime.js';
import { createResponsesRuntime } from './api-responses.js';
import { createReasoningCatalogue } from './reasoning-catalogue.js';
import { createResponsesStore } from './responses-store.js';
import { createUpstreamClient } from './upstream-client.js';

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const rejectOnce = (error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        rejectOnce(new ApiError(413, '请求体过大', {
          code: 'request_too_large',
        }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        settled = true;
        resolve({});
        return;
      }
      try {
        const body = JSON.parse(raw);
        settled = true;
        resolve(body);
      } catch {
        rejectOnce(new ApiError(400, '请求体不是合法 JSON', {
          code: 'invalid_json',
        }));
      }
    });
    req.on('error', rejectOnce);
  });
}

function readClientKey(req) {
  const authorization = String(req.headers.authorization || '').trim();
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || String(req.headers['x-api-key'] || '').trim();
}

function isLoopbackAddress(address) {
  const value = String(address || '').toLowerCase();
  return value === '::1'
    || value === '127.0.0.1'
    || value.startsWith('127.')
    || value.startsWith('::ffff:127.');
}

export function clientKeyRequired(request, config) {
  if (config.requireApiKey) return true;
  if (!config.remoteRequireKey) return false;
  if (config.trustProxy) return true;
  const address = request?.remoteAddress
    || request?.socket?.remoteAddress
    || request?.connection?.remoteAddress;
  return !isLoopbackAddress(address);
}

function protocolFor(pathname) {
  return pathname === '/v1/messages' || pathname.startsWith('/v1/messages/')
    ? 'anthropic'
    : 'openai';
}

function routeFor(pathname) {
  if (pathname === '/v1/responses' || pathname === '/v1/responses/') {
    return { method: 'POST', operation: 'openai.responses' };
  }
  if (/^\/v1\/responses\/[^/]+$/.test(pathname)) {
    return { method: 'GET', operation: 'openai.response' };
  }
  if (pathname === '/v1/chat/completions') {
    return { method: 'POST', operation: 'openai.chat' };
  }
  if (pathname === '/v1/models') {
    return { method: 'GET', operation: 'openai.models' };
  }
  if (/^\/v1\/models\/[^/]+$/.test(pathname)) {
    return { method: 'GET', operation: 'openai.model' };
  }
  if (pathname === '/v1/messages') {
    return { method: 'POST', operation: 'anthropic.messages' };
  }
  if (pathname === '/v1/messages/count_tokens') {
    return { method: 'POST', operation: 'anthropic.count_tokens' };
  }
  return null;
}

export async function handleApiRequest({ req, res, url, deps = {} }) {
  return runWithTraceContext(req.headers['x-wb-trace'] || randomUUID(), () => handleApiRequestInner({ req, res, url, deps }));
}

async function handleApiRequestInner({ req, res, url, deps }) {
  const pathname = url.pathname;
  const protocol = protocolFor(pathname);
  if (pathname === '/v1/responses' || pathname === '/v1/responses/') {
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (upgrade === 'websocket') {
      return false;
    }
  }

  try {
    const config = getApiSettings();
    if (!config.enabled) {
      sendApiError(res, new ApiError(404, 'API compatibility is disabled', {
        code: 'api_disabled',
      }), protocol);
      return true;
    }

    const protocolEnabled = protocol === 'anthropic' ? config.anthropic : config.openai;
    if (!protocolEnabled) {
      sendApiError(res, new ApiError(404, 'protocol is disabled', {
        code: 'protocol_disabled',
      }), protocol);
      return true;
    }

    const clientKey = resolveApiKey(readClientKey(req));
    if (clientKeyRequired(req, config) && !clientKey) {
      sendApiError(res, new ApiError(401, 'invalid API key', {
        type: 'authentication_error',
        code: 'invalid_api_key',
      }), protocol);
      return true;
    }

    const route = routeFor(pathname);
    if (!route) {
      sendApiError(res, new ApiError(404, 'API route not found', {
        code: 'not_found',
      }), protocol);
      return true;
    }

    if (req.method !== route.method) {
      sendApiError(res, new ApiError(405, 'method not allowed', {
        code: 'method_not_allowed',
      }), protocol);
      return true;
    }

    if (route.operation === 'anthropic.count_tokens') {
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      const runtime = getApiServices(deps).anthropicRuntime;
      runtime.countTokens({ res, body, config });
      return true;
    }

    if (route.operation === 'anthropic.messages') {
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      const runtime = getApiServices(deps).anthropicRuntime;
      await runtime.messages({ req, res, body, config, clientKey });
      return true;
    }

    const services = getApiServices(deps);
    const responses = services.responsesRuntime;
    const runtime = services.openaiRuntime;
    if (route.operation === 'openai.responses') {
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      await responses.create({ req, res, body, config, clientKey });
      return true;
    }
    if (route.operation === 'openai.response') {
      sendJson(res, 200, await responses.retrieve({
        id: decodeURIComponent(pathname.slice('/v1/responses/'.length)),
        config,
      }));
      return true;
    }
    if (route.operation === 'openai.chat') {
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      await runtime.chat({ req, res, body, config, clientKey });
      return true;
    }
    if (route.operation === 'openai.models') {
      await runtime.models({
        req,
        res,
        config,
        refresh: url.searchParams.get('refresh') === 'true',
      });
      return true;
    }
    if (route.operation === 'openai.model') {
      await runtime.model({
        req,
        res,
        config,
        id: pathname.slice('/v1/models/'.length),
        refresh: url.searchParams.get('refresh') === 'true',
      });
      return true;
    }

    throw new ApiError(501, 'API route is not implemented yet', {
      type: 'api_error',
      code: 'not_implemented',
    });
  } catch (error) {
    sendApiError(
      res,
      error instanceof ApiError
        ? error
        : new ApiError(500, 'internal error', { type: 'api_error', code: 'internal_error' }),
      protocol,
    );
    return true;
  }
}

const apiServices = new WeakMap();

function getApiServices(deps) {
  if (apiServices.has(deps)) return apiServices.get(deps);

  const upstreamClient = deps.upstreamClient || createUpstreamClient();
  const reasoningCatalogue = deps.reasoningCatalogue || createReasoningCatalogue({
    endpoint: upstreamClient.endpoint,
    load: ({ credentials }) => upstreamClient.models(credentials),
  });
  const responsesRuntime = deps.responsesRuntime || createResponsesRuntime({
    ...deps,
    upstreamClient,
    reasoningCatalogue,
  });
  const cancelPersistence = deps.cancelPersistence || responsesRuntime.store;
  const services = {
    upstreamClient,
    reasoningCatalogue,
    responsesRuntime,
    openaiRuntime: deps.openaiRuntime || createOpenAIRuntime({
      ...deps,
      upstreamClient,
      reasoningCatalogue,
      cancelPersistence,
    }),
    anthropicRuntime: deps.anthropicRuntime || deps.runtime || createAnthropicRuntime({
      ...deps,
      upstreamClient,
      reasoningCatalogue,
      cancelPersistence,
    }),
  };
  apiServices.set(deps, services);
  return services;
}

function getResponsesRuntime(deps) {
  return getApiServices(deps).responsesRuntime;
}

export function createApiAuthCheck(deps = {}) {
  return function check(req) {
    const config = getApiSettings();
    if (!config.enabled) return { ok: false, status: 404, code: 'api_disabled', message: 'API compatibility is disabled' };
    if (!config.openai) return { ok: false, status: 404, code: 'protocol_disabled', message: 'OpenAI protocol is disabled' };
    const clientKey = resolveApiKey(readClientKey(req));
    if (clientKeyRequired(req, config) && !clientKey) {
      return { ok: false, status: 401, code: 'invalid_api_key', message: 'invalid API key' };
    }
    return { ok: true, config, clientKey, responses: getResponsesRuntime(deps) };
  };
}

function connectionProbeResult(protocol, startedAt, result = {}, error = null) {
  const account = result?.account || error?.account || null;
  return {
    ok: Boolean(result?.ok) && !error,
    protocol,
    account,
    durationMs: Math.max(0, Number(result?.durationMs) || Date.now() - startedAt),
    code: error?.code || result?.code || (error ? 'INTERNAL_ERROR' : 'OK'),
  };
}

/** Run a minimal protocol probe through the same direct upstream runtime.
 * The caller only receives an operational summary; prompts and credentials
 * stay inside this function. */
export async function probeApiConnection({ protocol, config, runtime, now = Date.now }) {
  const startedAt = now();
  try {
    const body = protocol === 'anthropic'
      ? {
          prompt: 'Call the probe_echo tool with value 7, then confirm the tool result.',
          stream: false,
          toolProbe: true,
        }
      : { prompt: 'Reply with exactly: ok', stream: false };
    setTraceSummary(summarizeTraceBody({ messages: [{ role: 'user', content: body.prompt }], tools: body.toolProbe ? [{ name: 'tool_roundtrip' }] : undefined, stream: false }));
    const result = await runtime.chat({ body, config });
    return connectionProbeResult(protocol, startedAt, result);
  } catch (error) {
    return connectionProbeResult(protocol, startedAt, {},
      Object.assign({}, error, {
        code: error?.code || 'UPSTREAM_ERROR',
        account: error?.account || null,
      }));
  }
}

function probeAccountName(result = {}, error = null) {
  return result?.account || error?.account || null;
}

function probeFailure(error) {
  return Object.assign({}, error, {
    code: error?.code || 'UPSTREAM_ERROR',
    account: probeAccountName({}, error),
  });
}

async function probeOpenAIThroughRuntime(config) {
  const runtime = createOpenAIRuntime({
    cancelPersistence: createResponsesStore(),
  });
  const res = createProbeResponse();
  try {
    setTraceSummary(summarizeTraceBody({ model: config.defaultModel || 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'Reply with exactly: ok' }], max_tokens: 16, stream: false }));
    const result = await runtime.chatWithCancellation({
      req: createProbeRequest(),
      res,
      body: {
        model: config.defaultModel || 'deepseek-v4.1-flash',
        stream: false,
        messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
      },
      config,
    });
    if (result.ok) {
      return {
        ok: true,
        account: result.account || probeAccountName(result),
        durationMs: result.durationMs,
        code: 'OK',
      };
    }
    throw probeFailure(result.error || new Error('OpenAI probe failed'));
  } finally {
    res.destroy?.();
  }
}

async function probeAnthropicThroughRuntime(config) {
  const runtime = createAnthropicRuntime({
    cancelPersistence: createResponsesStore(),
  });
  const result = await runtime.probeTool(config);
  return {
    ok: true,
    account: result.account || probeAccountName(result),
    durationMs: result.durationMs,
    code: 'OK',
  };
}

function createProbeRequest() {
  return {
    headers: {},
    on() {},
    once() {},
    off() {},
  };
}

function createProbeResponse() {
  return {
    headersSent: false,
    writable: true,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    on() {},
    off() {},
    once() {},
    writeHead(status) {
      this.headersSent = true;
      this.statusCode = status;
      return this;
    },
    flushHeaders() {},
    write() {
      return true;
    },
    end() {
      this.writableEnded = true;
      this.destroyed = true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

export async function handleApiSettingsApi(req, res, url) {
  const pathname = url.pathname;
  try {
    if (pathname === '/api/api-compat') {
      if (req.method === 'GET') {
        sendJson(res, 200, publicApiSettings());
        return true;
      }
      if (req.method === 'PATCH') {
        updateApiSettings(await readBody(req));
        sendJson(res, 200, publicApiSettings());
        return true;
      }
      sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return true;
    }

    if (pathname === '/api/api-compat/test') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return true;
      }
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      if (!['openai', 'anthropic'].includes(body.protocol)) {
        sendJson(res, 400, { ok: false, error: 'protocol must be openai or anthropic' });
        return true;
      }
      const config = getApiSettings();
      const result = await probeApiConnection({
        protocol: body.protocol,
        config,
        runtime: {
          async chat({ body: probeBody, config: probeConfig }) {
            if (probeBody.toolProbe) {
              return probeAnthropicThroughRuntime(probeConfig);
            }
            return probeOpenAIThroughRuntime(probeConfig);
          },
        },
      });
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/api/api-compat/keys') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return true;
      }
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      sendJson(res, 200, { ok: true, ...createApiKey(body.name) });
      return true;
    }

    if (pathname === '/api/api-compat/keys/reset') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return true;
      }
      const body = await readBody(req);
      setTraceSummary(summarizeTraceBody(body));
      sendJson(res, 200, { ok: true, ...resetApiKey(body.name) });
      return true;
    }

    const keyMatch = pathname.match(/^\/api\/api-compat\/keys\/([^/]+)$/);
    if (keyMatch) {
      if (req.method !== 'DELETE') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return true;
      }
      const deleted = deleteApiKey(decodeURIComponent(keyMatch[1]));
      sendJson(res, 200, { ok: true, deleted });
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
    return true;
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message });
    return true;
  }
}
