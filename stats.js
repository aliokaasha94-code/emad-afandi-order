/* ============================================================
   المنادي الذكي - عماد أفندي | stats.js (تقارير Cloudflare D1 اليومية)
   ============================================================ */
(function () {
  "use strict";

  const CFG = window.EMAD_CONFIG || {};
  const $ = (id) => document.getElementById(id);

  let currentRange = "today";
  let currentRows = [];
  let enteredPin = "";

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

  function unlock(pin) {
    enteredPin = pin;
    $("pinCard").hidden = true;
    const sbBox = $("statsBox");
    sbBox.hidden = false;
    sbBox.style.display = "flex";
    try { sessionStorage.setItem("emad_stats_pin", pin); } catch {}
    boot();
  }

  $("pinBtn").addEventListener("click", () => {
    const pin = inputs.map((x) => x.value).join("");
    if (pin === (CFG.STATS_PIN || "2026")) {
      $("pinErr").textContent = "";
      unlock(pin);
    } else {
      $("pinErr").textContent = "PIN غير صحيح";
      inputs.forEach((x) => (x.value = ""));
      inputs[0].focus();
    }
  });

  try {
    const saved = sessionStorage.getItem("emad_stats_pin");
    if (saved && saved === (CFG.STATS_PIN || "2026")) unlock(saved);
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
    if (!CFG.STATS_API_URL) return;
    const { from, to } = getBounds(currentRange, $("customDate").value);

    try {
      const url = CFG.STATS_API_URL + "/stats?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to);
      const res = await fetch(url, {
        headers: { "x-stats-pin": enteredPin || CFG.STATS_PIN || "2026" },
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || "API error");

      currentRows = json.rows || [];
      renderStats(currentRows);

      const tgBox = $("telegramNotice");
      const tgMsg = $("telegramMsg");
      if (tgBox && tgMsg) {
        tgBox.hidden = false;
        tgMsg.textContent = json.telegramConfigured
          ? "✓ التقرير اليومي التلقائي على تيليجرام مفعّل (الساعة 2:00 صباحاً بتوقيت القاهرة)"
          : "ℹ️ قاعدة بيانات Cloudflare D1 شغالة تمام. ابعت التوكن والـ Chat ID لربط تقرير تيليجرام اليومي.";
      }
    } catch (e) {
      $("logsBody").innerHTML = '<tr><td colspan="6" style="text-align:center;color:#fca5a5;padding:24px;">تعذر تحميل البيانات من Cloudflare D1</td></tr>';
    }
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
    loadLogs();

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

    if (window.EmadIcons) window.EmadIcons.hydrate();
  }
})();
