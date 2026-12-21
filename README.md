# ARROW AI — Backend Proxy (`arrow-ai-backend`)

Secure Node.js + Express proxy server for the [ARROW AI Android app](https://github.com/kirthikthiru2-netizen/arrow-ai-frontend), keeping Groq API credentials strictly server-side and deployable to localhost, Render, or Vercel.

## Features

- Isolates `GROQ_API_KEY` / comma-separated `GROQ_API_KEYS` on the server (never embedded in the APK)
- Optional (mandatory in managed production unless opted out) proxy authentication via `PROXY_AUTH_TOKEN` / `PROXY_AUTH_TOKENS` (`Authorization: Bearer <token>` or `x-arrow-key: <token>`)
- Restrictive browser CORS policy (`ALLOWED_ORIGINS`) while allowing native mobile clients
- Reverse-proxy safe (`trust proxy = 1` for `express-rate-limit`) and sanitized `/health` output
- Automatic round-robin key rotation with fallback on HTTP `429` / `401`
- Text + multimodal vision payload normalization (`content` string or `[{ type: "text" }, { type: "image_url" }]`)
- OpenAI-compatible SSE streaming (`POST /api/v1/chat/completions`) with `res.on('close')` client-abort propagation and `X-Accel-Buffering: no`
- Chat model allowlist / non-chat model blocking + live Groq discovery (`GET /api/v1/models`)

## Local Setup & Run

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (copy `.env.example` to `.env`, or pass `ENV_PATH`):
   ```env
   PORT=3000
   GROQ_API_KEY=your_groq_api_key_here
   PROXY_AUTH_TOKEN=choose_a_random_secret
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Run unit tests:
   ```bash
   npm test
   ```

## Deploying to Render or Vercel

- **Render:** Create a Web Service targeting this repo (`npm install`, `npm start`) and set `GROQ_API_KEYS` + `PROXY_AUTH_TOKEN` in Render Environment Variables.
- **Vercel:** Import this repo directly (`vercel.json` routes traffic to `api/index.js`, exporting the Express app) and set `GROQ_API_KEYS` + `PROXY_AUTH_TOKEN` in Vercel Environment Variables.

## Endpoints

- `GET /health` — Returns proxy health (`ok`, `service`, `groqConfigured`, `authRequired`, `timestamp`) without leaking server paths
- `GET /api/v1/models` — Returns active Groq chat models (authenticated when `PROXY_AUTH_TOKEN` is set)
- `POST /api/v1/chat/completions` — Proxies text and multimodal streaming/non-streaming Groq chat completions
