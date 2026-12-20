'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = Number(process.env.PORT) || 10000;
const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const CHAT_ID = (process.env.CHAT_ID || '').trim();
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');

// Trust Render's reverse proxy for accurate protocol/host headers
app.set('trust proxy', 1);

// Middleware
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

// Basic security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// Serve static frontend files from public/
app.use(express.static(path.join(__dirname, 'public')));

// -----------------------------------------------------------------------------
// PostgreSQL Database Setup
// -----------------------------------------------------------------------------
if (!DATABASE_URL) {
  console.warn('[DB] DATABASE_URL is not set. Persistent PostgreSQL storage is unavailable.');
}

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1')
        ? false
        : { rejectUnauthorized: false }
    })
  : null;

async function initDatabase() {
  if (!pool) return;

  const createTableSQL = `
    CREATE TABLE IF NOT EXISTS applications (
      id SERIAL PRIMARY KEY,
      application_id VARCHAR(32) UNIQUE NOT NULL,
      full_name VARCHAR(120) NOT NULL,
      phone VARCHAR(30) NOT NULL,
      email VARCHAR(160),
      loan_type VARCHAR(60) NOT NULL,
      amount NUMERIC(12, 2) NOT NULL,
      tenure_months INTEGER NOT NULL,
      monthly_income NUMERIC(12, 2) NOT NULL,
      employment_status VARCHAR(60) NOT NULL,
      purpose VARCHAR(240),
      consent_accepted BOOLEAN NOT NULL DEFAULT FALSE,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      stage VARCHAR(40) NOT NULL DEFAULT 'SUBMITTED',
      decided_by VARCHAR(64),
      decided_at TIMESTAMP WITH TIME ZONE,
      telegram_message_id BIGINT,
      idempotency_key VARCHAR(64) UNIQUE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS processed_callbacks (
      callback_id VARCHAR(128) PRIMARY KEY,
      application_id VARCHAR(32),
      action VARCHAR(20),
      processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_applications_phone ON applications(phone);
    CREATE INDEX IF NOT EXISTS idx_applications_status ON applications(status);
  `;

  await pool.query(createTableSQL);
  console.log('[DB] PostgreSQL tables verified and ready.');
}

// -----------------------------------------------------------------------------
// Telegram Bot API Helpers
// -----------------------------------------------------------------------------
function isTelegramConfigured() {
  return Boolean(BOT_TOKEN && CHAT_ID);
}

