/**
 * Unified Gemini REST Client for A.D.G. Muebles & Artesanías ERP (v5-pro)
 * Uses process.env.VISION_API_KEY (never logged) with live fallback chains,
 * AbortController timeouts, structured JSON, tool calling, image edit support,
 * and injectable fetchImpl for deterministic testing.
 */

function resolveDefaultApiKey() {
  return process.env.VISION_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
}

const TEXT_MODEL_CHAIN = [
  'gemini-3.8-flash',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite'
];

const JARVIS_MODEL_CHAIN = [
  'gemini-3.8-flash',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
  'gemini-2.5-flash'
];

const IMAGE_MODEL_CHAIN = [
  'gemini-nano-banana-2.1',
  'gemini-3.1-flash-lite-image',
  'gemini-2.5-flash-image',
  'gemini-3.1-flash-image'
];

const RETRYABLE_HTTP_STATUSES = new Set([400, 404, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_HTTP_STATUSES = new Set([401, 403]);

let moduleFetchImpl = null;

function setFetchImpl(fn) {
  moduleFetchImpl = typeof fn === 'function' ? fn : null;
}

function resetFetchImpl() {
  moduleFetchImpl = null;
}

function getEffectiveFetch(overrideFetch) {
  if (typeof overrideFetch === 'function') return overrideFetch;
  if (typeof moduleFetchImpl === 'function') return moduleFetchImpl;
  return globalThis.fetch;
}

function isValidApiKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (!k) return false;
  if (/^TU_API_KEY/i.test(k)) return false;
  return true;
}

function stripJsonFences(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  return s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

function tryParseJson(text) {
  const cleaned = stripJsonFences(text);
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Attempt extracting outermost JSON object or array if Gemini added preamble text
    const objStart = cleaned.indexOf('{');
    const objEnd = cleaned.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      try {
        return JSON.parse(cleaned.slice(objStart, objEnd + 1));
      } catch (_) {}
    }
    const arrStart = cleaned.indexOf('[');
    const arrEnd = cleaned.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      try {
        return JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
      } catch (_) {}
    }
    return null;
  }
}

function extractResponseFields(raw, expectJson) {
  const candidates = Array.isArray(raw?.candidates) ? raw.candidates : [];
  const parts = Array.isArray(candidates[0]?.content?.parts) ? candidates[0].content.parts : [];

  const textChunks = [];
  const functionCalls = [];
  let imageBase64 = null;
  let imageMimeType = null;

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string') {
      textChunks.push(part.text);
    }
    const fc = part.functionCall || part.function_call;
    if (fc && fc.name) {
      functionCalls.push({
        name: String(fc.name),
        args: fc.args && typeof fc.args === 'object' ? fc.args : {}
      });
    }
    const inline = part.inlineData || part.inline_data;
    if (!imageBase64 && inline && inline.data) {
      imageBase64 = String(inline.data);
      imageMimeType = String(inline.mimeType || inline.mime_type || 'image/png');
    }
  }

  const text = textChunks.join('');
  const json = expectJson ? tryParseJson(text) : null;

  return { text, json, functionCalls, imageBase64, imageMimeType };
}

function buildRequestBody({ parts, contents, systemInstruction, tools, generationConfig, responseMimeType }) {
  const body = {};

  if (Array.isArray(contents) && contents.length > 0) {
    body.contents = contents;
  } else {
    const normalizedParts = Array.isArray(parts) ? parts : (parts ? [parts] : []);
    body.contents = [{ role: 'user', parts: normalizedParts }];
  }

  if (systemInstruction) {
    if (typeof systemInstruction === 'string' && systemInstruction.trim()) {
      body.systemInstruction = { parts: [{ text: systemInstruction }] };
    } else if (typeof systemInstruction === 'object') {
      body.systemInstruction = systemInstruction;
    }
  }

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
  }

  const mergedGenConfig = { ...(generationConfig && typeof generationConfig === 'object' ? generationConfig : {}) };
  if (responseMimeType) {
    mergedGenConfig.responseMimeType = responseMimeType;
  }
  if (Object.keys(mergedGenConfig).length > 0) {
    body.generationConfig = mergedGenConfig;
  }

  return body;
}

