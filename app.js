/* ============================================================
   VISIONMATE AI — app.js (Core Application Controller)
   ============================================================ */

"use strict";

document.addEventListener("DOMContentLoaded", async () => {
  const $ = id => document.getElementById(id);
  const video = $("viewfinder");
  const canvas = $("overlay");
  const ctx = canvas.getContext("2d");

  let isRunning = false;
  let activeMode = "walk"; // 'walk' | 'social' | 'read'
  const prevAreaMap = new Map();
  let lastReactionCheck = 0;
  let cachedReactionText = "";
  let lastLogSave = 0;

  /* 1. INITIALIZE INDEXEDDB */
  let db = null;
  function initIndexedDB() {
    return new Promise((resolve) => {
      const req = indexedDB.open("VisionMateDB_v1", 1);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains("sight_logs")) {
          d.createObjectStore("sight_logs", { keyPath: "id", autoIncrement: true });
        }
        if (!d.objectStoreNames.contains("preferences")) {
          d.createObjectStore("preferences", { keyPath: "key" });
        }
      };
      req.onsuccess = () => { db = req.result; resolve(db); };
      req.onerror = () => resolve(null);
    });
  }

  function saveLog(category, message, details = {}) {
    if (!db) return;
    try {
      const tx = db.transaction("sight_logs", "readwrite");
      tx.objectStore("sight_logs").add({
        timestamp: Date.now(),
        timeStr: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
        category,
        message,
        details
      });
    } catch (_) {}
  }

  /* 2. CAMERA SETUP */
  async function initCamera() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }
    });
    video.srcObject = stream;
    return new Promise((resolve) => {
      video.onloadedmetadata = () => {
        canvas.width = video.videoWidth || 640;
        canvas.height = video.videoHeight || 480;
        resolve();
      };
    });
  }

  /* 3. LANE HIGHLIGHTS & SPATIAL FEEDBACK */
  function updateLanes(blockedZones, direction) {
    ["left", "center", "right"].forEach(z => {
      const el = $("lane-" + z);
      if (el) {
        el.classList.remove("blocked", "recommended");
        if (blockedZones.has(z)) el.classList.add("blocked");
      }
    });
    if (direction === "Move Left" && $("lane-left")) $("lane-left").classList.add("recommended");
    if (direction === "Move Right" && $("lane-right")) $("lane-right").classList.add("recommended");
  }

  function getZone(bbox, frameW) {
    const cx = bbox[0] + bbox[2] / 2;
    const r = cx / frameW;
    if (r < 0.35) return "left";
    if (r > 0.65) return "right";
    return "center";
  }

  function estimateSteps(h, frameH) {
    const focal = frameH * 0.85;
    const meters = (1.7 * focal) / Math.max(h, 1);
    return { meters: Number(meters.toFixed(1)), steps: Math.max(1, Math.round(meters / 0.75)) };
  }

  /* 4. MAIN COMPUTER VISION LOOP */
  async function visionLoop() {
    if (!isRunning) return;

    if (activeMode === "walk" || activeMode === "social") {
      try {
        const predictions = await window.VM.Detector.detect(video);
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        const blockedZones = new Set();
        const detectedObjs = [];
        let personFound = false;

        predictions.forEach(p => {
          const [x, y, w, h] = p.bbox;
          const zone = getZone(p.bbox, canvas.width);
          const dist = estimateSteps(h, canvas.height);
          const areaRatio = (w * h) / (canvas.width * canvas.height);

          const prev = prevAreaMap.get(p.class + "_" + zone) || areaRatio;
          const approaching = (areaRatio - prev) > 0.015 && areaRatio > 0.05;
          prevAreaMap.set(p.class + "_" + zone, areaRatio);

          if (dist.steps <= 4) blockedZones.add(zone);
          if (p.class === "person") personFound = true;

          detectedObjs.push({ cls: p.class, zone, steps: dist.steps, approaching });

          const isDanger = dist.steps <= 2 || approaching;
          ctx.strokeStyle = isDanger ? "#ef4444" : "#00f2fe";
          ctx.lineWidth = 3;
          ctx.strokeRect(x, y, w, h);
          ctx.fillStyle = ctx.strokeStyle;
          ctx.font = "bold 14px system-ui";
          ctx.fillText(`${p.class.toUpperCase()} • ${dist.steps} step(s) (${zone})`, x + 4, y > 22 ? y - 6 : y + 18);
        });

        // Update conversational context for VM.Chat
        window.VM.Chat.updateContext({
          lastObjects: detectedObjs.map(o => `${o.cls} on your ${o.zone}`),
          lastTime: new Date().toLocaleTimeString()
        });

        let steer = "PATH CLEAR";
        if (blockedZones.has("center")) {
          if (!blockedZones.has("right")) steer = "Move Right";
          else if (!blockedZones.has("left")) steer = "Move Left";
          else steer = "Stop! Path Blocked";
        }
        updateLanes(blockedZones, steer);

        let msg = "";
        let urgent = false;
        const hudCard = $("hud-card");
        hudCard.classList.remove("danger", "warn");

        if (detectedObjs.length === 0) {
          msg = "Path is clear ahead.";
          $("hudMain").textContent = msg;
          $("hudDirection").textContent = steer;
          $("hudSub").textContent = "No obstacles within range";
        } else {
          const primary = detectedObjs[0];
          if (primary.zone === "center" && primary.steps <= 4) {
            urgent = true;
            hudCard.classList.add(primary.steps <= 2 ? "danger" : "warn");
            msg = `${primary.cls} ${primary.steps} steps ahead. ${steer}.`;
          } else {
            msg = `${primary.cls} on your ${primary.zone}, ${primary.steps} steps away.`;
          }
          $("hudMain").textContent = msg;
          $("hudDirection").textContent = steer;
          $("hudSub").textContent = `Distance: ~${primary.steps} steps`;
        }

        window.VM.Speaker.speak(msg, { prio: urgent ? 3 : 1 });

        if (detectedObjs.length > 0 && Date.now() - lastLogSave > 4000) {
          lastLogSave = Date.now();
          saveLog(urgent ? "ALERT" : "NAV", msg);
        }
      } catch (err) {
        console.error("Vision loop error:", err);
      }
    }

    if (isRunning) {
      setTimeout(() => requestAnimationFrame(visionLoop), 250);
    }
  }

  /* 5. START BUTTON & AUDIO ACTIVATION */
  $("btnStart").onclick = async () => {
    $("start-screen").classList.add("hidden");
    await initIndexedDB();

    window.VM.Headset.start({
      single: () => window.VM.Speaker.repeat(),
      double: () => setMode("read"),
      triple: () => window.VM.Speaker.speak("VisionMate AI is active.")
    });

    window.VM.Speaker.speak(window.VM.say("welcome"), { prio: 2, force: true });

    try {
      await initCamera();
      $("hudMain").textContent = "Loading AI models...";
      await window.VM.Detector.load(msg => { $("hudMain").textContent = msg; });
      isRunning = true;
      $("hudMain").textContent = "AI Vision Active. Scanning path...";
      window.VM.Speaker.speak(window.VM.say("ready"), { prio: 1 });
      visionLoop();
    } catch (err) {
      $("hudMain").textContent = "Camera or AI load error. Please check permissions.";
      window.VM.Speaker.speak("Camera error. Please allow camera access.", { prio: 3 });
    }
  };

  /* 6. MODE TOGROLS & BUTTONS */
  function setMode(mode) {
    activeMode = mode;
    document.querySelectorAll(".dock-btn").forEach(b => b.classList.remove("active"));
    if (mode === "walk") {
      $("modeWalk").classList.add("active");
      $("hudModeLabel").textContent = "● LIVE SPATIAL GUIDANCE";
      isRunning = true;
      window.VM.Speaker.speak("Navigation mode active.", { prio: 2 });
      visionLoop();
    } else if (mode === "social") {
      $("modeSocial").classList.add("active");
      $("hudModeLabel").textContent = "● CHAT & ASSISTANT MODE";
      isRunning = false;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      updateLanes(new Set(), "");
      window.VM.Chat.respond("What is in front of me?");
    } else if (mode === "read") {
      $("modeRead").classList.add("active");
      $("hudModeLabel").textContent = "● TEXT READER";
      isRunning = false;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      updateLanes(new Set(), "");
      runOcr();
    }
  }

  $("modeWalk").onclick = () => setMode("walk");
  $("modeSocial").onclick = () => setMode("social");
  $("modeRead").onclick = () => setMode("read");

  async function runOcr() {
    $("hudMain").textContent = "Reading text...";
    window.VM.Speaker.speak("Scanning text in front of you.", { prio: 2 });
    const res = await window.VM.Detector.readText(video);
    $("hudMain").textContent = res;
    window.VM.Speaker.speak(res, { prio: 2 });
    saveLog("OCR", res);
  }

  $("btnSos").onclick = () => {
    $("hudMain").textContent = "Emergency SOS activated!";
    window.VM.Speaker.speak("Emergency SOS triggered.", { prio: 3 });
    window.VM.Fx.siren(true);
    saveLog("SOS", "Emergency SOS triggered");
  };

  // Modals
  $("btnHistory").onclick = async () => {
    if (!db) return;
    const tx = db.transaction("sight_logs", "readonly");
    const req = tx.objectStore("sight_logs").getAll();
    req.onsuccess = () => {
      const logs = (req.result || []).reverse();
      $("logList").innerHTML = logs.map(l => `<div class="log-item"><div class="log-time">${l.timeStr}</div><div>${l.message}</div></div>`).join("");
      $("historyModal").classList.add("open");
    };
  };
  $("btnCloseHistory").onclick = () => $("historyModal").classList.remove("open");

  $("btnSettings").onclick = () => $("settingsModal").classList.add("open");
  $("btnCloseSettings").onclick = () => {
    window.VM.Speaker.rate = parseFloat($("setRate").value) || 1.1;
    $("settingsModal").classList.remove("open");
    window.VM.Speaker.speak("Settings saved.", { prio: 1 });
  };
});