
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
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || "";
const VERIFICATION_SECRET = process.env.VERIFICATION_SECRET || "";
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

if (Buffer.byteLength(VERIFICATION_SECRET, "utf8") < 32) {
  throw new Error(
    "VERIFICATION_SECRET must be set to a random value of at least 32 characters."
  );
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
      email_verified BOOLEAN NOT NULL DEFAULT FALSE,
      onboarding_completed BOOLEAN NOT NULL DEFAULT FALSE,
      onboarding_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
      cycle_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Preserve pre-existing accounts; all newly inserted users default to unverified.
  await pool.query(`
    ALTER TABLE bloom_users
    ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE
  `);
  await pool.query(`
    ALTER TABLE bloom_users
    ALTER COLUMN email_verified SET DEFAULT FALSE
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS bloom_email_verifications (
      user_id UUID PRIMARY KEY REFERENCES bloom_users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      resend_after TIMESTAMPTZ NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      send_count INTEGER NOT NULL DEFAULT 1,
      window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS bloom_email_verifications_expiry_idx
    ON bloom_email_verifications(expires_at)
  `);

  // Email delivery queue
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bloom_email_outbox (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES bloom_users(id) ON DELETE CASCADE,
      recipient_email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      encrypted_code TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      locked_until TIMESTAMPTZ,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processing', 'sent', 'failed')),
      sent_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(user_id)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS bloom_email_outbox_retry_idx
    ON bloom_email_outbox(next_attempt_at)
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

function verificationDigest(code) {
  return crypto.createHmac("sha256", VERIFICATION_SECRET).update(String(code)).digest("hex");
}// --------------------------------------------------
// EMAIL QUEUE ENCRYPTION
// --------------------------------------------------

const EMAIL_ENCRYPTION_KEY = Buffer.from(
  crypto.hkdfSync(
    "sha256",
    Buffer.from(VERIFICATION_SECRET, "utf8"),
    Buffer.from("bloom-email-outbox-v1"),
    Buffer.from("aes-256-gcm"),
    32
  )
);

function encryptVerificationCode(code) {
  const iv = crypto.randomBytes(12);

  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    EMAIL_ENCRYPTION_KEY,
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(String(code), "utf8"),
    cipher.final()
  ]);

  return {
    encryptedCode: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64")
  };
}

function decryptVerificationCode(encryptedCode, iv, authTag) {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    EMAIL_ENCRYPTION_KEY,
    Buffer.from(iv, "base64")
  );

  decipher.setAuthTag(Buffer.from(authTag, "base64"));

  return Buffer.concat([
    decipher.update(Buffer.from(encryptedCode, "base64")),
    decipher.final()
  ]).toString("utf8");
}async function enqueueVerificationEmail(client, userId, email, code) {
  const codeHash = verificationDigest(code);
  const encrypted = encryptVerificationCode(code);

  // Save the active verification code.
  await client.query(
    `INSERT INTO bloom_email_verifications
       (user_id, code_hash, expires_at, resend_after, attempts,
        send_count, window_started_at, created_at)
     VALUES (
       $1, $2,
       NOW() + INTERVAL '10 minutes',
       NOW() + INTERVAL '60 seconds',
       0, 1, NOW(), NOW()
     )
     ON CONFLICT (user_id) DO UPDATE SET
       code_hash = EXCLUDED.code_hash,
       expires_at = EXCLUDED.expires_at,
       resend_after = EXCLUDED.resend_after,
       attempts = 0,
       send_count = CASE
         WHEN bloom_email_verifications.window_started_at < NOW() - INTERVAL '1 hour'
         THEN 1
         ELSE bloom_email_verifications.send_count + 1
       END,
       window_started_at = CASE
         WHEN bloom_email_verifications.window_started_at < NOW() - INTERVAL '1 hour'
         THEN NOW()
         ELSE bloom_email_verifications.window_started_at
       END,
       created_at = NOW()`,
    [userId, codeHash]
  );

  // Save the encrypted email in the outbox.
  await client.query(
    `INSERT INTO bloom_email_outbox
       (id, user_id, recipient_email, code_hash,
        encrypted_code, iv, auth_tag, attempts,
        next_attempt_at, locked_until, status,
        sent_at, last_error, created_at, updated_at)
     VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       0, NOW(), NULL, 'pending',
       NULL, NULL, NOW(), NOW()
     )
     ON CONFLICT (user_id) DO UPDATE SET
       recipient_email = EXCLUDED.recipient_email,
       code_hash = EXCLUDED.code_hash,
       encrypted_code = EXCLUDED.encrypted_code,
       iv = EXCLUDED.iv,
       auth_tag = EXCLUDED.auth_tag,
       attempts = 0,
       next_attempt_at = NOW(),
       locked_until = NULL,
       status = 'pending',
       sent_at = NULL,
       last_error = NULL,
       updated_at = NOW()`,
    [
      crypto.randomUUID(),
      userId,
      email,
      codeHash,
      encrypted.encryptedCode,
      encrypted.iv,
      encrypted.authTag
    ]
  );
}


