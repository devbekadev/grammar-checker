# ClearType

ClearType is an AI-powered writing assistant with proofreading, professional, friendly, and concise editing styles. The page sends text to the local Node server, which calls OpenRouter; the OpenRouter API key is never sent to the browser.

## Run locally

1. Use Node.js 18 or newer.
2. Copy `.env.example` to `.env` and set `OPENROUTER_API_KEY` in `.env` to a newly rotated key. `.env` is ignored by Git. Alternatively, set the key in your shell; for PowerShell, use `$env:OPENROUTER_API_KEY = "your-key"`.
3. Run `npm start` and open <http://localhost:3000>.

Open the app through the Node server, not VS Code Live Server or a static host. Static hosts such as GitHub Pages cannot run the `/api/check` backend; deploy `server.js` to a Node-capable host to use the checker online.

You can optionally set `OPENROUTER_MODEL` (defaults to `openai/gpt-4o-mini`) and `PORT` (defaults to `3000`). Do not put a real API key in client-side code or commit it to source control.

Run the automated server/API contract tests with `npm test`. The API limits input to 10,000 characters and applies a per-IP limit of 30 checks per minute to help protect your OpenRouter usage.

## Deploy online

The included `render.yaml` configures a Node web service for Render. In Render, create a new Blueprint from this GitHub repository and deploy it. Add a newly rotated `OPENROUTER_API_KEY` when prompted or in the service's Environment settings; never put the key in this repository. Once deployed, open the service URL and check `/health` returns `{"ok":true}`.

The free Render plan may spin down after inactivity, so its first request can take a little longer. GitHub Pages cannot host the Node API.