async function callGemini(options = {}) {
  const {
    apiKey = resolveDefaultApiKey(),
    parts,
    contents,
    systemInstruction,
    tools,
    generationConfig,
    responseMimeType,
    modelChain = TEXT_MODEL_CHAIN,
    timeoutMs = 22000,
    totalTimeoutMs,
    fetchImpl
  } = options;

  if (!isValidApiKey(apiKey)) {
    return {
      ok: false,
      text: '',
      json: null,
      functionCalls: [],
      imageBase64: null,
      imageMimeType: null,
      model: null,
      raw: null,
      error: 'Missing VISION_API_KEY'
    };
  }

  const fetchFn = getEffectiveFetch(fetchImpl);
  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      text: '',
      json: null,
      functionCalls: [],
      imageBase64: null,
      imageMimeType: null,
      model: null,
      raw: null,
      error: 'fetch implementation unavailable'
    };
  }

  const chain = Array.isArray(modelChain) && modelChain.length > 0 ? modelChain : TEXT_MODEL_CHAIN;
  const effectiveMime = responseMimeType || generationConfig?.responseMimeType || '';
  const expectJson = effectiveMime === 'application/json';
  const payload = buildRequestBody({ parts, contents, systemInstruction, tools, generationConfig, responseMimeType });
  const keyTrimmed = String(apiKey).trim();
  const safeTimeout = Math.max(100, Number(timeoutMs) || 22000);
  const overallBudgetMs = Number.isFinite(Number(totalTimeoutMs)) && Number(totalTimeoutMs) > 0
    ? Math.max(100, Number(totalTimeoutMs))
    : (chain.length <= 1 ? safeTimeout : Math.max(safeTimeout, Math.min(safeTimeout * 2, 45000)));
  const deadline = Date.now() + overallBudgetMs;

  let lastError = 'All Gemini models in fallback chain failed';
  let lastModel = null;
  let lastRaw = null;

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 20) {
      lastError = `Overall timeout budget (${overallBudgetMs}ms) exhausted before ${model}`;
      break;
    }

    lastModel = model;
    const attemptTimeout = Math.min(safeTimeout, remainingMs);
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(keyTrimmed)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeout);

    try {
      const resp = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (resp && resp.ok) {
        const raw = await resp.json();
        const extracted = extractResponseFields(raw, expectJson);
        return {
          ok: true,
          text: extracted.text,
          json: extracted.json,
          functionCalls: extracted.functionCalls,
          imageBase64: extracted.imageBase64,
          imageMimeType: extracted.imageMimeType,
          model,
          raw,
          error: null
        };
      }

      const status = resp ? Number(resp.status) : 0;
      let errDetail = '';
      if (resp && typeof resp.text === 'function') {
        try {
          errDetail = (await resp.text()).slice(0, 220);
        } catch (_) {}
      }
      lastError = `HTTP ${status}${errDetail ? `: ${errDetail}` : ''}`;

      // Stop immediately ONLY on authentication/authorization failures (401/403)
      if (NON_RETRYABLE_HTTP_STATUSES.has(status)) {
        return {
          ok: false,
          text: '',
          json: null,
          functionCalls: [],
          imageBase64: null,
          imageMimeType: null,
          model,
          raw: lastRaw,
          error: lastError
        };
      }

      // Retry next model in chain on HTTP 400 (model-specific feature incompatibility) or transient errors
      if (i < chain.length - 1) {
        continue;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        lastError = `Timeout after ${attemptTimeout}ms on ${model}`;
      } else {
        lastError = err?.message ? String(err.message) : 'Network error calling Gemini API';
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    text: '',
    json: null,
    functionCalls: [],
    imageBase64: null,
    imageMimeType: null,
    model: lastModel,
    raw: lastRaw,
    error: lastError
  };
}

async function callGeminiText(options = {}) {
  const {
    apiKey = resolveDefaultApiKey(),
    systemInstruction,
    prompt,
    contents,
    jsonMode = false,
    modelChain = TEXT_MODEL_CHAIN,
    timeoutMs = 22000,
    totalTimeoutMs,
    generationConfig,
    fetchImpl
  } = options;

  const effectiveContents = Array.isArray(contents) && contents.length > 0
    ? contents
    : [{ role: 'user', parts: [{ text: String(prompt || '') }] }];

  const result = await callGemini({
    apiKey,
    contents: effectiveContents,
    systemInstruction,
    generationConfig,
    responseMimeType: jsonMode ? 'application/json' : undefined,
    modelChain,
    timeoutMs,
    totalTimeoutMs,
    fetchImpl
  });

  const parsedJson = jsonMode ? (result.json !== null ? result.json : tryParseJson(result.text)) : result.json;

  return {
    ok: result.ok,
    text: result.text,
    json: parsedJson,
    functionCalls: result.functionCalls,
    model: result.model,
    raw: result.raw,
    error: result.error
  };
}

