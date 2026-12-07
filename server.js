
"use strict";

require("dotenv").config();

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");

const app = express();

const PORT = Number(process.env.PORT) || 8000;
const COOKIE = "bloom_session";
const SESSION_DAYS = 30;

const DATABASE_URL = process.env.DATABASE_URL;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";

const FRONTEND_URL = (
  process.env.FRONTEND_URL || "http://localhost:8000"
).replace(/\/+$/, "");

const ALLOWED_ORIGINS = FRONTEND_URL
  .split(",")
  .map(origin => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is required.");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes("render.com")
    ? { rejectUnauthorized: false }
    : undefined
});

// --------------------------------------------------
// APP CONFIGURATION
// --------------------------------------------------

app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(express.json({ limit: "256kb" }));

// --------------------------------------------------
// CORS: CLOUDFLARE FRONTEND <-> RENDER BACKEND
// --------------------------------------------------

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (origin && ALLOWED_ORIGINS.includes(origin.replace(/\/+$/, ""))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, OPTIONS"
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization"
    );
    res.setHeader("Access-Control-Max-Age", "86400");
  }

  if (req.method === "OPTIONS") {
    if (!origin || !ALLOWED_ORIGINS.includes(origin.replace(/\/+$/, ""))) {
      return res.sendStatus(403);
    }

    return res.sendStatus(204);
  }

  next();
});

// --------------------------------------------------
// RATE LIMITING
// --------------------------------------------------

app.use(
  "/api/",
  rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: "draft-7",
    legacyHeaders: false
  })
);

const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

