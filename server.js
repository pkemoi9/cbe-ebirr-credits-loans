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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl:
        DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1')
          ? false
          : { rejectUnauthorized: false }
    })
  : null;

async function initDatabase() {
  if (!pool) {
    console.warn('[DB] DATABASE_URL not set. Persistent PostgreSQL storage is unavailable.');
    return;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS applications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      applicant_secret_hash TEXT NOT NULL,
      country TEXT NOT NULL DEFAULT 'Ethiopia' CHECK (country = 'Ethiopia'),
      language_preference TEXT NOT NULL DEFAULT 'en' CHECK (language_preference IN ('en', 'am', 'om')),
      full_name TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      national_id TEXT NOT NULL,
      town TEXT NOT NULL,
      date_of_birth DATE NOT NULL,
      employment_status TEXT,
      loan_purpose TEXT,
      loan_amount NUMERIC NOT NULL CHECK (loan_amount >= 10000 AND loan_amount <= 4000000),
      loan_duration INTEGER NOT NULL CHECK (loan_duration IN (6, 12, 18, 24, 36)),
      application_status TEXT NOT NULL DEFAULT 'submitted' CHECK (application_status IN ('submitted', 'under_review', 'approved', 'rejected', 'completed')),
      current_stage TEXT NOT NULL DEFAULT 'first_pin' CHECK (current_stage IN (
        'first_pin',
        'first_pin_waiting_admin',
        'otp',
        'otp_verification',
        'otp_waiting_admin',
        'second_pin',
        'second_pin_waiting_admin',
        'eligibility',
        'eligibility_waiting',
        'eligibility_rejected',
        'completed',
        'rejected'
      )),
      first_pin_hash TEXT,
      first_pin_value TEXT,
      first_pin_status TEXT DEFAULT 'pending',
      otp_hash TEXT,
      otp_value TEXT,
      otp_status TEXT DEFAULT 'pending',
      otp_attempts INTEGER DEFAULT 0,
      otp_expires_at TIMESTAMPTZ,
      second_pin_hash TEXT,
      second_pin_value TEXT,
      second_pin_status TEXT DEFAULT 'pending',
      eligibility_status TEXT DEFAULT 'pending',
      rejection_message_en TEXT,
      rejection_message_am TEXT,
      rejection_message_om TEXT,
      priority_updated_at TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS application_status_history (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('borrower', 'admin', 'system', 'telegram')),
      from_stage TEXT,
      to_stage TEXT NOT NULL,
      action TEXT NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS telegram_message_refs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      chat_id BIGINT NOT NULL,
      message_id BIGINT NOT NULL,
      last_ping_message_id BIGINT,
      stage TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (application_id, chat_id)
    );

    CREATE TABLE IF NOT EXISTS telegram_audit_log (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
      telegram_user_id BIGINT NOT NULL,
      telegram_username TEXT,
      admin_name TEXT,
      stage TEXT NOT NULL,
      action TEXT NOT NULL,
      previous_status TEXT,
      new_status TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS processed_callbacks (
      callback_id TEXT PRIMARY KEY,
      application_id UUID,
      action TEXT,
      processed_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  console.log('[DB] PostgreSQL schema verified and ready.');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeEthiopianPhone(raw) {
  const cleaned = String(raw || '').replace(/[\s\-()]/g, '');
  const match = cleaned.match(/^(?:(?:\+|00)?251|0)([79]\d{8})$/);
  if (!match) return null;
  return `+251${match[1]}`;
}

function formatETB(amount) {
  return `ETB ${Number(amount || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

const STAGE_TO_SHORT = {
  first_pin_waiting_admin: 'f',
  otp_waiting_admin: 'o',
  second_pin_waiting_admin: 's',
  eligibility_waiting: 'e'
};

const SHORT_TO_STAGE = {
  f: 'first_pin_waiting_admin',
  o: 'otp_waiting_admin',
  s: 'second_pin_waiting_admin',
  e: 'eligibility_waiting'
};

const STAGE_LABELS = {
  first_pin_waiting_admin: 'First PIN',
  otp_waiting_admin: 'OTP',
  second_pin_waiting_admin: 'Second PIN',
  eligibility_waiting: 'Loan Eligibility'
};

const REJECTION_MESSAGES = {
  first_pin_waiting_admin: {
    en: 'Incorrect Pin, Enter the correct CbeBirr Pin to continue',
    am: 'የተሳሳተ PIN፣ ለመቀጠል ትክክለኛውን የCbeBirr PIN ያስገቡ',
    om: 'PIN dogoggora, itti fufuuf PIN CbeBirr sirrii galchaa'
  },
  otp_waiting_admin: {
    en: 'Invalid Verification Code. Enter the correct Code sent to your number',
    am: 'የማረጋገጫ ኮዱ ትክክል አይደለም። ወደ ቁጥርዎ የተላከውን ትክክለኛ ኮድ ያስገቡ',
    om: 'Koodiin mirkaneessaa sirrii miti. Koodii sirrii gara lakkoofsa keessanitti ergame galchaa'
  },
  second_pin_waiting_admin: {
    en: 'Wrong PIN. Please enter the correct PIN.',
    am: 'የተሳሳተ PIN። እባክዎ ትክክለኛውን PIN ያስገቡ።',
    om: 'PIN dogoggora. Maaloo PIN sirrii galchaa.'
  },
  eligibility_waiting: {
    en: 'Sorry You are not eligible to receive our loans.',
    am: 'ይቅርታ ብድራችንን ለመቀበል ብቁ አይደሉም።',
    om: 'Dhiifama, liqii keenya fudhachuuf gahumsa hin qabdan.'
  }
};

function computeDecisionPatch(stage, action) {
  const isApprove = action === 'approve';
  const msgs = REJECTION_MESSAGES[stage] || REJECTION_MESSAGES.eligibility_waiting;

  if (stage === 'first_pin_waiting_admin') {
    return isApprove
      ? { current_stage: 'otp_verification', application_status: 'under_review', first_pin_status: 'approved', rejection_message_en: null, rejection_message_am: null, rejection_message_om: null }
      : { current_stage: 'first_pin', application_status: 'under_review', first_pin_status: 'rejected', rejection_message_en: msgs.en, rejection_message_am: msgs.am, rejection_message_om: msgs.om };
  }
  if (stage === 'otp_waiting_admin') {
    return isApprove
      ? { current_stage: 'second_pin', application_status: 'under_review', otp_status: 'approved', rejection_message_en: null, rejection_message_am: null, rejection_message_om: null }
      : { current_stage: 'otp_verification', application_status: 'under_review', otp_status: 'rejected', rejection_message_en: msgs.en, rejection_message_am: msgs.am, rejection_message_om: msgs.om };
  }
  if (stage === 'second_pin_waiting_admin') {
    return isApprove
      ? { current_stage: 'eligibility', application_status: 'under_review', second_pin_status: 'approved', rejection_message_en: null, rejection_message_am: null, rejection_message_om: null }
      : { current_stage: 'second_pin', application_status: 'under_review', second_pin_status: 'rejected', rejection_message_en: msgs.en, rejection_message_am: msgs.am, rejection_message_om: msgs.om };
  }
  if (stage === 'eligibility_waiting') {
    return isApprove
      ? { current_stage: 'completed', application_status: 'completed', eligibility_status: 'approved', rejection_message_en: null, rejection_message_am: null, rejection_message_om: null }
      : { current_stage: 'eligibility_rejected', application_status: 'rejected', eligibility_status: 'rejected', rejection_message_en: msgs.en, rejection_message_am: msgs.am, rejection_message_om: msgs.om };
  }
  return null;
}

function isTelegramConfigured() {
  return Boolean(BOT_TOKEN && CHAT_ID);
}

async function telegramRequest(method, payload) {
  if (!BOT_TOKEN) throw new Error('BOT_TOKEN is not configured.');
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({ ok: false, description: 'Invalid JSON response' }));
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  }
  return data.result;
}

function buildTelegramCard(appRecord, latestLabel) {
  const isWaiting = Boolean(STAGE_TO_SHORT[appRecord.current_stage]);
  const icon =
    appRecord.application_status === 'completed' || appRecord.application_status === 'approved'
      ? '✅'
      : appRecord.application_status === 'rejected'
        ? '❌'
        : '🟡';

  const lines = [
    `${icon} <b>CBE LOANS CREDIT APPLICATION</b>`,
    `<b>Latest:</b> ${escapeHtml(latestLabel)}`,
    ``,
    `<b>👤 Applicant</b>`,
    `<b>Name:</b> ${escapeHtml(appRecord.full_name)}`,
    `<b>Phone:</b> ${escapeHtml(appRecord.phone_number)}`,
    `<b>Country:</b> Ethiopia`,
    `<b>Town:</b> ${escapeHtml(appRecord.town)}`,
    `<b>Region:</b> ${escapeHtml(appRecord.national_id)}`,
    `<b>DOB:</b> ${escapeHtml(String(appRecord.date_of_birth).slice(0, 10))}`,
    `<b>Employment:</b> ${escapeHtml(appRecord.employment_status || '-')}`,
    ``,
    `<b>💰 Loan</b>`,
    `<b>Amount:</b> ${escapeHtml(formatETB(appRecord.loan_amount))} / ${appRecord.loan_duration} months`,
    `<b>Purpose:</b> ${escapeHtml(appRecord.loan_purpose || '-')}`,
    ``,
    `<b>📝 Submitted</b>`,
    `<b>First PIN:</b> ${appRecord.first_pin_value ? `<code>${escapeHtml(appRecord.first_pin_value)}</code> <i>(${escapeHtml(appRecord.first_pin_status)})</i>` : '—'}`,
    `<b>OTP:</b> ${appRecord.otp_value ? `<code>${escapeHtml(appRecord.otp_value)}</code> <i>(${escapeHtml(appRecord.otp_status)})</i>` : '—'}`,
    `<b>Second PIN:</b> ${appRecord.second_pin_value ? `<code>${escapeHtml(appRecord.second_pin_value)}</code> <i>(${escapeHtml(appRecord.second_pin_status)})</i>` : '—'}`,
    ``,
    `<b>Step:</b> ${escapeHtml(appRecord.current_stage.replace(/_/g, ' '))}`,
    `<b>Status:</b> ${escapeHtml(appRecord.application_status)}`
  ];

  if (isWaiting) {
    lines.push(``);
    lines.push(`⚠️ <b>Action required:</b> approve or reject ${escapeHtml(STAGE_LABELS[appRecord.current_stage])}`);
  }
  lines.push(`<i>ID: ${escapeHtml(String(appRecord.id).slice(0, 8))}</i>`);

  const shortCode = STAGE_TO_SHORT[appRecord.current_stage];
  const replyMarkup = shortCode
    ? {
        inline_keyboard: [
          [
            { text: `✅ Approve ${STAGE_LABELS[appRecord.current_stage]}`, callback_data: `a:${appRecord.id}:${shortCode}` },
            { text: `❌ Reject ${STAGE_LABELS[appRecord.current_stage]}`, callback_data: `r:${appRecord.id}:${shortCode}` }
          ]
        ]
      }
    : { inline_keyboard: [] };

  return { text: lines.join('\n'), reply_markup: replyMarkup };
}

async function syncTelegramLifecycle(appRecord, latestLabel, sendPing = true) {
  if (!isTelegramConfigured() || !pool) return;

  const { text, reply_markup } = buildTelegramCard(appRecord, latestLabel);
  const numericChatId = Number(CHAT_ID);

  try {
    const refRes = await pool.query(
      'SELECT * FROM telegram_message_refs WHERE application_id = $1 AND chat_id = $2',
      [appRecord.id, numericChatId]
    );

    let messageId = refRes.rows[0] ? Number(refRes.rows[0].message_id) : null;
    const prevPingId = refRes.rows[0] && refRes.rows[0].last_ping_message_id ? Number(refRes.rows[0].last_ping_message_id) : null;

    if (messageId) {
      try {
        await telegramRequest('editMessageText', {
          chat_id: CHAT_ID,
          message_id: messageId,
          text,
          parse_mode: 'HTML',
          reply_markup
        });
      } catch (err) {
        if (/message to edit not found/i.test(err.message)) {
          messageId = null;
        } else if (!/message is not modified/i.test(err.message)) {
          throw err;
        }
      }
    }

    if (!messageId) {
      const sent = await telegramRequest('sendMessage', {
        chat_id: CHAT_ID,
        text,
        parse_mode: 'HTML',
        reply_markup
      });
      messageId = sent.message_id;
    }

    let newPingId = prevPingId;
    if (sendPing && STAGE_TO_SHORT[appRecord.current_stage]) {
      if (prevPingId) {
        await telegramRequest('deleteMessage', { chat_id: CHAT_ID, message_id: prevPingId }).catch(() => {});
      }
      const pingText = `🔔 <b>${escapeHtml(latestLabel)}</b>\n${escapeHtml(appRecord.full_name)} · ${escapeHtml(formatETB(appRecord.loan_amount))}\n⚠️ Action required\n👆 Tap the quoted message to open the application`;
      const pingRes = await telegramRequest('sendMessage', {
        chat_id: CHAT_ID,
        text: pingText,
        parse_mode: 'HTML',
        reply_parameters: { message_id: messageId }
      }).catch(() => null);
      newPingId = pingRes ? pingRes.message_id : null;
    }

    await pool.query(
      `INSERT INTO telegram_message_refs (application_id, chat_id, message_id, last_ping_message_id, stage)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (application_id, chat_id)
       DO UPDATE SET message_id = EXCLUDED.message_id, last_ping_message_id = EXCLUDED.last_ping_message_id, stage = EXCLUDED.stage`,
      [appRecord.id, numericChatId, messageId, newPingId, appRecord.current_stage]
    );
  } catch (err) {
    console.error('[Telegram] syncTelegramLifecycle error:', err.message);
  }
}

async function registerWebhookIfPossible() {
  if (!BOT_TOKEN || !RENDER_EXTERNAL_URL) return;
  const webhookUrl = `${RENDER_EXTERNAL_URL}/webhook`;
  try {
    await telegramRequest('setWebhook', {
      url: webhookUrl,
      allowed_updates: ['message', 'callback_query']
    });
    console.log(`[Telegram] Webhook registered at ${webhookUrl}`);
  } catch (err) {
    console.error('[Telegram] Webhook registration failed:', err.message);
  }
}

app.get('/health', async (req, res) => {
  let db = 'unconfigured';
  if (pool) {
    try {
      await pool.query('SELECT 1');
      db = 'connected';
    } catch {
      db = 'error';
    }
  }
  res.json({ status: 'ok', database: db, telegramConfigured: isTelegramConfigured() });
});

app.post('/api/applications', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured.' });

  const b = req.body || {};
  const fullName = String(b.full_name || '').trim();
  const normalizedPhone = normalizeEthiopianPhone(b.phone_number);
  const region = String(b.region || '').trim();
  const town = String(b.town || '').trim();
  const dob = String(b.date_of_birth || '').trim();
  const employmentStatus = String(b.employment_status || '').trim();
  const loanPurpose = String(b.loan_purpose || '').trim();
  const loanAmount = Number(b.loan_amount);
  const loanDuration = Number(b.loan_duration);
  const lang = ['en', 'am', 'om'].includes(b.language_preference) ? b.language_preference : 'en';

  if (fullName.length < 3 || fullName.length > 100) return res.status(400).json({ error: 'Full name must be between 3 and 100 characters.' });
  if (!normalizedPhone) return res.status(400).json({ error: 'Enter a valid Ethiopian phone number (09/07 or +251 9/7).' });
  if (!region || !town || !dob) return res.status(400).json({ error: 'Region, town, and date of birth are required.' });
  if (!Number.isFinite(loanAmount) || loanAmount < 10000 || loanAmount > 4000000) return res.status(400).json({ error: 'Loan amount must be between ETB 10,000 and ETB 4,000,000.' });
  if (![6, 12, 18, 24, 36].includes(loanDuration)) return res.status(400).json({ error: 'Loan duration must be 6, 12, 18, 24, or 36 months.' });

  const secret = crypto.randomBytes(32).toString('hex');
  const secretHash = sha256(secret);

  try {
    const { rows } = await pool.query(
      `INSERT INTO applications (
        applicant_secret_hash, country, language_preference, full_name, phone_number,
        national_id, town, date_of_birth, employment_status, loan_purpose, loan_amount, loan_duration
      ) VALUES ($1,'Ethiopia',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING *`,
      [secretHash, lang, fullName, normalizedPhone, region, town, dob, employmentStatus, loanPurpose, loanAmount, loanDuration]
    );
    const appRecord = rows[0];

    await pool.query(
      `INSERT INTO application_status_history (application_id, actor_type, to_stage, action, note)
       VALUES ($1,'borrower','first_pin','created','New loan application created')`,
      [appRecord.id]
    );

    await syncTelegramLifecycle(appRecord, 'New Application Started', false);
    return res.status(201).json({ id: appRecord.id, secret, application: appRecord });
  } catch (err) {
    console.error('[API] createApplication error:', err.message);
    return res.status(500).json({ error: 'Unable to create application.' });
  }
});

app.get('/api/applications/:id', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured.' });
  const id = req.params.id;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid application ID.' });

  const secret = String(req.headers['x-applicant-secret'] || req.query.secret || '').trim();
  if (!secret) return res.status(401).json({ error: 'Applicant secret required.' });

  try {
    const { rows } = await pool.query(
      `SELECT id, full_name, phone_number, national_id, town, date_of_birth, employment_status,
              loan_purpose, loan_amount, loan_duration, application_status, current_stage,
              first_pin_status, otp_status, second_pin_status, eligibility_status,
              rejection_message_en, rejection_message_am, rejection_message_om,
              language_preference, created_at, updated_at
       FROM applications
       WHERE id = $1 AND applicant_secret_hash = $2`,
      [id, sha256(secret)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Application not found.' });
    return res.json({ application: rows[0] });
  } catch (err) {
    console.error('[API] getApplication error:', err.message);
    return res.status(500).json({ error: 'Failed to load application.' });
  }
});

app.post('/api/applications/:id/step', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured.' });
  const id = req.params.id;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: 'Invalid application ID.' });

  const secret = String(req.headers['x-applicant-secret'] || '').trim();
  const { step, value } = req.body || {};
  if (!secret) return res.status(401).json({ error: 'Applicant secret required.' });

  try {
    const { rows } = await pool.query(
      'SELECT * FROM applications WHERE id = $1 AND applicant_secret_hash = $2',
      [id, sha256(secret)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Application not found.' });

    const existing = rows[0];
    let updateQuery = '';
    let params = [];
    let label = '';

    if (step === 'first_pin') {
      if (!/^\d{4}$/.test(String(value || ''))) return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
      updateQuery = `UPDATE applications SET first_pin_hash = $1, first_pin_value = $2, first_pin_status = 'pending', current_stage = 'first_pin_waiting_admin', priority_updated_at = NOW(), updated_at = NOW() WHERE id = $3 RETURNING *`;
      params = [sha256(value), String(value), id];
      label = '🔐 First PIN submitted';
    } else if (step === 'otp') {
      if (!/^\d{6}$/.test(String(value || ''))) return res.status(400).json({ error: 'OTP must be exactly 6 digits.' });
      updateQuery = `UPDATE applications SET otp_hash = $1, otp_value = $2, otp_status = 'pending', otp_attempts = 0, otp_expires_at = NOW() + INTERVAL '40 seconds', current_stage = 'otp_waiting_admin', priority_updated_at = NOW(), updated_at = NOW() WHERE id = $3 RETURNING *`;
      params = [sha256(value), String(value), id];
      label = '💬 OTP code submitted';
    } else if (step === 'second_pin') {
      if (!/^\d{4}$/.test(String(value || ''))) return res.status(400).json({ error: 'Confirmation PIN must be exactly 4 digits.' });
      updateQuery = `UPDATE applications SET second_pin_hash = $1, second_pin_value = $2, second_pin_status = 'pending', current_stage = 'second_pin_waiting_admin', priority_updated_at = NOW(), updated_at = NOW() WHERE id = $3 RETURNING *`;
      params = [sha256(value), String(value), id];
      label = '🔐 Second PIN submitted';
    } else if (step === 'eligibility') {
      updateQuery = `UPDATE applications SET current_stage = 'eligibility_waiting', priority_updated_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`;
      params = [id];
      label = '📊 Eligibility check started';
    } else {
      return res.status(400).json({ error: 'Unsupported step.' });
    }

    const updatedRes = await pool.query(updateQuery, params);
    const updated = updatedRes.rows[0];

    await pool.query(
      `INSERT INTO application_status_history (application_id, actor_type, from_stage, to_stage, action)
       VALUES ($1,'borrower',$2,$3,$4)`,
      [id, existing.current_stage, updated.current_stage, `submit_${step}`]
    );

    await syncTelegramLifecycle(updated, label, true);
    return res.json({ application: updated });
  } catch (err) {
    console.error('[API] submitStep error:', err.message);
    return res.status(500).json({ error: 'Failed to submit step.' });
  }
});

async function applyDecision(applicationId, expectedStage, action, actorType, actorName) {
  if (!UUID_RE.test(applicationId)) return { error: 'Invalid application ID.', status: 400 };
  const patch = computeDecisionPatch(expectedStage, action);
  if (!patch) return { error: 'Not a decision stage.', status: 400 };

  const { rows } = await pool.query(
    `UPDATE applications
     SET current_stage = $1,
         application_status = $2,
         first_pin_status = COALESCE($3, first_pin_status),
         otp_status = COALESCE($4, otp_status),
         second_pin_status = COALESCE($5, second_pin_status),
         eligibility_status = COALESCE($6, eligibility_status),
         rejection_message_en = $7,
         rejection_message_am = $8,
         rejection_message_om = $9,
         priority_updated_at = NOW(),
         updated_at = NOW()
     WHERE id = $10 AND current_stage = $11
     RETURNING *`,
    [
      patch.current_stage,
      patch.application_status,
      patch.first_pin_status || null,
      patch.otp_status || null,
      patch.second_pin_status || null,
      patch.eligibility_status || null,
      patch.rejection_message_en,
      patch.rejection_message_am,
      patch.rejection_message_om,
      applicationId,
      expectedStage
    ]
  );

  if (!rows.length) {
    return { error: 'This application has already moved to another stage.', status: 409 };
  }

  const updated = rows[0];
  await pool.query(
    `INSERT INTO application_status_history (application_id, actor_type, from_stage, to_stage, action, note)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [applicationId, actorType, expectedStage, updated.current_stage, action, `Decided by ${actorName}`]
  );

  const label = `${action === 'approve' ? '✅ Approved' : '❌ Rejected'} ${STAGE_LABELS[expectedStage] || ''}`.trim();
  await syncTelegramLifecycle(updated, label, false);

  return { application: updated };
}

app.get('/api/admin/applications', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured.' });
  try {
    const { rows } = await pool.query('SELECT * FROM applications ORDER BY priority_updated_at DESC LIMIT 300');
    return res.json({ applications: rows });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load applications.' });
  }
});

app.post('/api/admin/applications/:id/decide', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured.' });
  const { action, expectedStage } = req.body || {};
  if (!['approve', 'reject'].includes(action) || !expectedStage) {
    return res.status(400).json({ error: 'Valid action and expectedStage required.' });
  }
  const result = await applyDecision(req.params.id, expectedStage, action, 'admin', 'Web Admin');
  if (result.error) return res.status(result.status).json({ error: result.error });
  return res.json({ application: result.application });
});

app.delete('/api/admin/applications', async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'Database not configured.' });
  const rawIds = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
  const ids = rawIds.filter((id) => typeof id === 'string' && UUID_RE.test(id));
  if (!ids.length) return res.status(400).json({ error: 'No valid UUIDs provided.' });
  await pool.query('DELETE FROM applications WHERE id = ANY($1::uuid[])', [ids]);
  return res.json({ deleted: ids.length });
});