async function telegramRequest(method, payload) {
  if (!BOT_TOKEN) {
    throw new Error('BOT_TOKEN environment variable is not configured.');
  }

  const url = `https://api.telegram.org/bot${BOT_TOKEN}/${method}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({ ok: false, description: 'Invalid JSON from Telegram' }));
  if (!response.ok || !data.ok) {
    const desc = data && data.description ? data.description : `HTTP ${response.status}`;
    throw new Error(`Telegram API ${method} failed: ${desc}`);
  }
  return data.result;
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\s+/g, '');
  if (digits.length <= 4) return '****';
  return `${digits.slice(0, 4)}****${digits.slice(-2)}`;
}

function formatApplicationMessage(appRecord, heading = 'New Loan Application') {
  const statusEmoji =
    appRecord.status === 'APPROVED' ? '✅' :
    appRecord.status === 'REJECTED' ? '❌' : '🟡';

  const lines = [
    `<b>${escapeHtml(heading)}</b>`,
    ``,
    `<b>Application ID:</b> <code>${escapeHtml(appRecord.application_id)}</code>`,
    `<b>Status:</b> ${statusEmoji} ${escapeHtml(appRecord.status)}`,
    `<b>Applicant:</b> ${escapeHtml(appRecord.full_name)}`,
    `<b>Phone:</b> ${escapeHtml(maskPhone(appRecord.phone))}`,
    `<b>Product:</b> ${escapeHtml(appRecord.loan_type)}`,
    `<b>Amount:</b> ETB ${Number(appRecord.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    `<b>Term:</b> ${Number(appRecord.tenure_months)} months`,
    `<b>Monthly Income:</b> ETB ${Number(appRecord.monthly_income).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
    `<b>Employment:</b> ${escapeHtml(appRecord.employment_status)}`
  ];

  if (appRecord.purpose) {
    lines.push(`<b>Purpose:</b> ${escapeHtml(appRecord.purpose)}`);
  }

  if (appRecord.decided_at) {
    lines.push(`<b>Decision Time:</b> ${new Date(appRecord.decided_at).toISOString().replace('T', ' ').slice(0, 19)} UTC`);
  }

  return lines.join('\n');
}

async function sendAdminNotification(appRecord) {
  if (!isTelegramConfigured()) {
    console.warn('[Telegram] BOT_TOKEN or CHAT_ID missing; skipping notification.');
    return null;
  }

  const text = formatApplicationMessage(appRecord, 'New Loan Application Received');
  const replyMarkup = {
    inline_keyboard: [
      [
        { text: 'Approve', callback_data: `APPROVE:${appRecord.application_id}` },
        { text: 'Reject', callback_data: `REJECT:${appRecord.application_id}` }
      ]
    ]
  };

  try {
    const result = await telegramRequest('sendMessage', {
      chat_id: CHAT_ID,
      text,
      parse_mode: 'HTML',
      reply_markup: replyMarkup
    });
    return result && result.message_id ? result.message_id : null;
  } catch (err) {
    console.error('[Telegram] Failed to send admin notification:', err.message);
    return null;
  }
}

async function registerWebhookIfPossible() {
  if (!BOT_TOKEN) {
    console.warn('[Telegram] BOT_TOKEN not set; webhook registration skipped.');
    return;
  }
  if (!RENDER_EXTERNAL_URL) {
    console.log('[Telegram] RENDER_EXTERNAL_URL not set; skipping automatic webhook registration.');
    return;
  }

  const webhookUrl = `${RENDER_EXTERNAL_URL}/webhook`;
  try {
    await telegramRequest('setWebhook', {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query']
    });
    console.log(`[Telegram] Webhook registered successfully at ${webhookUrl}`);
  } catch (err) {
    console.error('[Telegram] Automatic webhook registration failed:', err.message);
  }
}

// -----------------------------------------------------------------------------
// Validation & Utility Helpers
// -----------------------------------------------------------------------------
function generateApplicationId() {
  const datePart = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `LN-${datePart}-${randomPart}`;
}

function validateApplicationInput(body) {
  const errors = [];

  const fullName = String(body.fullName || '').trim();
  const phone = String(body.phone || '').trim();
  const email = String(body.email || '').trim();
  const loanType = String(body.loanType || '').trim();
  const amount = Number(body.amount);
  const tenureMonths = Number(body.tenureMonths);
  const monthlyIncome = Number(body.monthlyIncome);
  const employmentStatus = String(body.employmentStatus || '').trim();
  const purpose = String(body.purpose || '').trim();
  const consentAccepted = body.consentAccepted === true || body.consentAccepted === 'true';

  if (fullName.length < 3 || fullName.length > 120) {
    errors.push('Full name must be between 3 and 120 characters.');
  }

  const normalizedPhone = phone.replace(/[\s\-()]/g, '');
  if (!/^\+?\d{9,15}$/.test(normalizedPhone)) {
    errors.push('Please provide a valid phone number (9 to 15 digits).');
  }

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push('Please provide a valid email address.');
  }

  const allowedLoanTypes = ['Personal Loan', 'Business Loan', 'Bill & Emergency Loan', 'Education Loan'];
  if (!allowedLoanTypes.includes(loanType)) {
    errors.push('Please select a valid loan product.');
  }

  if (!Number.isFinite(amount) || amount < 1000 || amount > 5000000) {
    errors.push('Loan amount must be between ETB 1,000 and ETB 5,000,000.');
  }

  if (!Number.isInteger(tenureMonths) || tenureMonths < 1 || tenureMonths > 60) {
    errors.push('Repayment term must be between 1 and 60 months.');
  }

  if (!Number.isFinite(monthlyIncome) || monthlyIncome < 500) {
    errors.push('Monthly income must be at least ETB 500.');
  }

  if (employmentStatus.length < 2 || employmentStatus.length > 60) {
    errors.push('Please select your employment status.');
  }

  if (purpose.length > 240) {
    errors.push('Loan purpose must be 240 characters or fewer.');
  }

  if (!consentAccepted) {
    errors.push('You must agree to the privacy disclosure and consent to submit.');
  }

  return {
    errors,
    data: {
      fullName,
      phone: normalizedPhone,
      email: email || null,
      loanType,
      amount,
      tenureMonths,
      monthlyIncome,
      employmentStatus,
      purpose: purpose || null,
      consentAccepted
    }
  };
}

// -----------------------------------------------------------------------------
// API Routes
// -----------------------------------------------------------------------------
app.get('/health', async (req, res) => {
  let dbStatus = 'unconfigured';
  if (pool) {
    try {
      await pool.query('SELECT 1');
      dbStatus = 'connected';
    } catch {
      dbStatus = 'error';
    }
  }

  res.status(200).json({
    status: 'ok',
    service: 'digital-lending-portal',
    database: dbStatus,
    telegramConfigured: isTelegramConfigured(),
    timestamp: new Date().toISOString()
  });
});

// Submit a new loan application
app.post('/api/applications', async (req, res) => {
  if (!pool) {
    return res.status(503).json({
      error: 'Database is not configured. Please attach PostgreSQL (DATABASE_URL) on Render.'
    });
  }

  const { errors, data } = validateApplicationInput(req.body || {});
  if (errors.length > 0) {
    return res.status(400).json({
      error: errors[0],
      errors
    });
  }

  // Prevent rapid duplicate submissions for the same phone + amount + loan type within 5 minutes
  const idempotencySeed = `${data.phone}|${data.loanType}|${data.amount}|${new Date().toISOString().slice(0, 15)}`;
  const idempotencyKey = crypto.createHash('sha256').update(idempotencySeed).digest('hex');

  const applicationId = generateApplicationId();

  try {
    const insertResult = await pool.query(
      `INSERT INTO applications (
        application_id, full_name, phone, email, loan_type, amount, tenure_months,
        monthly_income, employment_status, purpose, consent_accepted, status, stage, idempotency_key
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING','SUBMITTED',$12)
      RETURNING *`,
      [
        applicationId,
        data.fullName,
        data.phone,
        data.email,
        data.loanType,
        data.amount,
        data.tenureMonths,
        data.monthlyIncome,
        data.employmentStatus,
        data.purpose,
        data.consentAccepted,
        idempotencyKey
      ]
    );

    const record = insertResult.rows[0];

    // Send Telegram notification to administrator (non-blocking failure handling)
    const telegramMessageId = await sendAdminNotification(record);
    if (telegramMessageId) {
      await pool.query(
        'UPDATE applications SET telegram_message_id = $1, stage = $2, updated_at = NOW() WHERE application_id = $3',
        [telegramMessageId, 'UNDER_REVIEW', record.application_id]
      );
      record.stage = 'UNDER_REVIEW';
    }

    return res.status(201).json({
      message: 'Your loan application has been submitted successfully.',
      application: {
        applicationId: record.application_id,
        status: record.status,
        stage: record.stage,
        loanType: record.loan_type,
        amount: Number(record.amount),
        tenureMonths: record.tenure_months,
        createdAt: record.created_at
      }
    });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({
        error: 'A similar application was just submitted. Please wait a few minutes before submitting again.'
      });
    }
    console.error('[API] Error creating application:', err.message);
    return res.status(500).json({ error: 'Unable to save application right now. Please try again later.' });
  }
});

// Check application status by Application ID + Phone number
app.get('/api/applications/:applicationId', async (req, res) => {
  if (!pool) {
    return res.status(503).json({ error: 'Database is not configured.' });
  }

  const applicationId = String(req.params.applicationId || '').trim().toUpperCase();
  const phoneQuery = String(req.query.phone || '').trim().replace(/[\s\-()]/g, '');

  if (!applicationId || !phoneQuery) {
    return res.status(400).json({ error: 'Application ID and phone number are required.' });
  }

  try {
    const result = await pool.query(
      `SELECT application_id, full_name, loan_type, amount, tenure_months, status, stage, decided_at, created_at, updated_at
       FROM applications
       WHERE application_id = $1 AND phone = $2`,
      [applicationId, phoneQuery]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No matching application found. Please verify your Application ID and phone number.' });
    }

    const row = result.rows[0];
    return res.status(200).json({
      application: {
        applicationId: row.application_id,
        fullName: row.full_name,
        loanType: row.loan_type,
        amount: Number(row.amount),
        tenureMonths: row.tenure_months,
        status: row.status,
        stage: row.stage,
        decidedAt: row.decided_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      }
    });
  } catch (err) {
    console.error('[API] Error fetching application:', err.message);
    return res.status(500).json({ error: 'Unable to look up application status.' });
  }
});

// Manual secure webhook sync endpoint (useful right after deployment if needed)
app.post('/api/telegram/register-webhook', async (req, res) => {
  if (!isTelegramConfigured()) {
    return res.status(400).json({ error: 'BOT_TOKEN and CHAT_ID must be configured.' });
  }
  const baseUrl = RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`;
  const webhookUrl = `${baseUrl}/webhook`;

  try {
    await telegramRequest('setWebhook', {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query']
    });
    return res.status(200).json({ ok: true, webhookUrl });
  } catch (err) {
    console.error('[Telegram] Manual webhook registration error:', err.message);
    return res.status(502).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------------
// Telegram Webhook Endpoint (/webhook)
// -----------------------------------------------------------------------------
app.post('/webhook', async (req, res) => {
  const update = req.body;

  // Always acknowledge valid Telegram webhook deliveries promptly
  if (!update || typeof update !== 'object') {
    return res.status(400).send('Invalid update');
  }

  try {
    // 1. Handle Callback Queries (Approve / Reject Buttons)
    if (update.callback_query) {
      const cb = update.callback_query;
      const callbackId = String(cb.id || '');
      const fromChatId = cb.message && cb.message.chat ? String(cb.message.chat.id) : '';
      const fromUserId = cb.from ? String(cb.from.id) : '';
      const messageId = cb.message ? cb.message.message_id : null;
      const rawData = String(cb.data || '');

      // Verify administrator authorization
      const authorizedChat = String(CHAT_ID);
      if (!authorizedChat || (fromChatId !== authorizedChat && fromUserId !== authorizedChat)) {
        console.warn('[Telegram] Unauthorized callback attempt rejected.');
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: 'Unauthorized administrator action.',
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      // Parse action and application ID: e.g. "APPROVE:LN-261220-A1B2C3"
      const match = rawData.match(/^(APPROVE|REJECT):(LN-[A-Z0-9-]+)$/);
      if (!match) {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: 'Invalid action payload.',
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      const action = match[1];
      const applicationId = match[2];
      const newStatus = action === 'APPROVE' ? 'APPROVED' : 'REJECTED';

      if (!pool) {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: 'Database unavailable.',
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      // Prevent duplicate callback processing
      const cbInsert = await pool.query(
        `INSERT INTO processed_callbacks (callback_id, application_id, action)
         VALUES ($1, $2, $3)
         ON CONFLICT (callback_id) DO NOTHING
         RETURNING callback_id`,
        [callbackId, applicationId, action]
      );

      if (cbInsert.rows.length === 0) {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: 'This action was already processed.'
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      // Check existing application record
      const existingResult = await pool.query(
        'SELECT * FROM applications WHERE application_id = $1',
        [applicationId]
      );

      if (existingResult.rows.length === 0) {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: 'Application not found in database.',
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      const existing = existingResult.rows[0];
      if (existing.status !== 'PENDING') {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: `Application is already ${existing.status}.`,
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      // Update application status in PostgreSQL
      const updatedResult = await pool.query(
        `UPDATE applications
         SET status = $1, stage = $2, decided_by = $3, decided_at = NOW(), updated_at = NOW()
         WHERE application_id = $4
         RETURNING *`,
        [newStatus, 'DECISION_MADE', fromUserId || fromChatId, applicationId]
      );

      const updated = updatedResult.rows[0];

      // Answer Telegram callback query immediately
      await telegramRequest('answerCallbackQuery', {
        callback_query_id: callbackId,
        text: `Application ${applicationId} marked as ${newStatus}.`
      }).catch((err) => console.error('[Telegram] answerCallbackQuery error:', err.message));

      // Edit the original Telegram message to reflect the final decision and remove buttons
      if (messageId) {
        const heading =
          newStatus === 'APPROVED'
            ? 'Loan Application APPROVED'
            : 'Loan Application REJECTED';

        await telegramRequest('editMessageText', {
          chat_id: fromChatId,
          message_id: messageId,
          text: formatApplicationMessage(updated, heading),
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] }
        }).catch((err) => console.error('[Telegram] editMessageText error:', err.message));
      }

      console.log(`[Telegram] ${applicationId} updated to ${newStatus}`);
      return res.status(200).json({ ok: true });
    }

    // 2. Handle simple administrator commands like /start or /status
    if (update.message && update.message.text) {
      const chatId = String(update.message.chat.id);
      const text = String(update.message.text).trim();

      if (chatId === String(CHAT_ID) && text === '/start') {
        await telegramRequest('sendMessage', {
          chat_id: chatId,
          text: '<b>Admin Notification Bot Active</b>\nNew loan applications will appear here with Approve and Reject buttons.',
          parse_mode: 'HTML'
        }).catch((err) => console.error('[Telegram] /start reply error:', err.message));
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[Webhook] Processing error:', err.message);
    return res.status(200).json({ ok: true });
  }
});

// Fallback to SPA index.html for unknown non-API GET routes
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found.' });
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start Server
async function start() {
  try {
    await initDatabase();
  } catch (err) {
    console.error('[DB] Initialization error:', err.message);
  }

  app.listen(PORT, '0.0.0.0', async () => {
    console.log(`[Server] Listening on http://0.0.0.0:${PORT}`);
    await registerWebhookIfPossible();
  });
}

start();
