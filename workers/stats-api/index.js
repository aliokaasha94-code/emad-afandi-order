const ALLOWED_METHODS = "GET, POST, OPTIONS";
const ALLOWED_HEADERS = "Content-Type, x-stats-pin";
const RATE_LIMIT_MAX_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const failedAttemptsByIp = new Map();

function parseAllowedOrigins(env) {
  const raw = typeof env?.ALLOWED_ORIGINS === "string" ? env.ALLOWED_ORIGINS : "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveCorsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) {
    return { headers: {}, originAllowed: true };
  }
  const requestOrigin = new URL(request.url).origin;
  const allowedOrigins = parseAllowedOrigins(env);
  const isAllowed = origin === requestOrigin || allowedOrigins.includes(origin);
  if (!isAllowed) {
    return { headers: { Vary: "Origin" }, originAllowed: false };
  }
  return {
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": ALLOWED_METHODS,
      "Access-Control-Allow-Headers": ALLOWED_HEADERS,
      Vary: "Origin",
    },
    originAllowed: true,
  };
}

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const bufA = enc.encode(String(a ?? ""));
  const bufB = enc.encode(String(b ?? ""));
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bufA[i] || 0) ^ (bufB[i] || 0);
  }
  return diff === 0;
}

function getClientIp(request) {
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp && cfIp.trim()) return cfIp.trim();
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0].trim();
    if (first) return first;
  }
  return "unknown";
}

function pruneExpiredAttempts(now) {
  if (failedAttemptsByIp.size <= 1000) return;
  for (const [ip, entry] of failedAttemptsByIp) {
    if (now >= entry.resetAt) failedAttemptsByIp.delete(ip);
  }
}

function authenticateStatsRequest(request, env, corsHeaders) {
  const expectedPin = typeof env?.STATS_PIN === "string" ? env.STATS_PIN.trim() : "";
  if (!expectedPin) {
    return json({ ok: false, error: "stats_auth_not_configured" }, 503, corsHeaders);
  }

  const now = Date.now();
  const ip = getClientIp(request);
  const entry = failedAttemptsByIp.get(ip);

  if (entry && now < entry.resetAt && entry.count >= RATE_LIMIT_MAX_ATTEMPTS) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return json(
      { ok: false, error: "too_many_attempts" },
      429,
      corsHeaders,
      { "Retry-After": String(retryAfterSec) }
    );
  }

  const providedPin = request.headers.get("x-stats-pin") || "";
  if (!constantTimeEqual(providedPin, expectedPin)) {
    pruneExpiredAttempts(now);
    if (!entry || now >= entry.resetAt) {
      failedAttemptsByIp.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      entry.count += 1;
    }
    return json({ ok: false, error: "unauthorized" }, 401, corsHeaders);
  }

  failedAttemptsByIp.delete(ip);
  return null;
}

function json(data, status = 200, corsHeaders = {}, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function fmtDur(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return "–";
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m === 0 ? `${s} ث` : `${m} د ${String(s).padStart(2, "0")} ث`;
}

async function sendDailyTelegram(env, fromIso, toIso, label) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return { sent: false, reason: "missing_telegram_secrets" };
  }

  const { results } = await env.DB.prepare(
    "SELECT order_number, customer_name, prep_seconds, status, created_at FROM order_logs WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC"
  )
    .bind(fromIso, toIso)
    .all();

  const rows = results || [];
  const total = rows.length;
  const preps = rows.map((r) => r.prep_seconds).filter((v) => typeof v === "number" && v >= 0);
  const avg = preps.length ? preps.reduce((a, b) => a + b, 0) / preps.length : null;
  const min = preps.length ? Math.min(...preps) : null;
  const max = preps.length ? Math.max(...preps) : null;
  const slow = preps.filter((s) => s > 300).length;
  const noShows = rows.filter((r) => r.status === "no_show").length;

  const text =
    `☕ *تقرير طلبات عماد أفندي (${label})*\n\n` +
    `• إجمالي الطلبات: *${total}*\n` +
    `• متوسط وقت التحضير: *${fmtDur(avg)}*\n` +
    `• أسرع / أبطأ طلب: *${min !== null ? fmtDur(min) + " / " + fmtDur(max) : "–"}*\n` +
    `• طلبات تأخرت (+5 د): *${slow}*\n` +
    `• طلبات لم تستلم: *${noShows}*\n\n` +
    `📊 الداش بورد: https://emad-afandi-order.pages.dev/stats`;

  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      parse_mode: "Markdown",
    }),
  });
  return { sent: res.ok, status: res.status };
}

