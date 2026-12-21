# ARROW AI — Backend Proxy (`arrow-ai-backend`)

Secure Node.js + Express proxy server for the [ARROW AI Android app](https://github.com/kirthikthiru2-netizen/arrow-ai-frontend), keeping Groq API credentials strictly server-side.

## Features

- Isolates `GROQ_API_KEY` / comma-separated `GROQ_API_KEYS` on the server (never embedded in the APK)
- Automatic round-robin key rotation with fallback on HTTP `429` / `401`
- OpenAI-compatible SSE streaming (`POST /api/v1/chat/completions`) with abort propagation on client disconnect
- Live Groq model discovery (`GET /api/v1/models`)
- Rate limiting (`express-rate-limit`) and health endpoint (`GET /health`)

## Setup & Run

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (copy `.env.example` to `.env` or set `ENV_PATH`):
   ```env
   PORT=3000
   GROQ_API_KEY=your_groq_api_key_here
   # Or comma-separated pool:
   # GROQ_API_KEYS=key1,key2,...
   ```
3. Start the server:
   ```bash
   npm start
   ```

## Endpoints

- `GET /health` — Returns proxy status and whether Groq credentials are loaded
- `GET /api/v1/models` — Returns active Groq chat models
- `POST /api/v1/chat/completions` — Proxies streaming (`stream: true`) and non-streaming Groq chat completions