async function processEmailQueue() {
  const client = await pool.connect();
  let job = null;

  try {
    await client.query("BEGIN");

    await client.query(
      `UPDATE bloom_email_outbox
       SET status = 'failed',
           locked_until = NULL,
           last_error = COALESCE(last_error, 'Maximum delivery attempts reached.'),
           updated_at = NOW()
       WHERE status IN ('pending', 'processing')
         AND attempts >= 5
         AND (
           status = 'pending'
           OR locked_until IS NULL
           OR locked_until <= NOW()
         )`
    );

    const found = await client.query(
      `SELECT *
       FROM bloom_email_outbox
       WHERE attempts < 5
         AND (
           (status = 'pending' AND next_attempt_at <= NOW())
           OR
           (
             status = 'processing'
             AND (locked_until IS NULL OR locked_until <= NOW())
           )
         )
       ORDER BY next_attempt_at, created_at
       LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );

    if (found.rows.length) {
      const claimed = await client.query(
        `UPDATE bloom_email_outbox
         SET status = 'processing',
             attempts = attempts + 1,
             locked_until = NOW() + INTERVAL '2 minutes',
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [found.rows[0].id]
      );

      job = claimed.rows[0];
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  if (!job) return false;

  try {
    const active = await pool.query(
      `SELECT 1
       FROM bloom_email_verifications
       WHERE user_id = $1
         AND code_hash = $2
         AND expires_at > NOW()`,
      [job.user_id, job.code_hash]
    );

    if (!active.rows.length) {
      await pool.query(
        `DELETE FROM bloom_email_outbox
         WHERE id = $1 AND code_hash = $2`,
        [job.id, job.code_hash]
      );

      return true;
    }

    const code = decryptVerificationCode(
      job.encrypted_code,
      job.iv,
      job.auth_tag
    );

    await deliverVerificationEmail(job.recipient_email, code);

    await pool.query(
      `UPDATE bloom_email_outbox
       SET status = 'sent',
           sent_at = NOW(),
           encrypted_code = '',
           iv = '',
           auth_tag = '',
           locked_until = NULL,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1
         AND code_hash = $2
         AND status = 'processing'`,
      [job.id, job.code_hash]
    );

  } catch (error) {
    const attempts = Number(job.attempts);
    const failed = attempts >= 5;

    const delaySeconds = Math.min(
      60 * (2 ** (attempts - 1)),
      3600
    );

    await pool.query(
      `UPDATE bloom_email_outbox
       SET status = $3,
           next_attempt_at = NOW() + ($4 * INTERVAL '1 second'),
           locked_until = NULL,
           last_error = $5,
           updated_at = NOW()
       WHERE id = $1
         AND code_hash = $2
         AND status = 'processing'`,
      [
        job.id,
        job.code_hash,
        failed ? "failed" : "pending",
        delaySeconds,
        String(error.message || "Email delivery failed").slice(0, 500)
      ]
    );

    console.error(
      `Email job ${job.id} failed (attempt ${attempts}/5):`,
      error.message
    );
  }

  return true;
}


function runEmailQueueLoop() {
  processEmailQueue()
    .catch(error => {
      console.error("Email queue worker error:", error.message);
    })
    .finally(() => {
      setTimeout(runEmailQueueLoop, 5000);
    });
}

function safeEqualHex(left, right) {
  const a = Buffer.from(String(left || ""), "hex");
  const b = Buffer.from(String(right || ""), "hex");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

async function deliverVerificationEmail(email, code) {
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) throw new Error("Email delivery is not configured.");
  
const response = await fetch("https://api.resend.com/emails", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${RESEND_API_KEY}`,
    "Content-Type": "application/json"
  },
  signal: AbortSignal.timeout(15_000),
  body: JSON.stringify({
    from: RESEND_FROM_EMAIL,
    to: [email],
    subject: "Your BloomDaily verification code",
    text: `Your BloomDaily verification code is ${code}. It expires in 10 minutes. If you did not create this account, you can ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#43343a"><h1 style="color:#a56e82">Welcome to BloomDaily</h1><p>Use this code to verify your email address:</p><p style="font-size:32px;font-weight:700;letter-spacing:8px">${code}</p><p>This code expires in 10 minutes. If you did not create this account, you can ignore this email.</p></div>`
  })
});

  if (!response.ok) {
    const details = await response.text().catch(() => "");
    console.error("Resend delivery failed:", response.status, details.slice(0, 500));
    throw new Error("Email provider could not accept the message.");
  }
}

