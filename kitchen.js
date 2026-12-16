/* ============================================================
   المنادي الذكي - عماد أفندي | kitchen.js (شاشة الباريستا والكاشير)
   الهوية الفاخرة + Numpad + تنبيه "العميل في الطريق" الحي
   ============================================================ */
(function () {
  "use strict";

  // منع التكبير/التصغير (Pinch Zoom) على آيباد الكاشير أثناء التبديل بين التطبيقات مع السماح بالتبديل بالـ 4 أصابع عادي
  ["gesturestart", "gesturechange", "gestureend"].forEach((ev) => {
    document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
  });

  const CFG = window.EMAD_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const ordersEl = $("orders");

  let sb = null;
  let bc = null;
  let pad = "";
  let cache = {}; // order -> { status, name, items, on_way, createdAt, updatedAt }
  let lastSig = "";
  let notifiedOnWay = new Set();

  /* ---------- بوابة الـ PIN ---------- */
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
    const mb = $("mainBox");
    mb.hidden = false;
    mb.style.display = "flex";
    try {
      sessionStorage.setItem("emad_kitchen_ok", "1");
    } catch {}
    boot();
  }

  $("pinBtn").addEventListener("click", () => {
    const pin = inputs.map((x) => x.value).join("");
    if (pin === (CFG.KITCHEN_PIN || "1919")) {
      $("pinErr").textContent = "";
      unlock();
    } else {
      $("pinErr").textContent = "PIN غير صحيح، حاول مرة أخرى";
      inputs.forEach((x) => (x.value = ""));
      inputs[0].focus();
    }
  });

  try {
    if (sessionStorage.getItem("emad_kitchen_ok") === "1") unlock();
    else inputs[0].focus();
  } catch {
    inputs[0].focus();
  }

  /* ---------- المخزن والتزامن ---------- */
  function useSupabase() {
    return !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase);
  }

  function readStore() {
    try {
      return JSON.parse(localStorage.getItem(CFG.STORE_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function writeStore(s) {
    try {
      localStorage.setItem(CFG.STORE_KEY, JSON.stringify(s));
    } catch {}
  }

  function bcPost(msg) {
    try {
      if (!bc && "BroadcastChannel" in window) bc = new BroadcastChannel(CFG.BC_NAME);
      if (bc) bc.postMessage(msg);
    } catch {}
  }

  function baseDir() {
    try {
      const u = new URL(location.href);
      let dir = u.pathname;
      if (!dir.endsWith("/")) dir = dir.slice(0, dir.lastIndexOf("/") + 1);
      return u.origin + dir;
    } catch {
      return "./";
    }
  }

  function trackUrl(order) {
    return baseDir() + "?order=" + encodeURIComponent(order);
  }

  function takeUrl() {
    return baseDir() + "take";
  }

  function qrSrc(url) {
    return "https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=" + encodeURIComponent(url);
  }

  async function copyText(t) {
    try {
      await navigator.clipboard.writeText(t);
      return true;
    } catch {
      window.prompt("انسخ الرابط:", t);
      return false;
    }
  }

  /* ---------- تنبيهات الكيباد والأوردرات المكررة ---------- */
  function showPadAlert(msg) {
    const el = $("padAlert");
    if (!el) return;
    el.textContent = msg;
    el.style.display = "block";
    const pv = $("padView");
    if (pv) {
      pv.classList.add("shake-error");
      setTimeout(() => pv.classList.remove("shake-error"), 600);
    }
    setTimeout(() => { el.style.display = "none"; }, 3500);
  }

  /* ---------- إدارة الطلبات ---------- */
  async function addOrder(order) {
    order = String(order).trim();
    if (!order) return;

    // 1. منع تكرار نفس الرقم لو الأوردر لسه نشط ومعملش تم التسليم
    if (cache[order] && cache[order].status !== "done") {
      showPadAlert("⚠️ الأوردر #" + order + " موجود بالفعل في الطلبات النشطة!");
      const existing = document.querySelector('.order-card[data-order="' + order + '"]');
      if (existing) {
        existing.scrollIntoView({ behavior: "smooth", block: "center" });
        existing.classList.add("highlight-pulse");
        setTimeout(() => existing.classList.remove("highlight-pulse"), 1800);
      }
      return;
    }

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    // 2. تصفير العداد وتحديث السحابة والمخزن المحلي من نقطة الصفر
    if (useSupabase() && sb) {
      try {
        await sb.from(CFG.TABLE).upsert(
          {
            order_number: order,
            status: "preparing",
            on_way: false,
            name: "",
            phone: "",
            items: "",
            created_at: nowIso,
            updated_at: nowIso
          },
          { onConflict: "order_number" }
        );
      } catch (e) {
        console.warn(e);
      }
    }

    const s = readStore();
    s[order] = {
      status: "preparing",
      createdAt: nowMs,
      updatedAt: nowMs,
      on_way: false,
      name: "",
    };
    writeStore(s);
    cache[order] = s[order];
    notifiedOnWay.delete(order);
    bcPost({ order, status: "preparing", on_way: false, ts: nowMs });
    await refresh();
  }

  function getCallCounts() {
    try { return JSON.parse(localStorage.getItem("emad_call_counts_v1") || "{}"); } catch { return {}; }
  }
  function saveCallCounts(map) {
    try { localStorage.setItem("emad_call_counts_v1", JSON.stringify(map)); } catch {}
  }

  async function setStatus(order, status, recall, finalStatus) {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    if (recall || status === "ready") {
      notifiedOnWay.delete(order);
    }

    const counts = getCallCounts();
    if (status === "ready") {
      counts[order] = recall ? (counts[order] || 1) + 1 : 1;
    } else if (status === "done") {
      delete counts[order];
    }
    saveCallCounts(counts);

    // 1. تحديث Supabase السحابي للأوردرات الحية
    if (useSupabase() && sb) {
      try {
        const updatePayload = {
          status,
          updated_at: nowIso
        };
        if (recall || status === "ready") {
          updatePayload.on_way = false;
        }
        await sb.from(CFG.TABLE).update(updatePayload).eq("order_number", order);
        await refresh();
      } catch (e) {
        console.warn("Supabase update error:", e);
      }
    }

    // 2. تسجيل وقت الجاهزية / إعادة النداء / التسليم أو لم يستلم في Cloudflare D1
    if (CFG.STATS_API_URL && (status === "ready" || status === "done")) {
      const endpoint = status === "ready" ? "/log/ready" : "/log/done";
      const bodyPayload = status === "ready"
        ? { order_number: order, ready_at: nowIso, recall: !!recall }
        : { order_number: order, done_at: nowIso, final_status: finalStatus || "done" };
      fetch(CFG.STATS_API_URL + endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bodyPayload),
        keepalive: true
      }).catch(() => {});
    }

    // 2. تحديث التخزين المحلي وإرسال البث اللحظي دائماً (يعمل فوراً بين التابات والشاشات)
    const s = readStore();
    if (!s[order]) s[order] = { createdAt: nowMs };
    s[order].status = status;
    s[order].updatedAt = nowMs;
    if (recall || status === "ready") {
      s[order].on_way = false;
    }
    writeStore(s);
    cache[order] = s[order];

    bcPost({ order, status, on_way: false, ts: nowMs, recall: !!recall });
    if (!useSupabase()) render();
  }

  async function refresh() {
    if (useSupabase() && sb) {
      try {
        const { data } = await sb.from(CFG.TABLE).select("*").neq("status", "done").order("created_at", { ascending: true });
        cache = {};
        (data || []).forEach((r) => {
          cache[r.order_number] = {
            status: r.status,
            name: r.name || "",
            items: r.items || "",
            log_id: r.log_id || null,
            on_way: Boolean(r.on_way),
            createdAt: new Date(r.created_at || Date.now()).getTime(),
            updatedAt: new Date(r.updated_at || Date.now()).getTime(),
          };
        });
      } catch (e) {}
    } else {
      const s = readStore();
      const now = Date.now();
      cache = {};
      Object.keys(s).forEach((k) => {
        if (s[k].status === "done" && now - (s[k].updatedAt || now) > 2 * 3600 * 1000) {
          delete s[k];
          return;
        }
        if (s[k].status !== "done") {
          cache[k] = s[k];
        }
      });
      writeStore(s);
    }
    render();
  }

  function fmt(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return "منذ " + m + ":" + String(r).padStart(2, "0");
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ---------- رسم الواجهة (Render Board) ---------- */
  function render() {
    const keys = Object.keys(cache).sort((a, b) => cache[a].createdAt - cache[b].createdAt);
    const counts = getCallCounts();
    const sig = keys.map((k) => k + ":" + cache[k].status + ":" + cache[k].on_way + ":" + (cache[k].name || "") + ":" + (counts[k] || 0)).join("|");
    if (sig === lastSig) return;
    lastSig = sig;

    $("activeCount").textContent = keys.length + " نشط";
    ordersEl.innerHTML = "";

    if (!keys.length) {
      ordersEl.innerHTML =
        '<div class="card" style="grid-column:1/-1; text-align:center; padding:42px 20px;">' +
        '<div style="font-size:30px; color:var(--gold); margin-bottom:10px; opacity:0.85;"><span data-ic="coffee"></span></div>' +
        '<p class="hint" style="font-size:16px; margin:0;">في انتظار الطلبات...</p>' +
        '</div>';
      if (window.EmadIcons) window.EmadIcons.hydrate(ordersEl);
      return;
    }

    keys.forEach((order) => {
      const o = cache[order];
      const isReady = o.status === "ready";
      const isOnWay = Boolean(o.on_way);
      const callCount = isReady ? (counts[order] || 1) : 0;
      const isNoShowReady = isReady && callCount >= 5;

      // صامت تماماً بدون أي صوت على شاشة الكاشير حتى لا يقطع ساوند سيستم الكافيه
      if (isOnWay && !notifiedOnWay.has(order)) {
        notifiedOnWay.add(order);
      }

      const card = document.createElement("div");
      card.className = "order-card" + (isReady ? " is-ready" : "");
      card.dataset.order = order;

      const primaryBtn = !isReady
        ? '<button class="btn btn-gold" data-a="ready"><span data-ic="bell"></span>جاهز للاستلام</button>'
        : isNoShowReady
          ? '<button class="btn btn-red" data-a="noshow" style="background:rgba(229,72,77,0.22);color:#fca5a5;border:1px solid rgba(229,72,77,0.55);"><span data-ic="close"></span>لم يستلم</button>'
          : '<button class="btn btn-gold" data-a="recall"><span data-ic="refresh"></span>إعادة النداء (' + callCount + '/5)</button>';

      card.innerHTML =
        '<div style="display:inline-block; padding:4px 12px; border-radius:99px; font-size:12px; font-weight:800; margin-bottom:8px; ' +
        (isReady
          ? 'background:rgba(212,175,55,0.22); color:var(--gold-bright); border:1px solid rgba(212,175,55,0.5);'
          : 'background:rgba(255,255,255,0.06); color:var(--muted); border:1px solid rgba(255,255,255,0.12);') +
        '">' + (isReady ? "تم النداء — جاهز للاستلام" : "قيد التحضير") + "</div>" +
        '<div class="num">#' + escapeHtml(order) + "</div>" +
        (o.name ? '<div class="customer-badge"><span data-ic="user"></span>' + escapeHtml(o.name) + '</div>' : '') +
        '<div class="timer" data-t="' + o.createdAt + '"><span class="livedot"></span>' + fmt(Date.now() - o.createdAt) + "</div>" +
        (isOnWay
          ? '<div class="on-way-alert"><span data-ic="walk"></span>العميل في الطريق للاستلام الآن!</div>'
          : '') +
        '<div class="row">' +
        primaryBtn +
        '<button class="btn btn-green" data-a="done"><span data-ic="check"></span>تم التسليم</button>' +
        "</div>";

      card.querySelector('[data-a="ready"]')?.addEventListener("click", () => setStatus(order, "ready"));
      card.querySelector('[data-a="recall"]')?.addEventListener("click", () => setStatus(order, "ready", true));
      card.querySelector('[data-a="noshow"]')?.addEventListener("click", () => setStatus(order, "done", false, "no_show"));
      card.querySelector('[data-a="done"]').addEventListener("click", () => setStatus(order, "done"));

      ordersEl.appendChild(card);
    });

    if (window.EmadIcons) window.EmadIcons.hydrate(ordersEl);
  }

  // تحديث عدادات الوقت كل ثانية
  setInterval(() => {
    document.querySelectorAll(".timer[data-t]").forEach((el) => {
      el.innerHTML = '<span class="livedot"></span>' + fmt(Date.now() - Number(el.dataset.t));
    });
  }, 1000);

  /* ---------- إقلاع الشاشة (Boot) ---------- */
  function boot() {
    const tu = takeUrl();
    if ($("takeQr")) $("takeQr").src = qrSrc(tu);

    if ($("copyTake")) {
      $("copyTake").addEventListener("click", async () => {
        const ok = await copyText(tu);
        if (ok) {
          $("copyTake").innerHTML = '<span data-ic="check"></span>تم النسخ';
          setTimeout(() => ($("copyTake").innerHTML = '<span data-ic="copy"></span>نسخ اللينك'), 1500);
          if (window.EmadIcons) window.EmadIcons.hydrate($("copyTake"));
        }
      });
    }

    if ($("printTake")) {
      $("printTake").addEventListener("click", () => {
        const w = window.open("", "_blank");
        if (!w) return;
        w.document.write(
          "<html dir='rtl'><head><title>QR الكاونتر - عماد أفندي</title></head>" +
            "<body style='text-align:center;font-family:sans-serif;padding:40px;background:#fff;color:#000;'>" +
            "<h1 style='font-size:32px;margin-bottom:4px;'>عماد أفندي</h1>" +
            "<p style='font-size:18px;margin-top:0;'>قهوتك على أصولها</p>" +
            "<hr style='margin:20px 0;'/>" +
            "<h2>امسح الكود واستلم رقمك</h2>" +
            "<img src='" + qrSrc(tu) + "' style='width:300px;height:300px;margin:20px 0;' />" +
            "<p style='font-size:14px;direction:ltr;'>" + tu + "</p>" +
            "<script>onload=()=>{print();}<\/script></body></html>"
        );
        w.document.close();
      });
    }

    if (useSupabase() && window.supabase) {
      try {
        sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
        refresh();
        sb.channel(CFG.CHANNEL)
          .on("postgres_changes", { event: "*", schema: "public", table: CFG.TABLE }, () => refresh())
          .subscribe();
        setInterval(refresh, 3000);
      } catch (e) {
        refresh();
      }
    } else {
      refresh();
      try {
        if ("BroadcastChannel" in window) {
          bc = new BroadcastChannel(CFG.BC_NAME);
          bc.onmessage = (ev) => {
            const m = ev.data || {};
            // تحديث فوري إذا كان فيه إشعار "أنا جاي"
            if (m.order && m.on_way && cache[m.order]) {
              cache[m.order].on_way = true;
            }
            refresh();
          };
        }
      } catch {}
      window.addEventListener("storage", (e) => {
        if (e.key === CFG.STORE_KEY) refresh();
      });
      setInterval(refresh, CFG.POLL_MS || 2000);
    }
  }
})();
