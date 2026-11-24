const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-stats-pin",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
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
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "POST" && path === "/log/create") {
        const body = await request.json();
        const logUuid = body.log_uuid || crypto.randomUUID();
        const orderNumber = String(body.order_number || "").trim();
        if (!orderNumber) return json({ ok: false, error: "missing order_number" }, 400);
        const nowIso = body.created_at || new Date().toISOString();

        await env.DB.prepare(
          "INSERT OR IGNORE INTO order_logs (log_uuid, order_number, status, created_at) VALUES (?, ?, 'preparing', ?)"
        )
          .bind(logUuid, orderNumber, nowIso)
          .run();

        return json({ ok: true, log_uuid: logUuid });
      }

      if (request.method === "POST" && path === "/log/name") {
        const body = await request.json();
        const name = String(body.customer_name || "").trim();
        const orderNumber = String(body.order_number || "").trim();
        if (!name || !orderNumber) return json({ ok: false }, 400);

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
        return json({ ok: true });
      }

      if (request.method === "POST" && path === "/log/ready") {
        const body = await request.json();
        const orderNumber = String(body.order_number || "").trim();
        if (!orderNumber) return json({ ok: false }, 400);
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
        return json({ ok: true });
      }

      if (request.method === "POST" && path === "/log/done") {
        const body = await request.json();
        const orderNumber = String(body.order_number || "").trim();
        if (!orderNumber) return json({ ok: false }, 400);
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
        return json({ ok: true });
      }

      if (request.method === "GET" && path === "/stats") {
        const pin = request.headers.get("x-stats-pin") || "";
        if (pin !== (env.STATS_PIN || "2026")) {
          return json({ ok: false, error: "unauthorized" }, 401);
        }
        const from = url.searchParams.get("from") || new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const to = url.searchParams.get("to") || new Date().toISOString();

        const { results } = await env.DB.prepare(
          "SELECT * FROM order_logs WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 500"
        )
          .bind(from, to)
          .all();

        return json({
          ok: true,
          rows: results || [],
          telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
        });
      }

      if (request.method === "POST" && path === "/test-telegram") {
        const pin = request.headers.get("x-stats-pin") || "";
        if (pin !== (env.STATS_PIN || "2026")) {
          return json({ ok: false, error: "unauthorized" }, 401);
        }
        const now = new Date();
        const from = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
        const res = await sendDailyTelegram(env, from, now.toISOString(), "تجربة فورية");
        return json({ ok: true, ...res });
      }

      return json({ ok: true, service: "emad-stats-api" });
    } catch (e) {
      return json({ ok: false, error: e.message }, 500);
    }
  },

  async scheduled(_event, env) {
    const now = new Date();
    const from = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    await sendDailyTelegram(env, from, now.toISOString(), "ملخص اليوم");
  },
};
