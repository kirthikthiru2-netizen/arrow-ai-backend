const express = require('express');
const { Readable } = require('stream');

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';

module.exports = function createChatRouter(getOrderedKeys) {
  const router = express.Router();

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
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: { code: 'invalid_messages', message: 'Field "messages" must be a non-empty array.' }
      });
    }

    // Build Groq-compatible payload (omit unsupported OpenAI fields: logprobs, logit_bias, top_logprobs)
    const cleanMessages = messages
      .filter((m) => m && typeof m.role === 'string' && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content }));

    const upstreamBody = {
      model: model.trim(),
      messages: cleanMessages,
      stream: Boolean(stream)
    };

    if (typeof temperature === 'number' && !Number.isNaN(temperature)) {
      upstreamBody.temperature = temperature;
    }
    if (typeof max_completion_tokens === 'number' && max_completion_tokens > 0) {
      upstreamBody.max_completion_tokens = max_completion_tokens;
    }

    const abortController = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    let lastStatus = 502;
    let lastErrorMsg = 'Failed to contact Groq API';
    let lastRetryAfter = null;

    for (let i = 0; i < keys.length; i++) {
      const apiKey = keys[i];
      try {
        const upstream = await fetch(GROQ_CHAT_URL, {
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
          lastRetryAfter = upstream.headers.get('retry-after');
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
          res.flushHeaders?.();

          if (!upstream.body) {
            return res.end();
          }
          const nodeStream = Readable.fromWeb(upstream.body);
          nodeStream.on('error', (streamErr) => {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify({ error: { message: streamErr.message || 'Stream interrupted' } })}\n\n`);
              res.end();
            }
          });
          nodeStream.pipe(res);
          return;
        }

        const json = await upstream.json();
        return res.json(json);
      } catch (err) {
        if (err.name === 'AbortError') {
          return;
        }
        lastStatus = 502;
        lastErrorMsg = err.message || 'Failed to contact Groq API';
      }
    }

    if (lastRetryAfter) {
      res.setHeader('Retry-After', lastRetryAfter);
    }
    const code = lastStatus === 429 ? 'rate_limit_exceeded' : 'groq_upstream_error';
    if (!res.headersSent) {
      return res.status(lastStatus).json({
        error: {
          code,
          message: lastStatus === 429
            ? `Groq rate limit reached. ${lastRetryAfter ? `Retry after ${lastRetryAfter}s.` : ''} ${lastErrorMsg}`.trim()
            : lastErrorMsg
        }
      });
    }
    return res.end();
  });

  return router;
};
