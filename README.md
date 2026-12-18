# Nourish — AI weight-loss & meal planner

Personalised 30-day meal plans, recipes, grocery lists in rupees, progress and habit tracking, and an AI food assistant.

- `public/index.html` — the app (single page)
- `public/shim.js` — sign-in, storage, AI and download glue to this server
- `server.js` — Express server: accounts (scrypt passwords, httpOnly session cookies), per-user storage in Postgres, and a proxy to the Anthropic API so the key never reaches the browser

## Environment variables

| Name | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `ANTHROPIC_API_KEY` | Your Anthropic API key (server only). Without it the app uses its built-in recipe library. |
| `ANTHROPIC_MODEL` | Model id, default `claude-sonnet-5-5` |
| `AI_DAILY_LIMIT` | AI calls per user per day, default 150 (one plan day = 1 call) |
| `SIGNUP_CODE` | Optional invite code required to create an account. Recommended, so strangers can't spend your API credit. |

## Run locally

```bash
npm install
DATABASE_URL=postgres://user@localhost/nourish ANTHROPIC_API_KEY=sk-ant-... npm start
```

Open http://localhost:3000.

## Deploy on Render

`render.yaml` creates a free Postgres database and a free web service in Singapore. Set `ANTHROPIC_API_KEY` (and optionally `SIGNUP_CODE`) in the Render dashboard.

Wellness and meal-planning tool, not medical advice. Nutrition values are estimates.
