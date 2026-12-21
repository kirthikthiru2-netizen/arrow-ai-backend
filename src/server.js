const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const dotenv = require('dotenv');

const createModelsRouter = require('./routes/models');
const createChatRouter = require('./routes/chat');

const CANDIDATE_ENV_PATHS = [
  process.env.ENV_PATH,
  path.resolve(__dirname, '../.env')
].filter(Boolean);

for (const envPath of CANDIDATE_ENV_PATHS) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    break;
  }
}

function parseTokenList(singleVarName, multiVarName) {
  const pool = [];
  const rawList = process.env[multiVarName] || '';
  if (rawList.trim()) {
    for (const part of rawList.split(',')) {
      const cleaned = part.trim().replace(/^['"]|['"]$/g, '');
      if (cleaned && !pool.includes(cleaned)) {
        pool.push(cleaned);
      }
    }
  }
  const single = (process.env[singleVarName] || '').trim().replace(/^['"]|['"]$/g, '');
  if (single && !pool.includes(single)) {
    pool.unshift(single);
  }
  return pool;
}

function getGroqApiKeys() {
  return parseTokenList('GROQ_API_KEY', 'GROQ_API_KEYS');
}

function getProxyAuthTokens() {
  return parseTokenList('PROXY_AUTH_TOKEN', 'PROXY_AUTH_TOKENS');
}

function timingSafeTokenMatch(candidate, expectedTokens) {
  if (!candidate || typeof candidate !== 'string') {
    return false;
  }
  const candBuf = Buffer.from(candidate, 'utf8');
  let matched = false;
  for (const expected of expectedTokens) {
    const expBuf = Buffer.from(expected, 'utf8');
    if (candBuf.length === expBuf.length && crypto.timingSafeEqual(candBuf, expBuf)) {
      matched = true;
    }
  }
  return matched;
}

function getAllowedOrigins() {
  const raw = (process.env.ALLOWED_ORIGINS || '').trim();
  if (!raw) {
    return [];
  }
  return raw.split(',').map((o) => o.trim()).filter(Boolean);
}

function createApp(options = {}) {
  let rrIndex = 0;
  function getOrderedGroqKeys() {
    const keys = options.groqKeysProvider ? options.groqKeysProvider() : getGroqApiKeys();
    if (keys.length <= 1) {
      return keys;
    }
    const start = rrIndex % keys.length;
    rrIndex = (rrIndex + 1) % keys.length;
    return keys.slice(start).concat(keys.slice(0, start));
  }

  const app = express();
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS || 1);
  app.set('trust proxy', Number.isFinite(trustProxyHops) ? trustProxyHops : 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    if (req.method === 'OPTIONS' && req.headers.origin) {
      const allowed = options.allowedOriginsProvider ? options.allowedOriginsProvider() : getAllowedOrigins();
      if (!allowed.includes('*') && !allowed.includes(req.headers.origin)) {
        return res.status(403).json({
          error: { code: 'cors_origin_denied', message: 'Origin is not permitted by CORS policy.' }
        });
      }
    }
    return next();
  });

  const corsOptionsDelegate = (req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
      return callback(null, { origin: false });
    }
    const allowed = options.allowedOriginsProvider ? options.allowedOriginsProvider() : getAllowedOrigins();
    if (allowed.includes('*') || allowed.includes(origin)) {
      return callback(null, {
        origin: true,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'x-arrow-key']
      });
    }
    return callback(null, { origin: false });
  };
  app.use(cors(corsOptionsDelegate));

  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '12mb' }));

  function requireProxyAuth(req, res, next) {
    const tokens = options.authTokensProvider ? options.authTokensProvider() : getProxyAuthTokens();
    const isManagedHost = Boolean(
      process.env.RENDER || process.env.VERCEL || process.env.NODE_ENV === 'production'
    );
    const allowUnauthenticated = String(process.env.ALLOW_UNAUTHENTICATED || '').toLowerCase() === 'true';

    if (tokens.length === 0) {
      if (isManagedHost && !allowUnauthenticated) {
        return res.status(503).json({
          error: {
            code: 'proxy_auth_not_configured',
            message: 'Set PROXY_AUTH_TOKEN on the server to protect Groq API quota.'
          }
        });
      }
      return next();
    }

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const customHeader = typeof req.headers['x-arrow-key'] === 'string'
      ? req.headers['x-arrow-key'].trim()
      : '';
    const candidate = bearer || customHeader;

    if (!timingSafeTokenMatch(candidate, tokens)) {
      return res.status(401).json({
        error: {
          code: 'unauthorized',
          message: 'Valid proxy authentication token is required.'
        }
      });
    }
    return next();
  }

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number(process.env.RATE_LIMIT_MAX || 60),
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        error: {
          code: 'proxy_rate_limit',
          message: 'Too many requests to ARROW AI proxy. Please wait a moment.'
        }
      });
    }
  });

  app.get('/health', (req, res) => {
    const keys = options.groqKeysProvider ? options.groqKeysProvider() : getGroqApiKeys();
    const tokens = options.authTokensProvider ? options.authTokensProvider() : getProxyAuthTokens();
    res.json({
      ok: true,
      service: 'arrow-ai-proxy',
      groqConfigured: keys.length > 0,
      authRequired: tokens.length > 0,
      timestamp: new Date().toISOString()
    });
  });

  app.use('/api/v1/models', apiLimiter, requireProxyAuth, createModelsRouter(getOrderedGroqKeys, options));
  app.use('/api/v1/chat/completions', apiLimiter, requireProxyAuth, createChatRouter(getOrderedGroqKeys, options));

  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({
        error: { code: 'payload_too_large', message: 'Request payload exceeds proxy size limit.' }
      });
    }
    return res.status(500).json({
      error: {
        code: 'internal_proxy_error',
        message: err?.message || 'Unexpected proxy server error'
      }
    });
  });

  return app;
}

const app = createApp();
app.createApp = createApp;

if (require.main === module && !process.env.VERCEL) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    const keyCount = getGroqApiKeys().length;
    const authConfigured = getProxyAuthTokens().length > 0;
    console.log(
      `ARROW AI Proxy listening on http://0.0.0.0:${port} (keysLoaded: ${keyCount}, authRequired: ${authConfigured})`
    );
  });
}

module.exports = app;
