/**
 * Free Antigravity CLI - Local Proxy Server.
 * Routes requests to Google, OpenAI, Anthropic, Ollama, and custom providers.
 * Intercepts model lists to inject user-defined custom models.
 */
import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { log, describeHeaders, describeTarget } from './logger';

// --- Types ---

interface GeminiRequestBody {
  model?: string;
  modelId?: string;
  model_id?: string;
  request?: GeminiRequestBody;
  systemInstruction?: { parts: { text?: string }[] };
  contents?: {
    parts?: { text?: string; functionCall?: unknown; functionResponse?: unknown; thought?: boolean }[];
    role?: string;
  }[];
  tools?: unknown[];
  generationConfig?: { temperature?: number; maxOutputTokens?: number };
}

// --- State ---

let server: http.Server | null = null;
let proxyPort = 0;

import { modelToolCallIds, modelReasoningContent, activeStreamContexts, translatedToolCalls, stateTimestamps, touchStateTimestamp, startCleanupInterval } from './proxy/shared';
import { detectModelCapabilities } from './proxy/modelUtils';
import * as registry from './proxy/registry';
import { applyAnthropicPromptCaching } from './proxy/translators/anthropic';
import { validateCustomModel } from './schemaValidator';
import { isLocalClientRequest, isSafeRequestTarget } from './proxy/requestGuard';
import { getModelsPath } from './paths';
import { loadModels } from './config';
import { CustomModel, generateModelPlaceholderId, toSlug } from './proxy/modelIdentity';
import { detectSubagent, resolveBackgroundRequest, loadAgentModelMap } from './proxy/backgroundRouting';
import { applyContextReserve, createStreamUsageTracker, extractResponseUsage } from './proxy/contextReserve';

// Re-exported for existing callers; implementations live in proxy/modelIdentity.ts.
export { generateModelPlaceholderId, toSlug };
export type { CustomModel };

// --- Model Helpers ---

export function getCustomModelsPath(): string {
  return getModelsPath();
}

// --- Model Loading ---

/** Models already reported as unreadable; the models are loaded on every request. */
const reportedUnreadable = new Set<string>();

export function loadCustomModels(): CustomModel[] {
  // Storage, key decryption and upgrades of older key formats live in config.ts.
  const validModels: CustomModel[] = [];
  loadModels().forEach((model, index) => {
    if (model.encrypted) {
      // Never send a placeholder to a provider in place of a key that could not be read.
      if (!reportedUnreadable.has(model.name)) {
        reportedUnreadable.add(model.name);
        log.warn(`[Proxy] Skipping "${model.displayName || model.name}": its saved API key cannot be read. Add the model again with "antigravity custom-models add".`);
      }
      return;
    }
    const validation = validateCustomModel(model) as { valid: boolean; error?: string };
    if (validation.valid) validModels.push(model as CustomModel);
    else log.warn(`[Proxy] Skipping invalid model at index ${index}: ${validation.error}`);
  });
  return validModels;
}

// --- Google Proxy ---

function proxyToGoogle(req: http.IncomingMessage, res: http.ServerResponse, reqBody: Buffer): void {
  const targetUrl = 'https://daily-cloudcode-pa.googleapis.com';
  const parsedUrl = new URL(req.url!, targetUrl);

  const headers: Record<string, string | string[] | undefined> = { ...(req.headers as Record<string, string | string[] | undefined>) };
  headers['host'] = 'daily-cloudcode-pa.googleapis.com';
  delete headers['connection'];
  delete headers['keep-alive'];

  const options: https.RequestOptions = { method: req.method, headers: headers as Record<string, string> };

  const proxyReq = https.request(parsedUrl, options, (proxyRes) => {
    proxyReq.setTimeout(60_000, () => {
      proxyReq.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Google API request timed out' } }));
      }
    });

    res.writeHead(proxyRes.statusCode || 200, proxyRes.headers as Record<string, string>);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', (err) => {
    log.error('[Proxy] Google Forwarding Error:', err);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Proxy forwarding failed: ' + err.message } }));
  });

  if (reqBody) proxyReq.write(reqBody);
  proxyReq.end();
}