async function createVerificationCode(userId, email) {
  const code = String(crypto.randomInt(100000, 1000000));
  await pool.query(
    `INSERT INTO bloom_email_verifications
       (user_id, code_hash, expires_at, resend_after, attempts, send_count, window_started_at, created_at)
     VALUES ($1, $2, NOW() + INTERVAL '10 minutes', NOW() + INTERVAL '60 seconds', 0, 1, NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       code_hash=EXCLUDED.code_hash, expires_at=EXCLUDED.expires_at,
       resend_after=EXCLUDED.resend_after, attempts=0,
       send_count=CASE WHEN bloom_email_verifications.window_started_at < NOW() - INTERVAL '1 hour'
         THEN 1 ELSE bloom_email_verifications.send_count + 1 END,
       window_started_at=CASE WHEN bloom_email_verifications.window_started_at < NOW() - INTERVAL '1 hour'
         THEN NOW() ELSE bloom_email_verifications.window_started_at END,
       created_at=NOW()`,
    [userId, verificationDigest(code)]
  );
  await deliverVerificationEmail(email, code);
}

function publicUser(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name || "",
    onboardingCompleted: row.onboarding_completed,
    emailVerified: row.email_verified === true,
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

    if (req.user.email_verified !== true) {
      return res.status(403).json({
        error: "Please verify your email address to continue.",
        code: "EMAIL_NOT_VERIFIED",
        email: req.user.email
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

    if (user && user.email_verified !== true) {
      return res.json({ user: null, verificationRequired: true, email: user.email });
    }
    res.json({ user: user ? publicUser(user) : null });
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
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({
      error: "Enter a valid email address."
    });
  }

  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({
      error: "Password must be 8–128 characters."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const cred = passwordHash(password);
    const userId = crypto.randomUUID();
    const code = String(crypto.randomInt(100000, 1000000));

    await client.query(
      `INSERT INTO bloom_users
         (id, email, password_salt, password_hash, email_verified)
       VALUES ($1, $2, $3, $4, FALSE)`,
      [userId, email, cred.salt, cred.digest]
    );

    await enqueueVerificationEmail(client, userId, email, code);

    await client.query("COMMIT");

    return res.status(201).json({
      verificationRequired: true,
      email,
      delivery: "queued"
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (error.code === "23505") {
      return res.status(409).json({
        error: "An account with that email already exists. Please sign in."
      });
    }

    console.error("Register:", error.message);

    return res.status(500).json({
      error: "Could not create your account."
    });
  } finally {
    client.release();
  }
});

// AUTH: VERIFY EMAIL
app.post("/api/auth/verify-email", authLimiter, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: "Enter the six-digit code sent to your email." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      `SELECT u.*, v.code_hash, v.expires_at, v.attempts
       FROM bloom_users u JOIN bloom_email_verifications v ON v.user_id=u.id
       WHERE u.email=$1 FOR UPDATE OF u, v`,
      [email]
    );
    const row = found.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "That code is invalid or has expired." });
    }
    if (row.email_verified === true) {
      await client.query("COMMIT");
      const refreshed = await pool.query("SELECT * FROM bloom_users WHERE id=$1", [row.id]);
      await createSession(row.id, res);
      return res.json({ user: publicUser(refreshed.rows[0]) });
    }
    if (row.attempts >= 5) {
      await client.query("ROLLBACK");
      return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "That code has expired. Request a new one." });
    }
    if (!safeEqualHex(verificationDigest(code), row.code_hash)) {
      await client.query("UPDATE bloom_email_verifications SET attempts=attempts+1 WHERE user_id=$1", [row.id]);
      await client.query("COMMIT");
      return res.status(400).json({ error: "That code is incorrect. Please try again." });
    }

    await client.query("UPDATE bloom_users SET email_verified=TRUE WHERE id=$1", [row.id]);
    await client.query("DELETE FROM bloom_email_verifications WHERE user_id=$1", [row.id]);
    await client.query("COMMIT");
    const verified = await pool.query("SELECT * FROM bloom_users WHERE id=$1", [row.id]);
    await createSession(row.id, res);
    return res.json({ user: publicUser(verified.rows[0]) });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Verify email:", error.message);
    return res.status(500).json({ error: "Could not verify your email address." });
  } finally {
    client.release();
  }
});

