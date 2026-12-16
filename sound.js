/* ============================================================
   المنادي الذكي - عماد أفندي | sound.js
   محرك صوت نقي عالي الوضوح (Dual Engine: Web Audio + HTML5 Audio)
   مع دعم كامل للاهتزاز (Vibration) وضغط الصوت واستمرار العمل في الخلفية (Keep-Alive)
   ============================================================ */
(function () {
  "use strict";

  let ctx = null;
  let compressor = null;
  let masterGain = null;
  let loopTimer = null;
  let keepAliveNode = null;
  let unlocked = false;

  // محرك احتياطي عبر عنصر Audio مسبق التحميل
  const chimeAudio = new Audio("assets/chime.wav");
  chimeAudio.preload = "auto";

  // مسار صوتي صامت مستمر في الخلفية لإبقاء قناة الصوت في نظام أندرويد نشطة دائماً
  const silenceAudio = new Audio("assets/silence.wav");
  silenceAudio.preload = "auto";
  silenceAudio.loop = true;

  // رنة حيوية عالية الوضوح (Lively Crisp Cafe Bell: A5 -> D6 -> A5 -> D6)
  const TONE_1 = 880.0;   // A5 (نغمة حية واضحة جداً)
  const TONE_2 = 1174.66; // D6 (رنين عالي النقاء يقطع ضوضاء الكافيه)

  function audio() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();

      // ضاغط ومحدد قوي لرفع وضوح الرنة حتى لو صوت الموبايل منخفض بدون تشويش
      compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-16, ctx.currentTime);
      compressor.knee.setValueAtTime(6, ctx.currentTime);
      compressor.ratio.setValueAtTime(10, ctx.currentTime);
      compressor.attack.setValueAtTime(0.002, ctx.currentTime);
      compressor.release.setValueAtTime(0.15, ctx.currentTime);

      masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(2.6, ctx.currentTime);
      masterGain.connect(compressor);
      compressor.connect(ctx.destination);
    }
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  // توليد نغمة جرس حية وقوية
  function tone(freq, startAt, duration, vol) {
    const c = audio();
    if (!c || !masterGain) return;

    const gain = c.createGain();
    gain.connect(masterGain);

    const peak = vol || 0.9;
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.linearRampToValueAtTime(peak, startAt + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

    const osc = c.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, startAt);

    // طبقة رنين غنية تبرز الرنة على سماعة الموبايل الصغيرة
    const bodyOsc = c.createOscillator();
    bodyOsc.type = "triangle";
    bodyOsc.frequency.setValueAtTime(freq, startAt);
    const bodyGain = c.createGain();
    bodyGain.gain.setValueAtTime(0.45, startAt);

    osc.connect(gain);
    bodyOsc.connect(bodyGain);
    bodyGain.connect(gain);

    osc.start(startAt);
    bodyOsc.start(startAt);
    osc.stop(startAt + duration + 0.04);
    bodyOsc.stop(startAt + duration + 0.04);
  }

  // رنة نداء سريعة وواضحة: رنتين حيويتين (دينج-دونج .. دينج-دونج) مع اهتزاز قوي
  function playPagerChime() {
    // تشغيل الاهتزاز بقوة ومدة أطول على الموبايل
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      try {
        navigator.vibrate([700, 120, 700, 120, 1000]);
      } catch (e) {}
    }

    const c = audio();
    if (c) {
      const scheduleTones = () => {
        try {
          const t = c.currentTime + 0.02;
          tone(TONE_1, t, 0.28, 0.85);
          tone(TONE_2, t + 0.12, 0.42, 0.95);
          tone(TONE_1, t + 0.48, 0.28, 0.85);
          tone(TONE_2, t + 0.60, 0.58, 1.0);
        } catch (e) {
          console.warn("Tone schedule error:", e);
        }
      };

      if (c.state === "suspended") {
        c.resume().then(scheduleTones).catch(scheduleTones);
      } else {
        scheduleTones();
      }
      return true;
    }

    // بديل احتياطي لو Web Audio غير متاح
    if (chimeAudio) {
      try {
        chimeAudio.currentTime = 0;
        chimeAudio.volume = 0.7;
        const p = chimeAudio.play();
        if (p !== undefined) {
          p.catch(() => {});
        }
      } catch (e) {}
    }

    return true;
  }

  function startChimeLoop(everyMs) {
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    playPagerChime();
    loopTimer = setInterval(playPagerChime, everyMs || 3000);
  }

  function stopChimeLoop() {
    if (loopTimer) {
      clearInterval(loopTimer);
      loopTimer = null;
    }
    if (chimeAudio) {
      try {
        chimeAudio.pause();
        chimeAudio.currentTime = 0;
      } catch (e) {}
    }
    if (silenceAudio) {
      try {
        silenceAudio.pause();
      } catch (e) {}
    }
    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.playbackState = "none";
      } catch (e) {}
    }
    // إيقاف أي اهتزاز مستمر
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      try {
        navigator.vibrate(0);
      } catch (e) {}
    }
  }

  // فك حظر الصوت في متصفحات الموبايل (Web Audio Unlock + Audio Keep-Alive)
  function unlockAudio() {
    unlocked = true;
    const c = audio();
    if (c && c.state === "suspended") {
      c.resume().catch(() => {});
    }

    // 1. تشغيل مسار صامت دائم يحافظ على اتصال المتصفح بالصوت في نظام أندرويد
    if (silenceAudio) {
      silenceAudio.volume = 0.01;
      const p = silenceAudio.play();
      if (p !== undefined) {
        p.catch(() => {});
      }
    }

    // 2. MediaSession لإخبار نظام الهاتف باستمرار نشاط الصوت
    if ("mediaSession" in navigator) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: "عماد أفندي - متابعة الطلب",
          artist: "جرس المنادي",
          album: "عماد أفندي",
          artwork: [{ src: "assets/logo.png", sizes: "512x512", type: "image/png" }]
        });
        navigator.mediaSession.playbackState = "playing";
      } catch (e) {}
    }

    // 3. تشغيل مذبذب صامت لطبقة Web Audio API
    if (c && !keepAliveNode) {
      try {
        const osc = c.createOscillator();
        const silentGain = c.createGain();
        silentGain.gain.setValueAtTime(0.00001, c.currentTime);
        osc.frequency.setValueAtTime(20, c.currentTime);
        osc.connect(silentGain);
        silentGain.connect(c.destination);
        osc.start();
        keepAliveNode = osc;
      } catch (e) {}
    }

    return true;
  }

  // نغمة تأكيد قصيرة لطيفة عند ضغط زر التفعيل
  function playConfirmBeep() {
    unlockAudio();
    const c = audio();
    if (c && c.state !== "suspended") {
      tone(TONE_2, c.currentTime + 0.02, 0.4, 0.7);
    }
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      try {
        navigator.vibrate([180, 60, 180]);
      } catch (e) {}
    }
  }

  function isUnlocked() {
    return unlocked;
  }

  window.EmadSound = {
    playPagerChime,
    startChimeLoop,
    stopChimeLoop,
    unlockAudio,
    playConfirmBeep,
    isUnlocked,
  };
})();
