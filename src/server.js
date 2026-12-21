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
  'C:\\Users\\HAI\\ShieldNetX-Backend2\\.env',
  'D:\\nexus-ai\\configuration\\.env',
  path.resolve(__dirname, '../.env')
].filter(Boolean);

let loadedEnvSource = 'environment';
for (const envPath of CANDIDATE_ENV_PATHS) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    loadedEnvSource = envPath;
    break;
  }
}

function getGroqApiKeys() {
  const pool = [];
  const rawList = process.env.GROQ_API_KEYS || '';
  if (rawList.trim()) {
    for (const part of rawList.split(',')) {
      const cleaned = part.trim().replace(/^['"]|['"]$/g, '');
      if (cleaned) {
        pool.push(cleaned);
      }
    }
  }
  const single = (process.env.GROQ_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
  if (single && !pool.includes(single)) {
    pool.unshift(single);
  }
  return pool;
}

let rrIndex = 0;
function getOrderedGroqKeys() {
  const keys = getGroqApiKeys();
  if (keys.length <= 1) {
    return keys;
  }
  const start = rrIndex % keys.length;
  rrIndex = (rrIndex + 1) % keys.length;
  return keys.slice(start).concat(keys.slice(0, start));
}

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(cors());
app.use(express.json({ limit: '1mb' }));

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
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
  const keys = getGroqApiKeys();
  res.json({
    ok: true,
    service: 'arrow-ai-proxy',
    groqConfigured: keys.length > 0,
    keyPoolSize: keys.length,
    envSource: loadedEnvSource,
    timestamp: new Date().toISOString()
  });
});

app.use('/api/v1/models', apiLimiter, createModelsRouter(getOrderedGroqKeys));
app.use('/api/v1/chat/completions', apiLimiter, createChatRouter(getOrderedGroqKeys));

app.use((err, req, res, next) => {
  res.status(500).json({
    error: {
      code: 'internal_proxy_error',
      message: err.message || 'Unexpected proxy server error'
    }
  });
});

app.listen(port, '0.0.0.0', () => {
  const count = getGroqApiKeys().length;
  console.log(`ARROW AI Proxy listening on http://0.0.0.0:${port} (env: ${loadedEnvSource}, keysLoaded: ${count})`);
});
