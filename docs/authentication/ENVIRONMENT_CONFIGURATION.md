# Environment Configuration (Phase 3B)

Validated at startup by `src/config/env.validation.ts`:

| Variable | Required | Default | Notes |
| :--- | :---: | :--- | :--- |
| `NODE_ENV` | No | `development` | `development` \| `production` \| `test` |
| `PORT` | No | `4000` | API HTTP port |
| `HOST` | No | `0.0.0.0` | API bind host |
| `TRUST_PROXY` | No | `false` | Set `true` behind Render / Cloudflare proxy so `request.ip` is accurate |
| `DATABASE_URL` | **Yes** | — | PostgreSQL connection string |
| `JWT_ACCESS_SECRET` | **Yes** | — | In `production`, must be `>= 32` chars and not start with `change-me` |
| `JWT_ISSUER` | No | `whatsapi-backend` | JWT `iss` claim |
| `JWT_AUDIENCE` | No | `whatsapi-frontend` | JWT `aud` claim |
| `FRONTEND_URL` | No | `http://localhost:3000` | Primary frontend origin |
| `CORS_ALLOWED_ORIGINS` | No | `FRONTEND_URL` | Comma-separated allowed origins for CORS & cookie Origin check |
| `COOKIE_SECURE` | No | `false` (dev), forced `true` (prod) | Set `true` when serving over HTTPS |
| `COOKIE_SAME_SITE` | No | `lax` | `lax` \| `strict` \| `none` |