// --- Custom Model Request Handler ---

function handleCustomModelRequest(
  res: http.ServerResponse, model: CustomModel, geminiBody: GeminiRequestBody,
  isStream: boolean, retryCount = 0, contextReserve = 0,
): void {
  const MAX_RETRIES = Math.min(Math.max(model.maxRetries ?? 3, 0), 5);
  const REQUEST_TIMEOUT_MS = model.timeout || 120_000;

  const provider = model.provider === 'custom' || model.provider === 'openrouter' ? 'openai' : model.provider;
  const effectiveBody: GeminiRequestBody =
    typeof model.maxOutputTokens === 'number' && model.maxOutputTokens > 0
      ? {
          ...geminiBody,
          generationConfig: {
            ...(geminiBody.generationConfig || {}),
            maxOutputTokens: model.maxOutputTokens,
          },
        }
      : geminiBody;
  const payload = registry.translateRequest(provider, effectiveBody, model.externalModelName);
  const reasoningEffort = typeof model.reasoningEffort === 'string' ? model.reasoningEffort.trim() : '';
  if (reasoningEffort && registry.getProviderFormat(provider) === 'openai') {
    const body = payload as Record<string, unknown>;
    body.reasoning_effort = reasoningEffort;
    if (reasoningEffort.toLowerCase() !== 'none') {
      delete body.temperature;
    }
  }
  const headers = registry.getProviderHeaders(provider, model.apiKey);

  if (isStream && registry.supportsStreaming(provider)) {
    (payload as Record<string, unknown>).stream = true;
    // Only ask OpenAI-compatible streams for usage frames when checkpoint headroom is configured,
    // so backends that reject stream_options are untouched for everyone else.
    if (contextReserve > 0 && registry.getProviderFormat(provider) === 'openai') {
      (payload as Record<string, unknown>).stream_options = { include_usage: true };
    }
  }

  if (provider === 'anthropic') {
    applyAnthropicPromptCaching(payload as Parameters<typeof applyAnthropicPromptCaching>[0]);
  }

  let finalUrlStr = model.apiUrl;
  if (provider === 'google' || provider === 'ollama') {
    const t = registry.getTranslator(provider);
    finalUrlStr = registry.getProviderUrl(finalUrlStr, model.externalModelName, isStream, t);
  } else if (provider === 'openai' || model.provider === 'custom' || model.provider === 'openrouter') {
    const urlLower = finalUrlStr.toLowerCase();
    if (!urlLower.includes('/chat/completions') && !urlLower.includes('/completions')) {
      if (finalUrlStr.endsWith('/v1')) finalUrlStr += '/chat/completions';
      else if (!finalUrlStr.endsWith('/')) finalUrlStr += '/v1/chat/completions';
      else finalUrlStr += 'v1/chat/completions';
    }
  }

  const url = new URL(finalUrlStr);
  const client = url.protocol === 'https:' ? https : http;

  const options: https.RequestOptions = { method: 'POST', headers: headers as Record<string, string> };
  if (model.allowUnauthorized) {
    (options as Record<string, unknown>).rejectUnauthorized = false;
    log.warn(`[Proxy] SSL verification DISABLED for ${model.name}`);
  }

  log.info(`[Proxy] Routing ${model.name} → ${model.provider} (${isStream ? 'stream' : 'non-stream'})${retryCount > 0 ? ` retry ${retryCount}` : ''}`);

  const request = client.request(url, options, (apiRes) => {
    apiRes.on('error', (err) => {
      log.error(`[Proxy] Upstream error for ${model.name}:`, err.message);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Upstream error: ' + err.message } }));
      }
    });

    if (isStream) {
      if (apiRes.statusCode! >= 400) {
        let errorBody = '';
        apiRes.on('data', (chunk: Buffer) => errorBody += chunk.toString());
        apiRes.on('end', () => {
          log.error(`[Proxy] Stream API error (${apiRes.statusCode}): ${errorBody.substring(0, 200)}`);
          if (retryCount < MAX_RETRIES) {
            setTimeout(() => handleCustomModelRequest(res, model, geminiBody, isStream, retryCount + 1, contextReserve), 1000 * (retryCount + 1));
            return;
          }
          res.writeHead(apiRes.statusCode!, { 'Content-Type': 'application/json' });
          res.end(errorBody);
        });
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });

      let buffer = '';
      const usageTracker = contextReserve > 0 ? createStreamUsageTracker(provider) : null;
      // Per-request stream key so overlapping streams don't share one tool-call context.
      const streamKey = `stream_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const tagChunk = (parsed: Record<string, unknown>) => {
        if (parsed && typeof parsed.type === 'string') {
          parsed.message = { ...((parsed.message as Record<string, unknown>) || {}), id: streamKey };
        }
        return parsed;
      };
      apiRes.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf-8');
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data: ')) continue;
          const dataStr = trimmed.substring(6).trim();
          if (dataStr === '[DONE]') continue;
          try {
            const parsed = tagChunk(JSON.parse(dataStr));
            usageTracker?.observe(parsed);
            const mapped = registry.translateStreamChunk(provider, parsed, model.name);
            if (mapped) {
              res.write(`data: ${JSON.stringify({ response: { candidates: [mapped] }, traceId: '', metadata: {} })}\n\n`);
            }
          } catch {
            if (process.env.ANTIGRAVITY_DEBUG === 'true') {
              log.debug('[Proxy] Streaming chunk parse failed (partial chunk - safe to ignore)');
            }
          }
        }
      });

      apiRes.on('end', () => {
        if (buffer.trim().startsWith('data: ')) {
          const dataStr = buffer.trim().substring(6).trim();
          if (dataStr !== '[DONE]') {
            try {
              const parsed = tagChunk(JSON.parse(dataStr));
              usageTracker?.observe(parsed);
              const mapped = registry.translateStreamChunk(provider, parsed, model.name);
              if (mapped) {
                res.write(`data: ${JSON.stringify({ response: { candidates: [mapped] }, traceId: '', metadata: {} })}\n\n`);
              }
            } catch {
              if (process.env.ANTIGRAVITY_DEBUG === 'true') {
                log.debug('[Proxy] Final buffer chunk parse failed (safe to ignore)');
              }
            }
          }
        }
        const finalResponse: Record<string, unknown> = {
          candidates: [{ content: { parts: [], role: 'model' }, finishReason: 'STOP', index: 0 }],
        };
        const streamUsage = usageTracker?.finalize() ?? null;
        if (streamUsage && applyContextReserve(streamUsage, contextReserve)) {
          finalResponse.usageMetadata = streamUsage;
        }
        const finalChunk = { response: finalResponse, traceId: '', metadata: {} };
        res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
        res.end();
      });
    } else {
      let body = '';
      apiRes.on('data', (chunk: Buffer) => (body += chunk));
      apiRes.on('end', () => {
        if (apiRes.statusCode! >= 500 && retryCount < MAX_RETRIES) {
          setTimeout(() => handleCustomModelRequest(res, model, geminiBody, isStream, retryCount + 1, contextReserve), 1000 * Math.pow(2, retryCount));
          return;
        }
        if (apiRes.statusCode === 429 && retryCount < MAX_RETRIES) {
          setTimeout(() => handleCustomModelRequest(res, model, geminiBody, isStream, retryCount + 1, contextReserve), 2000 * Math.pow(2, retryCount));
          return;
        }
        if (apiRes.statusCode! >= 400) {
          res.writeHead(apiRes.statusCode!, { 'Content-Type': 'application/json' });
          res.end(body);
          return;
        }
        try {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          const reasoning = (parsed as { choices?: { message?: { reasoning_content?: string } }[] }).choices?.[0]?.message?.reasoning_content;
          if (reasoning) { modelReasoningContent.set(model.name, reasoning); touchStateTimestamp(stateTimestamps.reasoning, model.name); }

          const providerForResponse = model.provider === 'custom' || model.provider === 'openrouter' ? 'openai' : model.provider;
          const mapped = registry.translateResponse(providerForResponse, parsed, model.name);
          if (contextReserve > 0) {
            const usage = extractResponseUsage(providerForResponse, parsed, mapped);
            if (usage) applyContextReserve(usage, contextReserve);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ response: mapped, traceId: '', metadata: {} }));
        } catch (e) {
          if (retryCount < MAX_RETRIES) {
            setTimeout(() => handleCustomModelRequest(res, model, geminiBody, isStream, retryCount + 1, contextReserve), 1000 * (retryCount + 1));
            return;
          }
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Failed to translate response' } }));
        }
      });
    }
  });

  request.setTimeout(REQUEST_TIMEOUT_MS, () => {
    request.destroy();
    if (retryCount < MAX_RETRIES) {
      setTimeout(() => handleCustomModelRequest(res, model, geminiBody, isStream, retryCount + 1, contextReserve), 1000 * (retryCount + 1));
      return;
    }
    if (!res.headersSent) {
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Request timeout after ${REQUEST_TIMEOUT_MS / 1000}s` } }));
    }
  });

  request.on('error', (err) => {
    log.error('[Proxy] Custom Model Request Error:', err);
    if (retryCount < MAX_RETRIES) {
      setTimeout(() => handleCustomModelRequest(res, model, geminiBody, isStream, retryCount + 1, contextReserve), 1000 * (retryCount + 1));
      return;
    }
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Custom model request failed: ' + err.message } }));
    }
  });

  request.write(JSON.stringify(payload));
  request.end();
}