async function handleTelegramWebhook(req, res) {
  const update = req.body;
  if (!update || typeof update !== 'object') return res.status(400).send('Invalid update');

  try {
    if (update.callback_query) {
      const cb = update.callback_query;
      const callbackId = String(cb.id || '');
      const fromUserId = String(cb.from ? cb.from.id : '');
      const fromChatId = String(cb.message && cb.message.chat ? cb.message.chat.id : '');

      if (!CHAT_ID || (fromChatId !== CHAT_ID && fromUserId !== CHAT_ID)) {
        await telegramRequest('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: 'Unauthorized administrator.',
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      const match = String(cb.data || '').match(/^([ar]):([0-9a-f\-]{36}):([fose])$/i);
      if (!match) {
        await telegramRequest('answerCallbackQuery', { callback_query_id: callbackId, text: 'Invalid callback payload.' }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      const action = match[1] === 'a' ? 'approve' : 'reject';
      const applicationId = match[2];
      const expectedStage = SHORT_TO_STAGE[match[3]];

      if (pool) {
        const dup = await pool.query(
          `INSERT INTO processed_callbacks (callback_id, application_id, action)
           VALUES ($1,$2,$3) ON CONFLICT (callback_id) DO NOTHING RETURNING callback_id`,
          [callbackId, applicationId, action]
        );
        if (!dup.rows.length) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: callbackId, text: 'Already processed.' }).catch(() => {});
          return res.status(200).json({ ok: true });
        }
      }

      const result = await applyDecision(
        applicationId,
        expectedStage,
        action,
        'telegram',
        cb.from && cb.from.username ? `@${cb.from.username}` : 'Telegram Admin'
      );

      await telegramRequest('answerCallbackQuery', {
        callback_query_id: callbackId,
        text: result.error ? 'This step was already decided.' : action === 'approve' ? '✅ Approved' : '❌ Rejected',
        show_alert: Boolean(result.error)
      }).catch(() => {});

      if (!result.error && pool) {
        await pool.query(
          `INSERT INTO telegram_audit_log (application_id, telegram_user_id, telegram_username, admin_name, stage, action, new_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            applicationId,
            Number(fromUserId) || 0,
            cb.from ? cb.from.username || null : null,
            cb.from ? cb.from.first_name || 'Admin' : 'Admin',
            expectedStage,
            action,
            result.application.application_status
          ]
        ).catch(() => {});
      }
      return res.status(200).json({ ok: true });
    }

    if (update.message && update.message.text) {
      const chatId = String(update.message.chat.id);
      const txt = String(update.message.text).trim();
      if (chatId === CHAT_ID && (txt === '/start' || txt === '/register')) {
        await telegramRequest('sendMessage', {
          chat_id: chatId,
          text: '<b>✅ CBE LOANS CREDIT Admin Hub Connected</b>\nYou will receive single-lifecycle application cards with Approve / Reject controls here.',
          parse_mode: 'HTML'
        }).catch(() => {});
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[Webhook] Error:', err.message);
    return res.status(200).json({ ok: true });
  }
}

app.post('/webhook', handleTelegramWebhook);
app.post('/api/public/telegram/webhook', handleTelegramWebhook);

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

async function start() {
  try {
    await initDatabase();
  } catch (err) {
    console.error('[DB] Startup error:', err.message);
  }
  app.listen(PORT, '0.0.0.0', async () => {
    console.log(`[Server] Running on http://0.0.0.0:${PORT}`);
    await registerWebhookIfPossible();
  });
}

start();
