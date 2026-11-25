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

  // رنة ناعمة وفخمة (E5 -> G#5 -> B5): الأولوية لملف الجرس الكريستالي مع بديل Web Audio نقي
  const TONE_1 = 659.25; // E5
  const TONE_2 = 830.61; // G#5
  const TONE_3 = 987.77; // B5

  function audio() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      masterGain = ctx.createGain();
      masterGain.gain.setValueAtTime(0.85, ctx.currentTime);
      masterGain.connect(ctx.destination);
    }
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function tone(freq, startAt, duration, vol) {
    const c = audio();
    if (!c || !masterGain) return;

    const gain = c.createGain();
    gain.connect(masterGain);

    const peak = vol || 0.7;
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.linearRampToValueAtTime(peak, startAt + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

    const osc = c.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, startAt);

    const over = c.createOscillator();
    over.type = "sine";
    over.frequency.setValueAtTime(freq * 2, startAt);
    const overGain = c.createGain();
    overGain.gain.setValueAtTime(0.22, startAt);
    overGain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration * 0.45);

    osc.connect(gain);
    over.connect(overGain);
    overGain.connect(gain);

    osc.start(startAt);
    over.start(startAt);
    osc.stop(startAt + duration + 0.04);
    over.stop(startAt + duration * 0.5 + 0.04);
  }

  function playWebAudioBell() {
    const c = audio();
    if (!c) return;
    const schedule = () => {
      try {
        const t = c.currentTime + 0.02;
        tone(TONE_1, t, 0.7, 0.65);
        tone(TONE_2, t + 0.16, 0.8, 0.72);
        tone(TONE_3, t + 0.33, 1.3, 0.85);
      } catch (e) {}
    };
    if (c.state === "suspended") c.resume().then(schedule).catch(schedule);
    else schedule();
  }

  function playPagerChime() {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      try {
        navigator.vibrate([700, 120, 700, 120, 1000]);
      } catch (e) {}
    }

    if (chimeAudio) {
      try {
        chimeAudio.currentTime = 0;
        chimeAudio.volume = 1.0;
        const p = chimeAudio.play();
        if (p !== undefined) {
          p.catch(() => playWebAudioBell());
        }
        return true;
      } catch (e) {}
    }

    playWebAudioBell();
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
