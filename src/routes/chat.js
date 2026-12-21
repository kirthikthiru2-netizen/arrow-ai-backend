const express = require('express');
const { Readable } = require('stream');
const createModelsRouter = require('./models');

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
const ALLOWED_IMAGE_DETAILS = new Set(['auto', 'low', 'high']);

function isValidImageUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return trimmed.startsWith('data:image/') || trimmed.startsWith('https://');
}

function normalizeMessageContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content) || content.length === 0) {
    return null;
  }

  const normalizedParts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      continue;
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      normalizedParts.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' && part.image_url && isValidImageUrl(part.image_url.url)) {
      const imageObj = { url: part.image_url.url.trim() };
      if (typeof part.image_url.detail === 'string' && ALLOWED_IMAGE_DETAILS.has(part.image_url.detail)) {
        imageObj.detail = part.image_url.detail;
      }
      normalizedParts.push({ type: 'image_url', image_url: imageObj });
    }
  }

  return normalizedParts.length > 0 ? normalizedParts : null;
}

function normalizeMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return null;
  }
  const clean = [];
  for (const m of rawMessages) {
    if (!m || typeof m.role !== 'string') {
      continue;
    }
    const role = m.role.trim().toLowerCase();
    if (!ALLOWED_ROLES.has(role)) {
      continue;
    }
    const content = normalizeMessageContent(m.content);
    if (content === null) {
      continue;
    }
    clean.push({ role, content });
  }
  return clean.length > 0 ? clean : null;
}

function createChatRouter(getOrderedKeys, options = {}) {
  const router = express.Router();
  const fetchImpl = options.fetchImpl || fetch;

  router.post('/', async (req, res) => {
    const keys = getOrderedKeys();
    if (!keys || keys.length === 0) {
      return res.status(503).json({
        error: {
          code: 'groq_key_missing',
          message: 'GROQ_API_KEY / GROQ_API_KEYS missing on the backend proxy.'
        }
      });
    }

    const { model, messages, temperature, max_completion_tokens, stream } = req.body || {};
    if (!model || typeof model !== 'string') {
      return res.status(400).json({
        error: { code: 'invalid_model', message: 'Field "model" is required.' }
      });
    }
    const cleanModel = model.trim();
    if (!createModelsRouter.isAllowedChatModel(cleanModel)) {
      return res.status(400).json({
        error: { code: 'unsupported_model', message: `Model "${cleanModel}" is not an allowed chat model.` }
      });
    }

    const cleanMessages = normalizeMessages(messages);
    if (!cleanMessages) {
      return res.status(400).json({
        error: { code: 'invalid_messages', message: 'Field "messages" must contain at least one valid chat message.' }
      });
    }

    // Build Groq-compatible payload (omit unsupported OpenAI fields: logprobs, logit_bias, top_logprobs)
    const upstreamBody = {
      model: cleanModel,
      messages: cleanMessages,
      stream: Boolean(stream)
    };

    if (typeof temperature === 'number' && !Number.isNaN(temperature) && temperature >= 0 && temperature <= 2) {
      upstreamBody.temperature = temperature;
    }
    if (typeof max_completion_tokens === 'number' && Number.isFinite(max_completion_tokens) && max_completion_tokens > 0) {
      upstreamBody.max_completion_tokens = Math.min(Math.floor(max_completion_tokens), 32768);
    }

    const abortController = new AbortController();
    let activeNodeStream = null;
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
        if (activeNodeStream && typeof activeNodeStream.destroy === 'function') {
          activeNodeStream.destroy();
        }
      }
    };
    res.on('close', onClientClose);

    let lastStatus = 502;
    let lastErrorMsg = 'Failed to contact Groq API';
    let lastRetryAfter = null;

    try {
      for (let i = 0; i < keys.length; i++) {
        const apiKey = keys[i];
        try {
          const upstream = await fetchImpl(GROQ_CHAT_URL, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${apiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(upstreamBody),
            signal: abortController.signal
          });

          if (!upstream.ok) {
            const errPayload = await upstream.json().catch(() => ({}));
            lastRetryAfter = upstream.headers?.get ? upstream.headers.get('retry-after') : null;
            lastStatus = upstream.status;
            lastErrorMsg = errPayload?.error?.message || `Groq API error (HTTP ${upstream.status})`;

            // Rotate to next key if rate-limited or invalid key
            if ((upstream.status === 429 || upstream.status === 401) && i < keys.length - 1) {
              continue;
            }
            break;
          }

          if (upstreamBody.stream) {
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            res.flushHeaders?.();

            if (!upstream.body) {
              res.end();
              return;
            }

            const nodeStream = typeof upstream.body.getReader === 'function'
              ? Readable.fromWeb(upstream.body)
              : upstream.body;
            activeNodeStream = nodeStream;

            await new Promise((resolve) => {
              nodeStream.on('error', (streamErr) => {
                if (!res.writableEnded) {
                  res.write(`data: ${JSON.stringify({ error: { message: streamErr.message || 'Stream interrupted' } })}\n\n`);
                  res.end();
                }
                resolve();
              });
              nodeStream.on('end', resolve);
              res.on('finish', resolve);
              nodeStream.pipe(res);
            });
            return;
          }

          const json = await upstream.json();
          res.json(json);
          return;
        } catch (err) {
          if (err.name === 'AbortError' || abortController.signal.aborted) {
            return;
          }
          lastStatus = 502;
          lastErrorMsg = err.message || 'Failed to contact Groq API';
        }
      }

      if (lastRetryAfter && !res.headersSent) {
        res.setHeader('Retry-After', lastRetryAfter);
      }
      const code = lastStatus === 429 ? 'rate_limit_exceeded' : 'groq_upstream_error';
      if (!res.headersSent) {
        res.status(lastStatus).json({
          error: {
            code,
            message: lastStatus === 429
              ? `Groq rate limit reached. ${lastRetryAfter ? `Retry after ${lastRetryAfter}s.` : ''} ${lastErrorMsg}`.trim()
              : lastErrorMsg
          }
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.removeListener('close', onClientClose);
    }
  });

  return router;
}

createChatRouter.normalizeMessages = normalizeMessages;
createChatRouter.normalizeMessageContent = normalizeMessageContent;
createChatRouter.isValidImageUrl = isValidImageUrl;

module.exports = createChatRouter;