// AUTH: RESEND VERIFICATION CODE
// AUTH: RESEND VERIFICATION CODE

app.post("/api/auth/resend-verification", authLimiter, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({
      error: "Enter a valid email address."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const found = await client.query(
      `SELECT id, email, email_verified
       FROM bloom_users
       WHERE email = $1
       FOR UPDATE`,
      [email]
    );

    const user = found.rows[0];

    if (!user || user.email_verified) {
      await client.query("COMMIT");

      return res.json({
        ok: true,
        message: "If the account needs verification, a code will be sent."
      });
    }

    const existing = await client.query(
      `SELECT resend_after, send_count, window_started_at
       FROM bloom_email_verifications
       WHERE user_id = $1
       FOR UPDATE`,
      [user.id]
    );

    const record = existing.rows[0];

    if (
      record &&
      new Date(record.resend_after).getTime() > Date.now()
    ) {
      await client.query("ROLLBACK");

      return res.status(429).json({
        error: "Please wait before requesting another code."
      });
    }

    if (
      record &&
      new Date(record.window_started_at).getTime() >
        Date.now() - 60 * 60_000 &&
      Number(record.send_count) >= 5
    ) {
      await client.query("ROLLBACK");

      return res.status(429).json({
        error: "You have reached the resend limit. Please try again later."
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));

    await enqueueVerificationEmail(client, user.id, user.email, code);

    await client.query("COMMIT");

    return res.json({
      ok: true,
      delivery: "queued",
      message: "If the account needs verification, a code will be sent."
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    console.error("Resend verification:", error.message);

    return res.status(500).json({
      error: "Could not process your request. Please try again later."
    });
  } finally {
    client.release();
  }
});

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

    if (user.email_verified !== true) {
      return res.status(403).json({
        error: "Please verify your email address before signing in.",
        code: "EMAIL_NOT_VERIFIED",
        email: user.email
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
           SET google_sub=$1, email_verified=TRUE
           WHERE id=$2
           RETURNING *`,
          [profile.sub, user.id]
        );

        user = updated.rows[0];
      }

    } else {
      const inserted = await pool.query(
        `INSERT INTO bloom_users
         (id,email,name,google_sub,email_verified)
         VALUES($1,$2,$3,$4,TRUE)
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

    if (user.email_verified !== true) {
      const verifiedGoogle = await pool.query(
        "UPDATE bloom_users SET email_verified=TRUE WHERE id=$1 RETURNING *",
        [user.id]
      );
      user = verifiedGoogle.rows[0];
      await pool.query("DELETE FROM bloom_email_verifications WHERE user_id=$1", [user.id]);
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
