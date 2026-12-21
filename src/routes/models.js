const express = require('express');

const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

const CURATED_FALLBACK_MODELS = [
  { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072 },
  { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072 },
  { id: 'qwen/qwen3.8-27b', owned_by: 'Qwen', context_window: 131072 },
  { id: 'allam-2-7b', owned_by: 'SDAIA', context_window: 4096 }
];

function isTextChatModel(modelId) {
  if (!modelId) return false;
  const lower = modelId.toLowerCase();
  if (lower.includes('whisper') || lower.includes('guard') || lower.includes('tts') || lower.includes('orpheus') || lower.includes('safeguard')) {
    return false;
  }
  return true;
}

module.exports = function createModelsRouter(getOrderedKeys) {
  const router = express.Router();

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
        const upstream = await fetch(GROQ_MODELS_URL, {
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
        const chatModels = rawList
          .filter((m) => m && m.active !== false && isTextChatModel(m.id))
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
};
