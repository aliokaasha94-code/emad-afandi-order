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
  let booted = false;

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

  function clearSavedPin() {
    enteredPin = "";
    try { sessionStorage.removeItem("emad_stats_pin"); } catch {}
  }

  function showPinGate(errMsg) {
    const sbBox = $("statsBox");
    sbBox.hidden = true;
    sbBox.style.display = "none";
    $("pinCard").hidden = false;
    $("pinErr").textContent = errMsg || "";
    inputs.forEach((x) => (x.value = ""));
    inputs[0].focus();
  }

  function unlock(pin, initialRows) {
    enteredPin = pin;
    $("pinErr").textContent = "";
    $("pinCard").hidden = true;
    const sbBox = $("statsBox");
    sbBox.hidden = false;
    sbBox.style.display = "flex";
    try { sessionStorage.setItem("emad_stats_pin", pin); } catch {}
    boot(initialRows);
  }

  async function verifyAndUnlock(pin, options = {}) {
    const { fromSession = false } = options;
    if (!CFG.STATS_API_URL) {
      showPinGate("خدمة التقارير غير مهيأة");
      return;
    }

    const pinBtn = $("pinBtn");
    pinBtn.disabled = true;
    if (!fromSession) $("pinErr").textContent = "";

    try {
      const { from, to } = getBounds(currentRange, $("customDate").value);
      const url = CFG.STATS_API_URL + "/stats?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to);
      const res = await fetch(url, {
        headers: { "x-stats-pin": pin },
      });

      if (res.status === 401) {
        await res.text().catch(() => "");
        clearSavedPin();
        showPinGate(fromSession ? "" : "PIN غير صحيح");
        return;
      }

      if (res.status === 429) {
        await res.text().catch(() => "");
        showPinGate("محاولات كثيرة جداً — حاول مرة أخرى لاحقاً");
        return;
      }

      if (res.status === 503) {
        await res.text().catch(() => "");
        showPinGate("خدمة التقارير غير مفعّلة على السيرفر");
        return;
      }

      const json = await res.json().catch(() => null);
      if (!res.ok || !json || !json.ok) {
        showPinGate("تعذر التحقق من رمز PIN");
        return;
      }

      unlock(pin, json.rows || []);
    } catch {
      showPinGate("تعذر الاتصال بالسيرفر، حاول مرة أخرى");
    } finally {
      pinBtn.disabled = false;
    }
  }

  $("pinBtn").addEventListener("click", () => {
    const pin = inputs.map((x) => x.value).join("");
    if (pin.length < 4) {
      $("pinErr").textContent = "أدخل رمز PIN المكوّن من 4 أرقام";
      inputs[0].focus();
      return;
    }
    verifyAndUnlock(pin);
  });

  try {
    const saved = sessionStorage.getItem("emad_stats_pin");
    if (saved) verifyAndUnlock(saved, { fromSession: true });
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
        headers: { "x-stats-pin": enteredPin },
      });

      if (res.status === 401) {
        await res.text().catch(() => "");
        clearSavedPin();
        showPinGate("انتهت الجلسة أو تغيّر رمز PIN");
        return;
      }

      if (res.status === 429) {
        await res.text().catch(() => "");
        $("logsBody").innerHTML = '<tr><td colspan="6" style="text-align:center;color:#fca5a5;padding:24px;">محاولات كثيرة جداً — حاول مرة أخرى لاحقاً</td></tr>';
        return;
      }

      if (res.status === 503) {
        await res.text().catch(() => "");
        $("logsBody").innerHTML = '<tr><td colspan="6" style="text-align:center;color:#fca5a5;padding:24px;">خدمة التقارير غير مفعّلة على السيرفر</td></tr>';
        return;
      }

      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || "API error");

      currentRows = json.rows || [];
      renderStats(currentRows);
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
        let stHtml = "قيد التحضير";
        const calls = r.call_count || 0;
        if (r.status === "no_show") {
          stHtml = '<span class="dur-pill dur-slow">لم يستلم (' + (calls || 5) + '×)</span>';
        } else if (r.status === "done") {
          stHtml = calls > 1 ? "تم التسليم (" + calls + "×)" : "تم التسليم";
        } else if (r.status === "ready") {
          stHtml = "جاهز (" + (calls || 1) + "×)";
        }
        return (
          "<tr>" +
          '<td style="font-weight:900;color:var(--gold-bright);direction:ltr;">#' + esc(r.order_number) + "</td>" +
          "<td>" + (r.customer_name ? esc(r.customer_name) : "–") + "</td>" +
          "<td>" + fmtTime(r.created_at) + "</td>" +
          "<td>" + fmtTime(r.ready_at) + "</td>" +
          '<td><span class="dur-pill ' + durCls + '">' + fmtDur(sec) + "</span></td>" +
          "<td>" + stHtml + "</td>" +
          "</tr>"
        );
      })
      .join("");
  }

  function exportCsv() {
    if (!currentRows.length) return;
    const header = ["OrderNumber", "CustomerName", "CreatedAt", "ReadyAt", "DoneAt", "PrepSeconds", "CallCount", "Status"];
    const lines = [header.join(",")];
    currentRows.forEach((r) => {
      const vals = [
        r.order_number,
        '"' + String(r.customer_name || "").replace(/"/g, '""') + '"',
        r.created_at || "",
        r.ready_at || "",
        r.done_at || "",
        r.prep_seconds ?? "",
        r.call_count ?? 0,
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

  function boot(initialRows) {
    if (Array.isArray(initialRows)) {
      currentRows = initialRows;
      renderStats(currentRows);
    } else {
      loadLogs();
    }

    if (booted) return;
    booted = true;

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
