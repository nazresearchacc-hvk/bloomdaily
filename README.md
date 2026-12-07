# Bloom — menstrual wellness companion

Bloom uses a split deployment:

- **Cloudflare Pages** serves the static website from `public/`.
- **Cloudflare Pages Functions** proxies `/api/*` requests to the Render API so browser cookies remain same-origin.
- **Render Web Service** runs the Express API (`server.js`).
- **Render PostgreSQL** stores accounts, sessions, onboarding profiles, and each user's cycle/journal data.
- **Google OAuth** provides optional Google sign-in; **Groq** powers Bloom AI.

## Local development

1. Create a PostgreSQL database (local PostgreSQL or a hosted database).
2. Copy `.env.example` to `.env` and set `DATABASE_URL`.
3. Set `FRONTEND_URL=http://localhost:8000` and `GOOGLE_REDIRECT_URI=http://localhost:8000/api/auth/google/callback` if using Google locally.
4. Add your own Google OAuth and Groq credentials if you want those features.
5. Run:

   ```bash
   npm install
   npm start
   ```

6. Open `http://localhost:8000`.

The server creates the required PostgreSQL tables on startup.

## Deploy the backend to Render

1. Push this project to a private GitHub repository.
2. In Render, create a **PostgreSQL** database. Copy its **Internal Database URL**.
3. Create a **Web Service** from the repository.
   - Runtime: Node
   - Build command: `npm install`
   - Start command: `npm start`
4. Add these environment variables to the Render web service:

   | Key | Value |
   |---|---|
   | `NODE_ENV` | `production` |
   | `DATABASE_URL` | Render PostgreSQL Internal Database URL |
   | `FRONTEND_URL` | Your Cloudflare Pages URL, e.g. `https://bloom.pages.dev` |
   | `GOOGLE_CLIENT_ID` | Your Google OAuth client ID |
   | `GOOGLE_CLIENT_SECRET` | Your Google OAuth client secret |
   | `GOOGLE_REDIRECT_URI` | `https://YOUR-PAGES-DOMAIN/api/auth/google/callback` |
   | `GROQ_API_KEY` | Your Groq API key (optional) |
   | `GROQ_MODEL` | `openai/gpt-oss-20b` |

5. Deploy and copy the Render service URL, e.g. `https://bloom-api.onrender.com`.

## Deploy the frontend to Cloudflare Pages

1. In Cloudflare, open **Workers & Pages → Create → Pages → Connect to Git**.
2. Select the GitHub repository.
3. Set the build command to blank / no build command.
4. Set the build output directory to `public`.
5. Add a Pages environment variable:
   - `RENDER_API_URL` = your Render service URL, with no trailing slash, e.g. `https://bloom-api.onrender.com`
6. Deploy. The `functions/api/[[path]].js` Pages Function proxies all `/api/*` requests to Render.
7. Set the deployed Pages URL as `FRONTEND_URL` in Render, then redeploy the Render service.

The Cloudflare Pages URL is the public website. The Render URL is the private-facing API origin used by the Pages Function.

## Google OAuth setup

In Google Cloud Console, configure an OAuth 2.0 Client ID for a **Web application**. Add this exact authorized redirect URI (replace with your real Pages domain):

`https://YOUR-PAGES-DOMAIN/api/auth/google/callback`

The callback is proxied by Cloudflare Pages to Render. Put the client ID, client secret, and the same redirect URI in Render environment variables. Never commit the client secret to GitHub or put it in frontend JavaScript.

## Data and privacy behavior

- Sign-up and sign-in are separate from the first-time onboarding screen.
- Users who completed onboarding go directly to Bloom after later sign-ins.
- Passwords are stored as salted scrypt hashes, not plaintext.
- Sessions are stored in PostgreSQL and delivered in an HttpOnly cookie.
- Cycle settings, period dates, and daily journal logs in the app state sync to that account's PostgreSQL record. A local browser copy is retained as a cache; the cloud copy takes precedence when it exists.
- Bloom AI chat history remains in that browser's local storage. User messages sent to Bloom AI are processed by Groq.
- Cycle and journal data are sensitive. Restrict database access, use HTTPS, keep credentials private, configure backups, and publish a clear privacy policy before inviting real users. This starter does not yet implement account deletion/export, email verification, password reset, or application-level encryption of health records.

## Important

Do not use the sample `.env.example` values as real credentials. Keep `.env` out of Git. Use a paid/persistent database plan for real users; free database tiers may have storage, expiry, or availability limits. Test account creation, sign-in, Google OAuth, onboarding, and cross-device sync before launch.
