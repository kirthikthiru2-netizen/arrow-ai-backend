const express = require('express');

const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

const CURATED_FALLBACK_MODELS = [
  { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072 },
  { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072 },
  { id: 'qwen/qwen3.8-27b', owned_by: 'Qwen', context_window: 131072 },
  { id: 'allam-2-7b', owned_by: 'SDAIA', context_window: 4096 }
];

const MODEL_ID_PATTERN = /^[a-zA-Z0-9._:/-]{2,128}$/;
const DISALLOWED_CHAT_SUBSTRINGS = [
  'whisper',
  'guard',
  'safeguard',
  'tts',
  'orpheus',
  'embed',
  'rerank'
];

function isTextChatModel(modelId) {
  if (!modelId || typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  if (!MODEL_ID_PATTERN.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  for (const blocked of DISALLOWED_CHAT_SUBSTRINGS) {
    if (lower.includes(blocked)) {
      return false;
    }
  }
  return true;
}

function getAllowedModelSetFromEnv() {
  const raw = (process.env.ALLOWED_CHAT_MODELS || '').trim();
  if (!raw) return null;
  const set = new Set();
  for (const item of raw.split(',')) {
    const clean = item.trim();
    if (clean) set.add(clean);
  }
  return set.size > 0 ? set : null;
}

function isAllowedChatModel(modelId) {
  if (!isTextChatModel(modelId)) {
    return false;
  }
  const allowlist = getAllowedModelSetFromEnv();
  if (allowlist) {
    return allowlist.has(modelId.trim());
  }
  return true;
}

function createModelsRouter(getOrderedKeys, options = {}) {
  const router = express.Router();
  const fetchImpl = options.fetchImpl || fetch;

  router.get('/', async (req, res) => {
    const keys = getOrderedKeys();
    if (!keys || keys.length === 0) {
      return res.status(503).json({
        error: {
          code: 'groq_key_missing',
          message: 'No GROQ_API_KEY / GROQ_API_KEYS configured on backend proxy.'
        },
        data: CURATED_FALLBACK_MODELS
      });
    }

    let lastStatus = 502;
    let lastErrorMessage = 'Unable to reach Groq API';

    for (const apiKey of keys) {
      try {
        const upstream = await fetchImpl(GROQ_MODELS_URL, {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          }
        });

        const payload = await upstream.json().catch(() => ({}));
        if (!upstream.ok) {
          lastStatus = upstream.status;
          lastErrorMessage = payload?.error?.message || `Groq models API returned HTTP ${upstream.status}`;
          if (upstream.status === 401 || upstream.status === 429) {
            continue;
          }
          break;
        }

        const rawList = Array.isArray(payload.data) ? payload.data : [];
        const allowlist = getAllowedModelSetFromEnv();
        const chatModels = rawList
          .filter((m) => m && m.active !== false && isTextChatModel(m.id))
          .filter((m) => !allowlist || allowlist.has(m.id))
          .map((m) => ({
            id: m.id,
            owned_by: m.owned_by || 'Groq',
            context_window: m.context_window || 131072
          }));

        return res.json({
          object: 'list',
          data: chatModels.length > 0 ? chatModels : CURATED_FALLBACK_MODELS
        });
      } catch (err) {
        lastStatus = 502;
        lastErrorMessage = err.message || 'Unable to reach Groq API';
      }
    }

    return res.status(lastStatus).json({
      error: {
        code: 'groq_models_error',
        message: lastErrorMessage
      },
      data: CURATED_FALLBACK_MODELS
    });
  });

  return router;
}

createModelsRouter.isTextChatModel = isTextChatModel;
createModelsRouter.isAllowedChatModel = isAllowedChatModel;
createModelsRouter.CURATED_FALLBACK_MODELS = CURATED_FALLBACK_MODELS;

module.exports = createModelsRouter;