// --------------------------------------------------
// DATABASE INITIALIZATION
// --------------------------------------------------

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bloom_users (
      id UUID PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      password_salt TEXT,
      password_hash TEXT,
      google_sub TEXT UNIQUE,
      onboarding_completed BOOLEAN NOT NULL DEFAULT FALSE,
      onboarding_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
      cycle_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bloom_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES bloom_users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS bloom_sessions_expiry_idx
    ON bloom_sessions(expires_at)
  `);

  console.log("BloomDaily database initialized.");
}

// --------------------------------------------------
// AUTHENTICATION HELPERS
// --------------------------------------------------

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function passwordHash(
  password,
  salt = crypto.randomBytes(16).toString("hex")
) {
  return {
    salt,
    digest: crypto.scryptSync(password, salt, 64).toString("hex")
  };
}

function passwordMatches(password, user) {
  if (!user.password_salt || !user.password_hash) {
    return false;
  }

  const candidate = crypto.scryptSync(
    password,
    user.password_salt,
    64
  );

  const saved = Buffer.from(user.password_hash, "hex");

  return (
    saved.length === candidate.length &&
    crypto.timingSafeEqual(candidate, saved)
  );
}

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name || "",
    onboardingCompleted: row.onboarding_completed,
    onboardingProfile: row.onboarding_profile || {}
  };
}

// --------------------------------------------------
// COOKIE HELPERS
// --------------------------------------------------

function setCookie(res, name, value, maxAge) {
  const production = process.env.NODE_ENV === "production";

  const sameSite = production ? "None" : "Lax";

  res.append(
    "Set-Cookie",
    `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=${maxAge}${production ? "; Secure" : ""}`
  );
}

function readCookie(req, name) {
  const pair = (req.headers.cookie || "")
    .split(";")
    .map(x => x.trim())
    .find(x => x.startsWith(name + "="));

  if (!pair) return "";

  try {
    return decodeURIComponent(pair.slice(name.length + 1));
  } catch {
    return "";
  }
}

async function createSession(userId, res) {
  const token = crypto.randomBytes(32).toString("base64url");

  const expires = new Date(
    Date.now() + SESSION_DAYS * 86400_000
  );

  await pool.query(
    `INSERT INTO bloom_sessions(token_hash,user_id,expires_at)
     VALUES($1,$2,$3)`,
    [hash(token), userId, expires]
  );

  setCookie(res, COOKIE, token, SESSION_DAYS * 86400);
}

async function currentUser(req) {
  const token = readCookie(req, COOKIE);

  if (!token) return null;

  const result = await pool.query(
    `SELECT u.*
     FROM bloom_sessions s
     JOIN bloom_users u ON u.id = s.user_id
     WHERE s.token_hash = $1
     AND s.expires_at > NOW()`,
    [hash(token)]
  );

  return result.rows[0] || null;
}

async function requireAuth(req, res, next) {
  try {
    req.user = await currentUser(req);

    if (!req.user) {
      return res.status(401).json({
        error: "Please sign in to continue."
      });
    }

    next();
  } catch (error) {
    console.error("Auth check:", error.message);

    res.status(500).json({
      error: "Could not verify your session."
    });
  }
}

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");

    res.json({
      ok: true,
      database: "connected",
      aiConfigured: Boolean(GROQ_API_KEY)
    });
  } catch (error) {
    console.error("Health check:", error.message);

    res.status(503).json({
      ok: false,
      database: "unavailable"
    });
  }
});

// --------------------------------------------------
// AUTH: CURRENT USER
// --------------------------------------------------

app.get("/api/auth/me", async (req, res) => {
  try {
    const user = await currentUser(req);

    res.json({
      user: user ? publicUser(user) : null
    });
  } catch (error) {
    console.error(error.message);

    res.status(500).json({
      error: "Could not load account."
    });
  }
});

// --------------------------------------------------
// AUTH: REGISTER
// --------------------------------------------------

app.post("/api/auth/register", authLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();

    const password = String(req.body?.password || "");

    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254
    ) {
      return res.status(400).json({
        error: "Enter a valid email address."
      });
    }

    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({
        error: "Password must be 8–128 characters."
      });
    }

    const cred = passwordHash(password);

    const result = await pool.query(
      `INSERT INTO bloom_users
       (id,email,password_salt,password_hash)
       VALUES($1,$2,$3,$4)
       RETURNING *`,
      [
        crypto.randomUUID(),
        email,
        cred.salt,
        cred.digest
      ]
    );

    await createSession(result.rows[0].id, res);

    res.status(201).json({
      user: publicUser(result.rows[0])
    });

  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        error: "An account with that email already exists. Please sign in."
      });
    }

    console.error("Register:", error.message);

    res.status(500).json({
      error: "Could not create your account."
    });
  }
});

// --------------------------------------------------
// AUTH: LOGIN
// --------------------------------------------------

app.post("/api/auth/login", authLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();

    const password = String(req.body?.password || "");

    const result = await pool.query(
      "SELECT * FROM bloom_users WHERE email=$1",
      [email]
    );

    const user = result.rows[0];

    if (
      !user ||
      password.length > 128 ||
      !passwordMatches(password, user)
    ) {
      return res.status(401).json({
        error: "Email or password is incorrect."
      });
    }

    await createSession(user.id, res);

    res.json({
      user: publicUser(user)
    });

  } catch (error) {
    console.error("Login:", error.message);

    res.status(500).json({
      error: "Could not sign in."
    });
  }
});

// --------------------------------------------------
// AUTH: LOGOUT
// --------------------------------------------------

app.post("/api/auth/logout", async (req, res) => {
  try {
    const token = readCookie(req, COOKIE);

    if (token) {
      await pool.query(
        "DELETE FROM bloom_sessions WHERE token_hash=$1",
        [hash(token)]
      );
    }

    setCookie(res, COOKIE, "", 0);

    res.json({ ok: true });

  } catch (error) {
    console.error(error.message);

    res.status(500).json({
      error: "Could not sign out."
    });
  }
});

// --------------------------------------------------
// GOOGLE OAUTH
// --------------------------------------------------

app.get("/api/auth/google", (req, res) => {
  if (
    !process.env.GOOGLE_CLIENT_ID ||
    !process.env.GOOGLE_CLIENT_SECRET
  ) {
    return res.status(503).send(
      "Google sign-in is not configured yet."
    );
  }

  const state = crypto.randomBytes(24).toString("hex");

  setCookie(res, "bloom_oauth_state", state, 600);

  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI ||
    `${req.protocol}://${req.get("host")}/api/auth/google/callback`;

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account"
  });

  res.redirect(
    `https://accounts.google.com/o/oauth2/v2/auth?${params}`
  );
});