async function callGeminiVisionWithFallback(apiKey, parts, opts = {}) {
  const result = await callGemini({
    ...opts,
    apiKey: apiKey !== undefined ? apiKey : resolveDefaultApiKey(),
    parts,
    modelChain: opts.modelChain || TEXT_MODEL_CHAIN,
    timeoutMs: opts.timeoutMs || 25000,
    totalTimeoutMs: opts.totalTimeoutMs || 45000
  });

  return {
    ok: result.ok,
    text: result.text,
    json: result.json,
    functionCalls: result.functionCalls,
    model: result.model,
    raw: result.raw,
    error: result.error
  };
}

async function callGeminiImageEdit(options = {}) {
  const {
    apiKey = resolveDefaultApiKey(),
    parts,
    contents,
    systemInstruction,
    modelChain = IMAGE_MODEL_CHAIN,
    timeoutMs = 24000,
    totalTimeoutMs,
    generationConfig,
    fetchImpl
  } = options;

  if (!isValidApiKey(apiKey)) {
    return {
      ok: false,
      imageBase64: null,
      imageMimeType: null,
      text: '',
      model: null,
      raw: null,
      error: 'Missing VISION_API_KEY'
    };
  }

  const chain = Array.isArray(modelChain) && modelChain.length > 0 ? modelChain : IMAGE_MODEL_CHAIN;
  const safeTimeout = Math.max(100, Number(timeoutMs) || 24000);
  const overallBudgetMs = Number.isFinite(Number(totalTimeoutMs)) && Number(totalTimeoutMs) > 0
    ? Math.max(100, Number(totalTimeoutMs))
    : (chain.length <= 1 ? safeTimeout : Math.max(safeTimeout, Math.min(safeTimeout * 2, 35000)));
  const deadline = Date.now() + overallBudgetMs;

  const mergedGenConfig = {
    responseModalities: ['TEXT', 'IMAGE'],
    ...(generationConfig && typeof generationConfig === 'object' ? generationConfig : {})
  };

  let lastResult = {
    ok: false,
    imageBase64: null,
    imageMimeType: null,
    text: '',
    model: null,
    raw: null,
    error: 'No image generated by Gemini image model chain'
  };

  for (const model of chain) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 20) {
      lastResult = {
        ...lastResult,
        error: `Overall timeout budget (${overallBudgetMs}ms) exhausted before ${model}`
      };
      break;
    }

    const attemptTimeout = Math.min(safeTimeout, remainingMs);
    const res = await callGemini({
      apiKey,
      parts,
      contents,
      systemInstruction,
      generationConfig: mergedGenConfig,
      modelChain: [model],
      timeoutMs: attemptTimeout,
      totalTimeoutMs: attemptTimeout,
      fetchImpl
    });

    if (res.ok && res.imageBase64) {
      return {
        ok: true,
        imageBase64: res.imageBase64,
        imageMimeType: res.imageMimeType || 'image/png',
        text: res.text,
        model: res.model,
        raw: res.raw,
        error: null
      };
    }

    lastResult = {
      ok: false,
      imageBase64: null,
      imageMimeType: null,
      text: res.text || '',
      model: res.model || model,
      raw: res.raw || null,
      error: res.ok ? `Model ${model} returned no image data` : (res.error || `Model ${model} failed`)
    };

    // Stop immediately on authentication/permission failure (401/403) or account-wide quota/billing exhaustion (429)
    if (res.error && (/^HTTP (?:401|403)\b/.test(res.error) || (/^HTTP 429\b/.test(res.error) && /quota|billing/i.test(res.error)))) {
      return lastResult;
    }
  }

  return lastResult;
}

module.exports = {
  TEXT_MODEL_CHAIN,
  JARVIS_MODEL_CHAIN,
  IMAGE_MODEL_CHAIN,
  stripJsonFences,
  tryParseJson,
  callGemini,
  callGeminiText,
  callGeminiVisionWithFallback,
  callGeminiImageEdit,
  setFetchImpl,
  resetFetchImpl
};