// --- Main Request Handler ---

// A safety belt against a runaway request only; the real size limit is the
// upstream's. It sits just under Node's string ceiling (about 512 MiB), above
// which the body could no longer be read as text to find its model.
export const MAX_BODY_SIZE = 480 * 1024 * 1024;

// Rounded up, so nothing under a limit ever reads as over it.
function describeSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${Math.ceil(bytes / 1024 / 1024)} MiB`;
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, maxBodySize = MAX_BODY_SIZE): void {
  // Only the local agy CLI is served; no CORS headers are sent, so browsers get nothing.
  if (!isLocalClientRequest(req)) {
    const shown = (value: string | undefined) => (value === undefined ? 'none' : JSON.stringify(value.slice(0, 100)));
    log.info(`[Proxy] Refused ${req.method} request: Host ${shown(req.headers.host)}, Origin ${shown(req.headers.origin)}`);
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'This proxy only serves the local agy CLI.' } }));
    return;
  }

  // Strip binary patch padding
  req.url = (req.url || '/').replace(/\/v1internal\/x+/, '');

  // The upstream hosts are fixed; the request target must not be able to replace them.
  if (!isSafeRequestTarget(req.url)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Invalid request target' } }));
    return;
  }

  // Health check
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
    const memUsage = process.memoryUsage();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', uptime: process.uptime(), port: proxyPort, memory: { rssMB: Math.round(memUsage.rss / 1024 / 1024), heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024) }, timestamp: new Date().toISOString() }));
    return;
  }

  let bodyLength = 0;
  let tooLarge = false;
  const bodyChunks: Buffer[] = [];

  req.on('data', (chunk) => {
    bodyLength += chunk.length;
    if (bodyLength > maxBodySize) {
      if (!tooLarge) {
        tooLarge = true;
        bodyChunks.length = 0;
      }
      return;
    }
    bodyChunks.push(chunk);
  });

  req.on('end', () => {
    if (tooLarge) {
      log.warn(`[Proxy] Refused ${req.method} ${describeTarget(req.url)}: body ${bodyLength} B exceeds ${maxBodySize} B limit`);
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          code: 413,
          status: 'RESOURCE_EXHAUSTED',
          message: `Request body is ${describeSize(bodyLength)}; this proxy forwards at most ${describeSize(maxBodySize)}. Compact the conversation or start a new one.`,
        },
      }));
      return;
    }
    const fullBody = Buffer.concat(bodyChunks);
    // The request's own listeners hold this array until the response ends.
    // Clearing it in place avoids retaining a second copy of the upload while waiting on the model.
    bodyChunks.length = 0;

    log.info(`[Proxy] ${req.method} ${describeTarget(req.url)}`);
    log.info(`[Proxy] Headers: ${describeHeaders(req.headers)}`);

    // 1. Intercept fetchAvailableModels - inject custom models
    if (req.url!.includes('/v1internal:fetchAvailableModels')) {
      log.info('[Proxy] Intercepting fetchAvailableModels');

      const targetUrl = 'https://daily-cloudcode-pa.googleapis.com';
      const fwdHeaders: Record<string, string | string[] | undefined> = { ...(req.headers as Record<string, string | string[] | undefined>) };
      fwdHeaders['host'] = 'daily-cloudcode-pa.googleapis.com';
      delete fwdHeaders['connection'];
      delete fwdHeaders['keep-alive'];
      delete fwdHeaders['accept-encoding'];

      const googleReq = https.request(new URL(req.url!, targetUrl), { method: req.method, headers: fwdHeaders as Record<string, string> }, (googleRes) => {
        googleReq.setTimeout(30_000, () => { googleReq.destroy(); if (!res.headersSent) { res.writeHead(200); res.end(JSON.stringify({ models: {} })); } });

        let googleBody = '';
        googleRes.on('data', (chunk) => (googleBody += chunk));
        googleRes.on('end', () => {
          try {
            const googleJson = JSON.parse(googleBody) as Record<string, unknown>;
            const customModels = loadCustomModels();

            const mergeModels = (target: unknown): unknown => {
              if (Array.isArray(target)) {
                const mapped = customModels.map((m) => {
                  const cap = detectModelCapabilities(m, true);
                  return { name: 'models/' + generateModelPlaceholderId(m), version: '1.0', displayName: m.displayName, description: m.description, inputTokenLimit: cap.maxTokens, outputTokenLimit: m.maxOutputTokens ?? cap.maxOutputTokens, supportedGenerationMethods: ['generateContent', 'countTokens'], temperature: cap.isThinking ? undefined : 0.7, topP: cap.isThinking ? undefined : 0.9, topK: cap.isThinking ? undefined : 40 };
                });
                return [...mapped, ...target];
              } else if (target && typeof target === 'object') {
                const result = { ...(target as Record<string, unknown>) };
                customModels.forEach((m) => {
                  const slug = toSlug(m);
                  const cap = detectModelCapabilities(m, true);
                  (result as Record<string, unknown>)[slug] = { displayName: m.displayName, supportsImages: cap.supportsImages, supportsThinking: cap.isThinking, recommended: true, maxTokens: cap.maxTokens, maxOutputTokens: m.maxOutputTokens ?? cap.maxOutputTokens, tokenizerType: 'LLAMA_WITH_SPECIAL', model: generateModelPlaceholderId(m), apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE' };
                  m._slug = slug;
                });
                return result;
              }
              return target;
            };

            let merged = false;
            if (googleJson.models) { googleJson.models = mergeModels(googleJson.models); merged = true; }
            if (googleJson.availableModels) { googleJson.availableModels = mergeModels(googleJson.availableModels); merged = true; }
            if (googleJson.available_models) { googleJson.available_models = mergeModels(googleJson.available_models); merged = true; }

            if (!merged) {
              const modelsMap: Record<string, unknown> = {};
              customModels.forEach((m) => { const slug = toSlug(m); modelsMap[slug] = { displayName: m.displayName, recommended: true, maxTokens: 1048576, maxOutputTokens: m.maxOutputTokens ?? 4096, tokenizerType: 'LLAMA_WITH_SPECIAL', model: generateModelPlaceholderId(m), apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE' }; m._slug = slug; });
              googleJson.models = modelsMap;
            }

            // Inject custom model slugs into agentModelSorts so they appear in the model selector
            const customSlugs = customModels.map((m) => m._slug).filter(Boolean) as string[];
            if (customSlugs.length > 0) {
              if (!googleJson.agentModelSorts || !Array.isArray(googleJson.agentModelSorts)) {
                googleJson.agentModelSorts = [{ groups: [{ modelIds: customSlugs }] }];
              } else {
                (googleJson.agentModelSorts as { groups?: { modelIds?: string[] }[] }[]).forEach((sort) => {
                  if (sort.groups && Array.isArray(sort.groups)) {
                    sort.groups.forEach((group) => {
                      if (group.modelIds && Array.isArray(group.modelIds)) {
                        customSlugs.forEach((slug) => {
                          if (!group.modelIds!.includes(slug)) {
                            group.modelIds!.push(slug);
                          }
                        });
                      }
                    });
                  }
                });
              }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(googleJson));
          } catch (err) {
            // Google may return binary/protobuf on auth errors. Log cleanly.
            if (googleRes.statusCode && googleRes.statusCode >= 400) {
              log.info(`[Proxy] fetchAvailableModels: Google returned ${googleRes.statusCode}, using custom models only`);
            } else {
              log.info('[Proxy] fetchAvailableModels: response parse failed, using custom models only');
            }
            const customModels = loadCustomModels();
            const mappedCustom: Record<string, unknown> = {};
            const slugs: string[] = [];
            customModels.forEach((m) => { const slug = toSlug(m); slugs.push(slug); mappedCustom[slug] = { displayName: m.displayName, maxTokens: 1048576, maxOutputTokens: m.maxOutputTokens ?? 4096, model: generateModelPlaceholderId(m), apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE' }; });
            const agentModelSorts = slugs.length > 0 ? [{ groups: [{ modelIds: slugs }] }] : [];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: mappedCustom, agentModelSorts }));
          }
        });
      });
      googleReq.on('error', (err) => {
        log.error('[Proxy] fetchAvailableModels forward error:', err);
        const customModels = loadCustomModels();
        const mappedCustom: Record<string, unknown> = {};
        customModels.forEach((m) => { mappedCustom[toSlug(m)] = { displayName: m.displayName, maxTokens: 1048576, maxOutputTokens: m.maxOutputTokens ?? 4096, model: generateModelPlaceholderId(m), apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE' }; });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: mappedCustom }));
      });
      if (fullBody.length > 0) googleReq.write(fullBody);
      googleReq.end();
      return;
    }

    // 2. Intercept standard model list
    if (req.method === 'GET' && (req.url!.endsWith('/models') || req.url!.includes('/models?'))) {
      log.info('[Proxy] Intercepting models list');
      const targetUrl = 'https://generativelanguage.googleapis.com';
      const mdlHeaders: Record<string, string | string[] | undefined> = { ...(req.headers as Record<string, string | string[] | undefined>) };
      mdlHeaders['host'] = 'generativelanguage.googleapis.com';
      delete mdlHeaders['connection'];

      const googleReq = https.request(new URL(req.url!, targetUrl), { method: 'GET', headers: mdlHeaders as Record<string, string> }, (googleRes) => {
        let body = '';
        googleRes.on('data', (chunk) => (body += chunk));
        googleRes.on('end', () => {
          try {
            const googleJson = JSON.parse(body) as { models?: unknown[] };
            const customModels = loadCustomModels();
            const mappedCustom = customModels.map((m) => ({ name: 'models/' + generateModelPlaceholderId(m), version: '1.0', displayName: m.displayName, description: m.description, inputTokenLimit: 1048576, outputTokenLimit: m.maxOutputTokens ?? 4096, supportedGenerationMethods: ['generateContent', 'countTokens'], temperature: 0.7, topP: 0.9, topK: 40 }));
            googleJson.models = [...mappedCustom, ...(googleJson.models || [])];
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(googleJson));
          } catch {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(body);
          }
        });
      });
      googleReq.on('error', () => { res.writeHead(502); res.end(); });
      googleReq.end();
      return;
    }

    // 3. Intercept generateContent / streamGenerateContent for custom models
    const isCloudCodeStream = req.url!.includes('/v1internal:streamGenerateContent') || req.url!.includes('/v1internal:generateContent');
    if (req.method === 'POST' && isCloudCodeStream) {
      try {
        const reqJson = JSON.parse(fullBody.toString('utf-8')) as Record<string, unknown>;
        const modelName = reqJson.model as string | undefined;
        const customModels = loadCustomModels();
        const innerBody = (reqJson.request || reqJson) as Record<string, unknown>;
        const labels = (innerBody.labels ?? reqJson.labels ?? null) as Record<string, unknown> | null;
        const agentMap = customModels.length > 0 ? loadAgentModelMap() : null;

        const matched = modelName
          ? customModels.find((m) => {
              const enumName = generateModelPlaceholderId(m);
              return m.name === modelName || toSlug(m) === modelName || m.displayName === modelName || enumName === modelName || enumName === (reqJson.modelId || reqJson.model_id);
            })
          : undefined;

        // 3a. Subagent turns inherit the main session's model id, even when that model
        // is a custom model. When agent-models.json has an explicit entry for the turn,
        // apply it before the direct custom-model match. Unmapped subagents and plain
        // "google"/"native" targets on an inherited custom model fall through to the
        // direct custom-model match so they stay on the user's selected model instead
        // of hijacking to models.json[0] or sending a custom id upstream to Google.
        if (agentMap && detectSubagent(labels).isSubagent) {
          const systemText = JSON.stringify(reqJson.systemInstruction || innerBody.systemInstruction || '');
          const decision = resolveBackgroundRequest({ rawModel: modelName, systemText, labels, customModels, agentMap });
          if (decision.matched) {
            if (decision.route === 'custom' && decision.model) {
              log.info(`[Proxy] Routing subagent request ${modelName ? `"${modelName}"` : '(no model)'} to ${decision.model.displayName}: ${decision.reason}`);
              const isStream = req.url!.includes('streamGenerateContent') || req.url!.includes('alt=sse');
              handleCustomModelRequest(res, decision.model, innerBody as GeminiRequestBody, isStream, 0, decision.contextReserve ?? 0);
              return;
            }
            if (decision.route === 'google') {
              if (matched) {
                log.warn(`[Proxy] agent-models.json maps subagent to plain "google"/"native", but inherited model "${modelName}" is a custom model that Google would reject; keeping "${matched.displayName}". Use "google:<model_id>" (#27) to target a specific Google model.`);
              } else {
                log.info(`[Proxy] Forwarding subagent request upstream per agent-models.json: ${decision.reason}`);
                proxyToGoogle(req, res, fullBody);
                return;
              }
            }
          }
        }

        if (matched) {
          log.info(`[Proxy] Custom model match: ${modelName} → ${matched.displayName}`);
          const isStream = req.url!.includes('streamGenerateContent') || req.url!.includes('alt=sse');
          handleCustomModelRequest(res, matched, innerBody as GeminiRequestBody, isStream);
          return;
        }
        // 3b. Non-subagent background turns (internal tier ids / bare tier names / no model).
        // Forwarded to Google these burn quota and fail with 429 even when every visible
        // selection is a custom model (#14). Opt-in: only agent-models.json enables it, so
        // a setup that merely saved a custom model keeps today's behaviour. Main-session
        // turns and explicit native selections fall through to Google untouched.
        if (agentMap) {
          const systemText = JSON.stringify(reqJson.systemInstruction || innerBody.systemInstruction || '');
          const decision = resolveBackgroundRequest({ rawModel: modelName, systemText, labels, customModels, agentMap });
          if (decision.route === 'custom' && decision.model) {
            log.info(`[Proxy] Routing background request ${modelName ? `"${modelName}"` : '(no model)'} to ${decision.model.displayName}: ${decision.reason}`);
            const isStream = req.url!.includes('streamGenerateContent') || req.url!.includes('alt=sse');
            handleCustomModelRequest(res, decision.model, innerBody as GeminiRequestBody, isStream, 0, decision.contextReserve ?? 0);
            return;
          }
          if (decision.route === 'google') {
            log.info(`[Proxy] Forwarding background request upstream per agent-models.json: ${decision.reason}`);
          }
        }
      } catch (err) { log.error('[Proxy] Parse error:', err); }
    }

    // 4. Intercept standard Gemini generateContent for custom models
    const generateMatch = req.url!.match(/\/(?:v1|v1beta)\/(models\/[^:]+):generateContent/);
    const streamMatch = req.url!.match(/\/(?:v1|v1beta)\/(models\/[^:]+):streamGenerateContent/);
    if (req.method === 'POST' && (generateMatch || streamMatch)) {
      const matchedModelName = generateMatch ? generateMatch![1] : streamMatch![1];
      const customModels = loadCustomModels();
      const matched = customModels.find((m) => {
        const enumName = generateModelPlaceholderId(m);
        return m.name === matchedModelName || toSlug(m) === matchedModelName || m.displayName === matchedModelName || enumName === matchedModelName || 'models/' + enumName === matchedModelName;
      });
      if (matched) {
        try {
          handleCustomModelRequest(res, matched, JSON.parse(fullBody.toString('utf-8')) as GeminiRequestBody, !!streamMatch);
          return;
        } catch { res.writeHead(400); res.end(JSON.stringify({ error: 'Invalid JSON' })); return; }
      }
    }

    // 5. Fallback: transparent proxy to Google
    proxyToGoogle(req, res, fullBody);
  });
}

