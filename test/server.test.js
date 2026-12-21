const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const serverApp = require('../src/server');
const createModelsRouter = require('../src/routes/models');
const createChatRouter = require('../src/routes/chat');

async function startTestServer(options) {
  const app = serverApp.createApp(options);
  return await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('health endpoint hides filesystem paths and reports config booleans', async () => {
  const { server, baseUrl } = await startTestServer({
    groqKeysProvider: () => ['test-key-1'],
    authTokensProvider: () => ['secret-token']
  });
  try {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.groqConfigured, true);
    assert.equal(body.authRequired, true);
    assert.equal('envSource' in body, false);
    assert.equal('keyPoolSize' in body, false);
  } finally {
    server.close();
  }
});

test('auth middleware rejects missing or wrong token and accepts valid Bearer or x-arrow-key', async () => {
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ data: [{ id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', active: true }] })
  });
  const { server, baseUrl } = await startTestServer({
    groqKeysProvider: () => ['test-key'],
    authTokensProvider: () => ['top-secret-123'],
    fetchImpl: mockFetch
  });
  try {
    const noAuth = await fetch(`${baseUrl}/api/v1/models`);
    assert.equal(noAuth.status, 401);

    const badAuth = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: 'Bearer wrong' }
    });
    assert.equal(badAuth.status, 401);

    const bearerOk = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: 'Bearer top-secret-123' }
    });
    assert.equal(bearerOk.status, 200);

    const headerOk = await fetch(`${baseUrl}/api/v1/models`, {
      headers: { 'x-arrow-key': 'top-secret-123' }
    });
    assert.equal(headerOk.status, 200);
  } finally {
    server.close();
  }
});

test('CORS denies unlisted browser origins on preflight and omits allow-origin header', async () => {
  const { server, baseUrl } = await startTestServer({
    groqKeysProvider: () => ['test-key'],
    authTokensProvider: () => [],
    allowedOriginsProvider: () => ['https://trusted.example.com']
  });
  try {
    const preflightEvil = await fetch(`${baseUrl}/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' }
    });
    assert.equal(preflightEvil.status, 403);

    const getTrusted = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://trusted.example.com' }
    });
    assert.equal(getTrusted.headers.get('access-control-allow-origin'), 'https://trusted.example.com');
  } finally {
    server.close();
  }
});

test('model validation blocks non-chat audio/tts/guard models', () => {
  assert.equal(createModelsRouter.isAllowedChatModel('openai/gpt-oss-20b'), true);
  assert.equal(createModelsRouter.isAllowedChatModel('qwen/qwen3.8-27b'), true);
  assert.equal(createModelsRouter.isAllowedChatModel('whisper-large-v3'), false);
  assert.equal(createModelsRouter.isAllowedChatModel('playai-tts'), false);
  assert.equal(createModelsRouter.isAllowedChatModel('bad model with spaces'), false);
});

test('chat router forwards multimodal text + image_url content arrays and rotates rate-limited keys', async () => {
  let seenPayloads = [];
  let seenAuths = [];
  const mockFetch = async (url, init) => {
    seenAuths.push(init.headers.Authorization);
    seenPayloads.push(JSON.parse(init.body));
    if (seenAuths.length === 1) {
      return {
        ok: false,
        status: 429,
        headers: new Map([['retry-after', '2']]),
        json: async () => ({ error: { message: 'rate limited' } })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'Image shows a red circle' } }] })
    };
  };

  const { server, baseUrl } = await startTestServer({
    groqKeysProvider: () => ['key-a', 'key-b'],
    authTokensProvider: () => ['client-token'],
    fetchImpl: mockFetch
  });

  try {
    const blockedModel = await fetch(`${baseUrl}/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer client-token'
      },
      body: JSON.stringify({
        model: 'whisper-large-v3',
        messages: [{ role: 'user', content: 'hi' }]
      })
    });
    assert.equal(blockedModel.status, 400);

    const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer client-token'
      },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        stream: false,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this image?' },
              { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
              { type: 'image_url', image_url: { url: 'javascript:alert(1)' } }
            ]
          }
        ]
      })
    });
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.choices[0].message.content, 'Image shows a red circle');
    assert.equal(seenAuths.length, 2);
    assert.equal(seenPayloads[1].messages[0].content.length, 2);
    assert.equal(seenPayloads[1].messages[0].content[1].type, 'image_url');
  } finally {
    server.close();
  }
});

test('chat router streams SSE cleanly and completes without premature req-close abort', async () => {
  const sseChunks = [
    'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"vision!"}}]}\n\n',
    'data: [DONE]\n\n'
  ];
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    body: Readable.from(sseChunks)
  });

  const { server, baseUrl } = await startTestServer({
    groqKeysProvider: () => ['key-1'],
    authTokensProvider: () => [],
    fetchImpl: mockFetch
  });

  try {
    const res = await fetch(`${baseUrl}/api/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-oss-20b',
        stream: true,
        messages: [{ role: 'user', content: 'Say hi' }]
      })
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    const text = await res.text();
    assert.match(text, /Hello /);
    assert.match(text, /vision!/);
  } finally {
    server.close();
  }
});