export default {
  async fetch(request, env) {
    const { headers: corsHeaders, originAllowed } = resolveCorsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: originAllowed ? 204 : 403, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "POST" && path === "/log/create") {
        const body = await request.json();
        const logUuid = body.log_uuid || crypto.randomUUID();
        const orderNumber = String(body.order_number || "").trim();
        if (!orderNumber) return json({ ok: false, error: "missing order_number" }, 400, corsHeaders);
        const nowIso = body.created_at || new Date().toISOString();

        await env.DB.prepare(
          "INSERT OR IGNORE INTO order_logs (log_uuid, order_number, status, created_at) VALUES (?, ?, 'preparing', ?)"
        )
          .bind(logUuid, orderNumber, nowIso)
          .run();

        return json({ ok: true, log_uuid: logUuid }, 200, corsHeaders);
      }

      if (request.method === "POST" && path === "/log/name") {
        const body = await request.json();
        const name = String(body.customer_name || "").trim();
        const orderNumber = String(body.order_number || "").trim();
        if (!name || !orderNumber) return json({ ok: false }, 400, corsHeaders);

        if (body.log_uuid) {
          await env.DB.prepare("UPDATE order_logs SET customer_name = ? WHERE log_uuid = ?")
            .bind(name, body.log_uuid)
            .run();
        } else {
          await env.DB.prepare(
            "UPDATE order_logs SET customer_name = ? WHERE id = (SELECT id FROM order_logs WHERE order_number = ? AND status != 'done' ORDER BY created_at DESC LIMIT 1)"
          )
            .bind(name, orderNumber)
            .run();
        }
        return json({ ok: true }, 200, corsHeaders);
      }

      if (request.method === "POST" && path === "/log/ready") {
        const body = await request.json();
        const orderNumber = String(body.order_number || "").trim();
        if (!orderNumber) return json({ ok: false }, 400, corsHeaders);
        const nowIso = body.ready_at || new Date().toISOString();

        let row = null;
        if (body.log_uuid) {
          row = await env.DB.prepare("SELECT * FROM order_logs WHERE log_uuid = ?").bind(body.log_uuid).first();
        }
        if (!row) {
          row = await env.DB.prepare(
            "SELECT * FROM order_logs WHERE order_number = ? AND status != 'done' ORDER BY created_at DESC LIMIT 1"
          )
            .bind(orderNumber)
            .first();
        }

        if (row && row.status !== "ready") {
          const prepSec = Math.max(0, Math.round((new Date(nowIso).getTime() - new Date(row.created_at).getTime()) / 1000));
          await env.DB.prepare(
            "UPDATE order_logs SET status = 'ready', ready_at = ?, prep_seconds = ?, call_count = 1 WHERE id = ?"
          )
            .bind(nowIso, prepSec, row.id)
            .run();
        } else if (row && row.status === "ready") {
          await env.DB.prepare(
            "UPDATE order_logs SET call_count = COALESCE(call_count, 1) + 1 WHERE id = ?"
          )
            .bind(row.id)
            .run();
        }
        return json({ ok: true }, 200, corsHeaders);
      }

      if (request.method === "POST" && path === "/log/done") {
        const body = await request.json();
        const orderNumber = String(body.order_number || "").trim();
        if (!orderNumber) return json({ ok: false }, 400, corsHeaders);
        const nowIso = body.done_at || new Date().toISOString();
        const finalStatus = body.final_status === "no_show" ? "no_show" : "done";

        let row = null;
        if (body.log_uuid) {
          row = await env.DB.prepare("SELECT * FROM order_logs WHERE log_uuid = ?").bind(body.log_uuid).first();
        }
        if (!row) {
          row = await env.DB.prepare(
            "SELECT * FROM order_logs WHERE order_number = ? AND status NOT IN ('done', 'no_show') ORDER BY created_at DESC LIMIT 1"
          )
            .bind(orderNumber)
            .first();
        }

        if (row) {
          const nowMs = new Date(nowIso).getTime();
          let readyAt = row.ready_at || nowIso;
          let prepSec = row.prep_seconds;
          let pickupSec = row.pickup_seconds;
          if (prepSec === null || prepSec === undefined) {
            prepSec = Math.max(0, Math.round((nowMs - new Date(row.created_at).getTime()) / 1000));
          } else if (row.ready_at && finalStatus === "done") {
            pickupSec = Math.max(0, Math.round((nowMs - new Date(row.ready_at).getTime()) / 1000));
          }
          await env.DB.prepare(
            "UPDATE order_logs SET status = ?, ready_at = ?, done_at = ?, prep_seconds = ?, pickup_seconds = ? WHERE id = ?"
          )
            .bind(finalStatus, readyAt, nowIso, prepSec, pickupSec ?? null, row.id)
            .run();
        }
        return json({ ok: true }, 200, corsHeaders);
      }

      if (request.method === "GET" && path === "/stats") {
        const authError = authenticateStatsRequest(request, env, corsHeaders);
        if (authError) return authError;

        const from = url.searchParams.get("from") || new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const to = url.searchParams.get("to") || new Date().toISOString();

        const { results } = await env.DB.prepare(
          "SELECT * FROM order_logs WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 500"
        )
          .bind(from, to)
          .all();

        return json(
          {
            ok: true,
            rows: results || [],
            telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
          },
          200,
          corsHeaders
        );
      }

      if (request.method === "POST" && path === "/test-telegram") {
        const authError = authenticateStatsRequest(request, env, corsHeaders);
        if (authError) return authError;

        const now = new Date();
        const from = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
        const res = await sendDailyTelegram(env, from, now.toISOString(), "تجربة فورية");
        return json({ ok: true, ...res }, 200, corsHeaders);
      }

      return json({ ok: true, service: "emad-stats-api" }, 200, corsHeaders);
    } catch (e) {
      return json({ ok: false, error: e.message }, 500, corsHeaders);
    }
  },

  async scheduled(_event, env) {
    const now = new Date();
    const from = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    await sendDailyTelegram(env, from, now.toISOString(), "ملخص اليوم");
  },
};