app.get("/api/auth/google/callback", async (req, res) => {
  try {
    const stateCookie = readCookie(req, "bloom_oauth_state");

    if (
      !req.query.code ||
      !req.query.state ||
      !stateCookie ||
      req.query.state !== stateCookie
    ) {
      return res.status(400).send(
        "Google sign-in could not be verified. Please try again."
      );
    }

    setCookie(res, "bloom_oauth_state", "", 0);

    const redirectUri =
      process.env.GOOGLE_REDIRECT_URI ||
      `${req.protocol}://${req.get("host")}/api/auth/google/callback`;

    const tokenResponse = await fetch(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: new URLSearchParams({
          code: String(req.query.code),
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: "authorization_code"
        })
      }
    );

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || !tokenData.access_token) {
      throw new Error("Google token exchange failed");
    }

    const profileResponse = await fetch(
      "https://www.googleapis.com/oauth2/v3/userinfo",
      {
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`
        }
      }
    );

    const profile = await profileResponse.json();

    if (
      !profileResponse.ok ||
      !profile.sub ||
      !profile.email ||
      profile.email_verified !== true
    ) {
      throw new Error("Google account email is not verified");
    }

    const existing = await pool.query(
      `SELECT * FROM bloom_users
       WHERE google_sub=$1 OR email=$2
       LIMIT 1`,
      [
        profile.sub,
        String(profile.email).toLowerCase()
      ]
    );

    let user;

    if (existing.rows[0]) {
      user = existing.rows[0];

      if (!user.google_sub) {
        const updated = await pool.query(
          `UPDATE bloom_users
           SET google_sub=$1
           WHERE id=$2
           RETURNING *`,
          [profile.sub, user.id]
        );

        user = updated.rows[0];
      }

    } else {
      const inserted = await pool.query(
        `INSERT INTO bloom_users
         (id,email,name,google_sub)
         VALUES($1,$2,$3,$4)
         RETURNING *`,
        [
          crypto.randomUUID(),
          String(profile.email).toLowerCase(),
          String(profile.name || "").slice(0, 80),
          profile.sub
        ]
      );

      user = inserted.rows[0];
    }

    await createSession(user.id, res);

    res.redirect(FRONTEND_URL);

  } catch (error) {
    console.error("Google OAuth:", error.message);

    res.redirect(`${FRONTEND_URL}/?auth_error=google`);
  }
});

// --------------------------------------------------
// ONBOARDING
// --------------------------------------------------

app.post("/api/onboarding", requireAuth, async (req, res) => {
  try {
    const name = String(req.body?.name || "")
      .trim()
      .slice(0, 50);

    const focus = [
      "cycle_tracking",
      "symptom_awareness",
      "wellbeing",
      "learning"
    ].includes(req.body?.focus)
      ? req.body.focus
      : "cycle_tracking";

    if (name.length < 1) {
      return res.status(400).json({
        error: "Please enter the name you'd like Bloom to use."
      });
    }

    const profile = {
      focus,
      completedAt: new Date().toISOString()
    };

    const result = await pool.query(
      `UPDATE bloom_users
       SET name=$1,
           onboarding_profile=$2,
           onboarding_completed=TRUE
       WHERE id=$3
       RETURNING *`,
      [name, profile, req.user.id]
    );

    res.json({
      user: publicUser(result.rows[0])
    });

  } catch (error) {
    console.error("Onboarding:", error.message);

    res.status(500).json({
      error: "Could not save onboarding details."
    });
  }
});

// --------------------------------------------------
// CYCLE DATA: LOAD
// --------------------------------------------------

app.get("/api/data", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT cycle_data FROM bloom_users WHERE id=$1",
      [req.user.id]
    );

    res.json({
      data: result.rows[0]?.cycle_data || {}
    });

  } catch (error) {
    console.error("Read data:", error.message);

    res.status(500).json({
      error: "Could not load your saved cycle data."
    });
  }
});

// --------------------------------------------------
// CYCLE DATA: SAVE
// --------------------------------------------------

app.put("/api/data", requireAuth, async (req, res) => {
  try {
    const data = req.body?.data;

    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      JSON.stringify(data).length > 180_000
    ) {
      return res.status(400).json({
        error: "Your cycle data is invalid or too large."
      });
    }

    await pool.query(
      "UPDATE bloom_users SET cycle_data=$1 WHERE id=$2",
      [data, req.user.id]
    );

    res.json({
      ok: true,
      savedAt: new Date().toISOString()
    });

  } catch (error) {
    console.error("Save data:", error.message);

    res.status(500).json({
      error: "Could not sync your data to the cloud."
    });
  }
});

// --------------------------------------------------
// BLOOM AI
// --------------------------------------------------

const SYSTEM_PROMPT = `
You are Bloom AI, a warm, respectful educational assistant
inside a menstrual-cycle tracking app.

Give clear, nonjudgmental, evidence-informed general information.

You are not a clinician:
- Do not diagnose.
- Do not claim certainty.
- Do not prescribe medication.
- Do not present calendar estimates as contraception or proof of ovulation.
- Explain uncertainty.
- Recommend qualified care for persistent, severe, unusual,
  or worrying symptoms.

For urgent symptoms such as very heavy bleeding, fainting,
severe sudden pelvic pain, chest pain, trouble breathing,
or possible pregnancy with severe pain or bleeding,
advise urgent medical care.

Do not shame users.
Keep answers concise and supportive.
`;

app.post("/api/chat", requireAuth, async (req, res) => {
  if (!GROQ_API_KEY) {
    return res.status(503).json({
      error: "Bloom AI is not configured yet."
    });
  }

  const body = req.body || {};

  if (
    !Array.isArray(body.messages) ||
    !body.messages.length ||
    body.messages.length > 20
  ) {
    return res.status(400).json({
      error: "Invalid conversation."
    });
  }

  const messages = body.messages.map(message => ({
    role: message?.role,
    content:
      typeof message?.content === "string"
        ? message.content.trim().slice(0, 2000)
        : ""
  }));

  if (
    messages.some(
      message =>
        !["user", "assistant"].includes(message.role) ||
        !message.content
    ) ||
    messages.at(-1).role !== "user"
  ) {
    return res.status(400).json({
      error: "Invalid message."
    });
  }

  try {
    const upstream = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: GROQ_MODEL,
          temperature: 0.5,
          max_tokens: 900,
          messages: [
            {
              role: "system",
              content: SYSTEM_PROMPT
            },
            ...messages
          ]
        })
      }
    );

    const data = await upstream.json().catch(() => ({}));

    if (!upstream.ok) {
      return res.status(502).json({
        error: "Bloom AI could not complete that request. Check your Groq configuration."
      });
    }

    const reply = data.choices?.[0]?.message?.content;

    if (typeof reply !== "string" || !reply.trim()) {
      return res.status(502).json({
        error: "Bloom AI returned an empty response."
      });
    }

    res.json({
      reply: reply.trim()
    });

  } catch (error) {
    console.error("Groq:", error.message);

    res.status(502).json({
      error: "Could not reach Bloom AI."
    });
  }
});

// --------------------------------------------------
// STATIC FRONTEND (OPTIONAL)
// --------------------------------------------------

app.use(
  express.static(path.join(__dirname, "public"), {
    dotfiles: "ignore",
    index: "index.html"
  })
);

app.get("/{*splat}", (_req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

initializeDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`BloomDaily API ready on port ${PORT}`);
    });
  })
  .catch(error => {
    console.error(
      "Database startup failed:",
      error.message
    );

    process.exit(1);
  });
