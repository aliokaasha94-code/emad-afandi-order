/* ============================================================
   المنادي الذكي - عماد أفندي | stats.js (تقارير وتتبع الأداء اليومي)
   ============================================================ */
(function () {
  "use strict";

  const CFG = window.EMAD_CONFIG || {};
  const $ = (id) => document.getElementById(id);

  const MIGRATION_SQL = `create table if not exists public.order_logs (
  id uuid primary key default gen_random_uuid(),
  order_number text not null,
  customer_name text default '',
  status text not null default 'preparing',
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  done_at timestamptz,
  prep_seconds integer,
  pickup_seconds integer
);
create index if not exists idx_order_logs_created_at on public.order_logs (created_at desc);
alter table public.orders add column if not exists log_id uuid;
alter table public.order_logs enable row level security;
create policy "public select order_logs" on public.order_logs for select using (true);
create policy "public insert order_logs" on public.order_logs for insert with check (true);
create policy "public update order_logs" on public.order_logs for update using (true) with check (true);`;

  let sb = null;
  let currentRange = "today";
  let currentRows = [];

  /* ---------- بوابة PIN ---------- */
  const inputs = [$("p0"), $("p1"), $("p2"), $("p3")];
  inputs.forEach((inp, i) => {
    inp.addEventListener("input", () => {
      inp.value = inp.value.replace(/\D/g, "").slice(0, 1);
      if (inp.value && i < 3) inputs[i + 1].focus();
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !inp.value && i > 0) inputs[i - 1].focus();
      if (e.key === "Enter") $("pinBtn").click();
    });
  });

  function unlock() {
    $("pinCard").hidden = true;
    const sbBox = $("statsBox");
    sbBox.hidden = false;
    sbBox.style.display = "flex";
    try { sessionStorage.setItem("emad_stats_ok", "1"); } catch {}
    boot();
  }

  $("pinBtn").addEventListener("click", () => {
    const pin = inputs.map((x) => x.value).join("");
    if (pin === (CFG.STATS_PIN || "2026")) {
      $("pinErr").textContent = "";
      unlock();
    } else {
      $("pinErr").textContent = "PIN غير صحيح";
      inputs.forEach((x) => (x.value = ""));
      inputs[0].focus();
    }
  });

  try {
    if (sessionStorage.getItem("emad_stats_ok") === "1") unlock();
    else inputs[0].focus();
  } catch {
    inputs[0].focus();
  }

  /* ---------- تنسيق الوقت والمدة ---------- */
  function fmtTime(iso) {
    if (!iso) return "–";
    try {
      return new Date(iso).toLocaleTimeString("ar-EG", {
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "–";
    }
  }

  function fmtDur(sec) {
    if (sec === null || sec === undefined || Number.isNaN(sec)) return "–";
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m === 0) return s + " ث";
    return m + " د " + String(s).padStart(2, "0") + " ث";
  }

  function getBounds(range, customDateVal) {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (range === "custom" && customDateVal) {
      const [y, m, d] = customDateVal.split("-").map(Number);
      const s = new Date(y, m - 1, d, 0, 0, 0, 0);
      const e = new Date(y, m - 1, d + 1, 0, 0, 0, 0);
      return { from: s.toISOString(), to: e.toISOString() };
    }
    if (range === "yesterday") {
      const s = new Date(startOfToday);
      s.setDate(s.getDate() - 1);
      return { from: s.toISOString(), to: startOfToday.toISOString() };
    }
    if (range === "7days") {
      const s = new Date(startOfToday);
      s.setDate(s.getDate() - 6);
      return { from: s.toISOString(), to: new Date().toISOString() };
    }
    return { from: startOfToday.toISOString(), to: new Date().toISOString() };
  }

  async function loadLogs() {
    if (!sb) return;
    const { from, to } = getBounds(currentRange, $("customDate").value);
    const logsTable = CFG.LOGS_TABLE || "order_logs";

    const { data, error } = await sb
      .from(logsTable)
      .select("*")
      .gte("created_at", from)
      .lt("created_at", to)
      .order("created_at", { ascending: false })
      .limit(500);

    if (error) {
      $("setupNotice").hidden = false;
      $("sqlText").textContent = MIGRATION_SQL;
      $("logsBody").innerHTML = '<tr><td colspan="6" style="text-align:center;color:#fca5a5;padding:24px;">جدول order_logs غير مفعّل بعد — انسخ كود SQL بالأعلى وشغّله في Supabase</td></tr>';
      return;
    }

    $("setupNotice").hidden = true;
    currentRows = data || [];
    renderStats(currentRows);
  }

  function renderStats(rows) {
    $("kpiTotal").textContent = String(rows.length);

    const preps = rows
      .map((r) => r.prep_seconds)
      .filter((v) => typeof v === "number" && v >= 0);

    if (preps.length) {
      const avg = preps.reduce((a, b) => a + b, 0) / preps.length;
      const min = Math.min(...preps);
      const max = Math.max(...preps);
      const slow = preps.filter((s) => s > 300).length;
      $("kpiAvg").textContent = fmtDur(avg);
      $("kpiMinMax").textContent = fmtDur(min) + " / " + fmtDur(max);
      $("kpiSlow").textContent = String(slow);
    } else {
      $("kpiAvg").textContent = "–";
      $("kpiMinMax").textContent = "–";
      $("kpiSlow").textContent = "0";
    }

    const tbody = $("logsBody");
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:26px;">مفيش طلبات مسجلة في الفترة دي</td></tr>';
      return;
    }

    const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

    tbody.innerHTML = rows
      .map((r) => {
        const sec = r.prep_seconds;
        let durCls = "dur-mid";
        if (typeof sec === "number") {
          if (sec <= 180) durCls = "dur-fast";
          else if (sec > 300) durCls = "dur-slow";
        }
        const stLabel = r.status === "done" ? "تم التسليم" : r.status === "ready" ? "جاهز" : "قيد التحضير";
        return (
          "<tr>" +
          '<td style="font-weight:900;color:var(--gold-bright);direction:ltr;">#' + esc(r.order_number) + "</td>" +
          "<td>" + (r.customer_name ? esc(r.customer_name) : "–") + "</td>" +
          "<td>" + fmtTime(r.created_at) + "</td>" +
          "<td>" + fmtTime(r.ready_at) + "</td>" +
          '<td><span class="dur-pill ' + durCls + '">' + fmtDur(sec) + "</span></td>" +
          "<td>" + stLabel + "</td>" +
          "</tr>"
        );
      })
      .join("");
  }

  function exportCsv() {
    if (!currentRows.length) return;
    const header = ["OrderNumber", "CustomerName", "CreatedAt", "ReadyAt", "DoneAt", "PrepSeconds", "Status"];
    const lines = [header.join(",")];
    currentRows.forEach((r) => {
      const vals = [
        r.order_number,
        '"' + String(r.customer_name || "").replace(/"/g, '""') + '"',
        r.created_at || "",
        r.ready_at || "",
        r.done_at || "",
        r.prep_seconds ?? "",
        r.status || ""
      ];
      lines.push(vals.join(","));
    });
    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "emad-afandi-orders-" + new Date().toISOString().slice(0, 10) + ".csv";
    a.click();
  }

  function boot() {
    if (CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase) {
      sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
      loadLogs();
    }

    document.querySelectorAll(".f-btn[data-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".f-btn[data-range]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        currentRange = btn.dataset.range;
        loadLogs();
      });
    });

    $("customDate").addEventListener("change", () => {
      if ($("customDate").value) {
        document.querySelectorAll(".f-btn[data-range]").forEach((b) => b.classList.remove("active"));
        currentRange = "custom";
        loadLogs();
      }
    });

    $("refreshBtn").addEventListener("click", loadLogs);
    $("csvBtn").addEventListener("click", exportCsv);
    $("copySqlBtn").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(MIGRATION_SQL);
        $("copySqlBtn").textContent = "تم النسخ ✓";
        setTimeout(() => ($("copySqlBtn").textContent = "نسخ كود SQL"), 1500);
      } catch {}
    });

    if (window.EmadIcons) window.EmadIcons.hydrate();
  }
})();