// --- Server Start/Stop ---

export function startProxy(port = 50998, maxBodySize = MAX_BODY_SIZE): Promise<number> {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => handleRequest(req, res, maxBodySize));
    server.listen(port, '127.0.0.1', () => {
      proxyPort = (server!.address() as import('net').AddressInfo).port;
      startCleanupInterval();
      log.info(`[Proxy] Listening on http://127.0.0.1:${proxyPort}`);
      resolve(proxyPort);
    });
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        log.warn(`[Proxy] Port ${port} in use, falling back to dynamic port...`);
        console.warn(`[Warn] Port ${port} is busy, using dynamic port. Custom models may not appear in agy.`);
        console.warn(`[Warn] Close other instances or run: taskkill //F //IM agy.exe`);
        server!.close();
        server!.listen(0, '127.0.0.1', () => {
          proxyPort = (server!.address() as import('net').AddressInfo).port;
          startCleanupInterval();
          log.info(`[Proxy] Listening on http://127.0.0.1:${proxyPort}`);
          resolve(proxyPort);
        });
      } else { reject(err); }
    });
  });
}

export function stopProxy(): Promise<void> {
  return new Promise((resolve) => {
    if (server) { server.close(() => { server = null; resolve(); }); }
    else { resolve(); }
  });
}

export function getProxyPort(): number { return proxyPort; }
