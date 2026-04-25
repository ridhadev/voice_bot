/* ─────────────────────────────────────────────────────────────────────────
   VoiceBot Studio — Frontend Logic
   ───────────────────────────────────────────────────────────────────────── */

// ── State ──────────────────────────────────────────────────────────────────
const sessionId  = crypto.randomUUID();
let currentMode  = "human";
let isRecording  = false;
let isProcessing = false;
let isPlaying    = false;
let processingSince = 0;

let mediaRecorder  = null;
let audioChunks    = [];
let currentAudio   = null;

// VAD (Voice Activity Detection)
let audioCtx       = null;
let vadAnalyser    = null;
let vadSource      = null;
let vadStream      = null;
let vadAnimFrame   = null;
let silenceTimer   = null;
let silenceCountdown = null;
let hasSpeechStarted = false;
let silenceSecondsLeft = 0;
const SILENCE_THRESHOLD = 12;   // RMS below this = silence
const SILENCE_DELAY_MS  = 5000; // auto-send after 5s silence

// Character docs
const charDocFiles = { "1": [], "2": [] };
const charDocsOpen = { "char1": false, "char2": false };

// Context files
let loadedContextFiles = [];

// Bot-to-bot
let botConversationActive = false;

const API_TIMEOUT_MS = 45000;

// ── Init ────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => setStatus("ready", "Ready"));
setInterval(() => {
  const btn = document.getElementById("record-btn");
  if (!btn) return;
  // Safety net: never leave mic disabled when app is idle.
  if (!isRecording && !isProcessing && !isPlaying) {
    btn.removeAttribute("disabled");
  }
}, 1000);

// ── Mode toggle ─────────────────────────────────────────────────────────────
function setMode(mode) {
  currentMode = mode;
  document.getElementById("btn-human-mode").classList.toggle("active", mode === "human");
  document.getElementById("btn-bot-mode").classList.toggle("active",  mode === "bot");
  document.querySelectorAll(".bot-only").forEach(el => el.classList.toggle("hidden", mode !== "bot"));
  document.getElementById("human-controls").classList.toggle("hidden", mode === "bot");
  document.getElementById("bot-controls").classList.toggle("hidden",   mode !== "bot");
  if (mode === "bot" && botConversationActive) stopBotConversation(false);
}

// ── Character subtitle ───────────────────────────────────────────────────────
function updateSubtitle(charId) {
  const name = document.getElementById(`${charId}-name`).value.trim();
  document.getElementById(`${charId}-subtitle`).textContent = name || "Unnamed";
}

// ── Config getter ────────────────────────────────────────────────────────────
function getCharConfig(n) {
  return {
    name:    document.getElementById(`char${n}-name`).value.trim() || `Bot ${n}`,
    tone:    document.getElementById(`char${n}-tone`).value.trim(),
    voice:   document.getElementById(`char${n}-voice`).value,
    quality: document.getElementById(`char${n}-quality`).value,
    charId:  String(n),
  };
}

// ── Status bar ───────────────────────────────────────────────────────────────
function setStatus(state, text) {
  document.getElementById("status-dot").className = `status-dot ${state}`;
  document.getElementById("status-text").textContent = text;
  document.getElementById("audio-bars").classList.toggle("hidden", state !== "speaking");
}

// ── Toast ─────────────────────────────────────────────────────────────────────
function toast(msg, type = "info", duration = 3500) {
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.textContent = msg;
  document.getElementById("toast-container").appendChild(el);
  setTimeout(() => el.remove(), duration);
}

// ── Chat helpers ─────────────────────────────────────────────────────────────
function hideEmptyState() {
  const es = document.getElementById("empty-state");
  if (es) es.remove();
}

function scrollToBottom() {
  const el = document.getElementById("chat-messages");
  el.scrollTop = el.scrollHeight;
}

function addMessage(sender, text, role) {
  hideEmptyState();
  const wrap   = document.createElement("div");
  wrap.className = `message-wrapper ${role === "user" ? "align-right" : "align-left"}`;

  const senderEl = document.createElement("div");
  senderEl.className = `message-sender sender-${role}`;
  senderEl.textContent = sender;

  const bubble = document.createElement("div");
  bubble.className = `message-bubble bubble-${role}`;
  bubble.textContent = text;

  const timeEl = document.createElement("div");
  timeEl.className = "message-time";
  timeEl.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  wrap.append(senderEl, bubble, timeEl);
  document.getElementById("chat-messages").appendChild(wrap);
  scrollToBottom();
}

function addThinkingBubble(sender, role) {
  hideEmptyState();
  const wrap = document.createElement("div");
  wrap.className = "message-wrapper align-left";
  wrap.id = "thinking-bubble";

  const senderEl = document.createElement("div");
  senderEl.className = `message-sender sender-${role}`;
  senderEl.textContent = sender;

  const bubble = document.createElement("div");
  bubble.className = "bubble-thinking";
  bubble.innerHTML = `<div class="thinking-dots"><span></span><span></span><span></span></div>`;

  wrap.append(senderEl, bubble);
  document.getElementById("chat-messages").appendChild(wrap);
  scrollToBottom();
}

function removeThinkingBubble() {
  document.getElementById("thinking-bubble")?.remove();
}

// ── Audio playback ───────────────────────────────────────────────────────────
function playAudioB64(b64, mimeType = "audio/mpeg") {
  return new Promise((resolve) => {
    if (currentAudio) { currentAudio.pause(); currentAudio = null; }
    const audio = new Audio(`data:${mimeType};base64,${b64}`);
    currentAudio = audio;
    isPlaying = true;
    setStatus("speaking", "Speaking…");
    document.getElementById("record-btn")?.setAttribute("disabled", "true");

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(failsafeTimer);
      currentAudio = null;
      isPlaying = false;
      setStatus("ready", "Ready");
      document.getElementById("record-btn")?.removeAttribute("disabled");
      resolve();
    };
    // Some browsers/codecs can fail silently and never fire ended/error.
    // This prevents the mic button from getting permanently locked.
    const failsafeTimer = setTimeout(done, 20000);
    audio.onended = done;
    audio.onerror = done;
    audio.play().catch(done);
  });
}

// ── VAD helpers ──────────────────────────────────────────────────────────────
function getRMS(analyser) {
  const buf = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(buf);
  const sum = buf.reduce((acc, v) => acc + v * v, 0);
  return Math.sqrt(sum / buf.length);
}

function showSilenceCountdown(secondsLeft) {
  const pill     = document.getElementById("silence-countdown");
  const label    = document.getElementById("silence-label");
  const progress = document.getElementById("silence-progress");

  pill.classList.remove("hidden");
  label.textContent = `Sending in ${secondsLeft}s…`;
  // progress bar fills from 0 to 100% as seconds count down
  const pct = ((SILENCE_DELAY_MS / 1000 - secondsLeft) / (SILENCE_DELAY_MS / 1000)) * 100;
  progress.style.width = `${pct}%`;
}

function hideSilenceCountdown() {
  document.getElementById("silence-countdown").classList.add("hidden");
  document.getElementById("silence-progress").style.width = "0%";
}

function startSilenceCountdown() {
  clearSilenceCountdown();
  silenceSecondsLeft = SILENCE_DELAY_MS / 1000;
  showSilenceCountdown(silenceSecondsLeft);

  silenceCountdown = setInterval(() => {
    silenceSecondsLeft--;
    if (silenceSecondsLeft <= 0) {
      clearSilenceCountdown();
      if (isRecording) stopRecording();  // auto-send
    } else {
      showSilenceCountdown(silenceSecondsLeft);
    }
  }, 1000);
}

function clearSilenceCountdown() {
  if (silenceCountdown) { clearInterval(silenceCountdown); silenceCountdown = null; }
  if (silenceTimer)     { clearTimeout(silenceTimer);      silenceTimer      = null; }
  hideSilenceCountdown();
}

function startVAD(stream) {
  audioCtx    = new AudioContext();
  vadAnalyser = audioCtx.createAnalyser();
  vadAnalyser.fftSize = 1024;
  vadSource   = audioCtx.createMediaStreamSource(stream);
  vadSource.connect(vadAnalyser);
  vadStream   = stream;
  hasSpeechStarted = false;

  function tick() {
    if (!isRecording) return;
    const rms = getRMS(vadAnalyser);

    if (rms >= SILENCE_THRESHOLD) {
      // Speech detected — cancel any pending silence timer
      hasSpeechStarted = true;
      clearSilenceCountdown();
    } else if (hasSpeechStarted && !silenceCountdown) {
      // Silence began — start countdown
      startSilenceCountdown();
    }
    vadAnimFrame = requestAnimationFrame(tick);
  }
  tick();
}

function stopVAD() {
  if (vadAnimFrame) { cancelAnimationFrame(vadAnimFrame); vadAnimFrame = null; }
  clearSilenceCountdown();
  vadSource?.disconnect();
  audioCtx?.close();
  audioCtx = vadAnalyser = vadSource = null;
  hasSpeechStarted = false;
}

// ── Recording ─────────────────────────────────────────────────────────────────
async function toggleRecording() {
  // Recover from stale disabled state if playback already ended.
  if (!isPlaying && !isProcessing) {
    document.getElementById("record-btn")?.removeAttribute("disabled");
  }
  // Recover stale stuck states.
  if (isPlaying && !currentAudio) isPlaying = false;
  if (isProcessing && processingSince && (Date.now() - processingSince > API_TIMEOUT_MS + 5000)) {
    isProcessing = false;
    removeThinkingBubble();
    setStatus("ready", "Ready");
  }

  if (isProcessing) {
    toast("Still processing previous request…", "info", 1200);
    return;
  }
  if (isPlaying) {
    toast("Wait for playback to finish…", "info", 1200);
    return;
  }
  isRecording ? stopRecording() : await startRecording();
}

async function startRecording() {
  try {
    if (!window.isSecureContext) {
      toast("Microphone requires HTTPS or localhost. Open via 127.0.0.1:8080.", "error", 5000);
      setStatus("ready", "Mic blocked: insecure origin");
      return;
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks  = [];
    mediaRecorder = new MediaRecorder(stream, { mimeType: bestMimeType() });

    mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunks.push(e.data); };
    mediaRecorder.onstop = async () => {
      stopVAD();
      stream.getTracks().forEach(t => t.stop());
      const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType });
      await sendVoiceMessage(blob);
    };

    mediaRecorder.start(250);
    isRecording = true;
    startVAD(stream);

    document.getElementById("record-btn").classList.add("recording");
    document.getElementById("record-label").textContent = "Tap to Stop";
    setStatus("recording", "Listening…");

  } catch (err) {
    toast("Microphone access denied.", "error");
    console.error(err);
  }
}

function stopRecording() {
  if (!mediaRecorder || mediaRecorder.state === "inactive") return;
  mediaRecorder.stop();
  isRecording = false;
  stopVAD();

  document.getElementById("record-btn").classList.remove("recording");
  document.getElementById("record-label").textContent = "Tap to Record";
}

function bestMimeType() {
  const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return types.find(t => MediaRecorder.isTypeSupported(t)) || "";
}

// ── Send voice message ────────────────────────────────────────────────────────
async function sendVoiceMessage(audioBlob) {
  isProcessing = true;
  processingSince = Date.now();
  const cfg = getCharConfig(1);
  setStatus("thinking", "Transcribing…");
  addThinkingBubble(cfg.name, "bot1");

  const form = new FormData();
  form.append("audio",          audioBlob, "recording.webm");
  form.append("session_id",     sessionId);
  form.append("character_name", cfg.name);
  form.append("character_tone", cfg.tone);
  form.append("char_id",        cfg.charId);
  form.append("tts_voice",      cfg.voice);
  form.append("tts_quality",    cfg.quality);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    setStatus("thinking", "Thinking…");
    const res = await fetch("/api/voice-chat", {
      method: "POST",
      body: form,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text || `Server error (${res.status})` };
    }

    if (!res.ok || data.error) {
      removeThinkingBubble();
      toast(data.error || "Something went wrong.", "error");
      return;
    }

    addMessage("You", data.transcript, "user");
    removeThinkingBubble();
    addMessage(cfg.name, data.response_text, "bot1");

    isProcessing = false; // allow mic unlock while audio is playing
    await playAudioB64(data.audio_b64, data.audio_mime || "audio/mpeg");

  } catch (err) {
    removeThinkingBubble();
    if (err?.name === "AbortError") {
      toast("Request timed out. Try again.", "error");
    } else {
      toast("Network error — check your connection.", "error");
    }
    console.error(err);
  } finally {
    clearTimeout(timeoutId);
    isProcessing = false;
    processingSince = 0;
    if (!isPlaying) setStatus("ready", "Ready");
    document.getElementById("record-btn")?.removeAttribute("disabled");
  }
}

// ── Bot-to-Bot ────────────────────────────────────────────────────────────────
async function startBotConversation() {
  const c1 = getCharConfig(1);
  const c2 = getCharConfig(2);

  if (!document.getElementById("char2-name").value.trim()) {
    toast("Please configure Character 2 before starting.", "error");
    return;
  }

  botConversationActive = true;
  document.getElementById("btn-start-bot").classList.add("hidden");
  document.getElementById("btn-stop-bot").classList.remove("hidden");

  hideEmptyState();
  setStatus("thinking", "Starting conversation…");

  try {
    const starter = await apiBotTurn("b1", c1, "", true);
    addMessage(c1.name, starter.text, "bot1");
    await playAudioB64(starter.audio_b64, starter.audio_mime || "audio/mpeg");

    let lastText    = starter.text;
    let activeBotId = "b2";

    while (botConversationActive) {
      const delay = parseInt(document.getElementById("bot-delay").value, 10) || 2;
      await sleep(delay * 1000);
      if (!botConversationActive) break;

      const cfg  = activeBotId === "b1" ? c1 : c2;
      const role = activeBotId === "b1" ? "bot1" : "bot2";

      addThinkingBubble(cfg.name, role);
      setStatus("thinking", `${cfg.name} is thinking…`);

      const turn = await apiBotTurn(activeBotId, cfg, lastText, false);
      removeThinkingBubble();
      if (!botConversationActive) break;

      addMessage(cfg.name, turn.text, role);
      await playAudioB64(turn.audio_b64, turn.audio_mime || "audio/mpeg");

      lastText    = turn.text;
      activeBotId = activeBotId === "b1" ? "b2" : "b1";
    }
  } catch (err) {
    toast("Bot conversation error: " + err.message, "error");
    console.error(err);
  }

  stopBotConversation(false);
}

function stopBotConversation(announce = true) {
  botConversationActive = false;
  if (currentAudio) { currentAudio.pause(); currentAudio = null; isPlaying = false; }
  removeThinkingBubble();
  document.getElementById("btn-start-bot").classList.remove("hidden");
  document.getElementById("btn-stop-bot").classList.add("hidden");
  setStatus("ready", "Ready");
  if (announce) toast("Bot conversation stopped.", "info");
}

async function apiBotTurn(botId, cfg, message, isStarter) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  const res = await fetch("/api/bot-turn", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id:     sessionId,
      bot_id:         botId,
      char_id:        cfg.charId,
      character_name: cfg.name,
      character_tone: cfg.tone,
      tts_voice:      cfg.voice,
      tts_quality:    cfg.quality,
      message,
      is_starter:     isStarter,
    }),
    signal: controller.signal,
  }).finally(() => clearTimeout(timeoutId));
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `Server error (${res.status})` };
  }
  if (!res.ok || data.error) throw new Error(data.error || "API error");
  return data;
}

// ── Character Docs upload ─────────────────────────────────────────────────────
function toggleCharDocs(charId) {
  const isOpen = charDocsOpen[charId];
  charDocsOpen[charId] = !isOpen;
  document.getElementById(`${charId}-docs-body`).classList.toggle("hidden", isOpen);
  document.getElementById(`${charId}-chevron`).classList.toggle("open", !isOpen);
}

function handleCharDocSelect(event, charId) {
  uploadCharDocs(charId, event.target.files);
  event.target.value = "";
}
function handleCharDocDrop(event, charId) {
  event.preventDefault();
  handleDragLeave(`char${charId}-docs-drop`);
  uploadCharDocs(charId, event.dataTransfer.files);
}

async function uploadCharDocs(charId, files) {
  if (!files || files.length === 0) return;

  const form = new FormData();
  form.append("session_id", sessionId);
  form.append("char_id",    charId);
  for (const f of files) form.append("files", f);

  toast("Processing character docs…", "info", 2000);

  try {
    const res  = await fetch("/api/upload-char-docs", { method: "POST", body: form });
    const data = await res.json();

    if (data.success && data.files.length > 0) {
      data.files.forEach(name => {
        if (!charDocFiles[charId].includes(name)) {
          charDocFiles[charId].push(name);
          addCharDocChip(charId, name);
        }
      });
      updateCharDocBadge(charId);
      toast(`${data.files.length} profile doc(s) loaded for Character ${charId}.`, "success");
    } else {
      toast("No text could be extracted.", "error");
    }
  } catch (err) {
    toast("Upload failed.", "error");
    console.error(err);
  }
}

function addCharDocChip(charId, name) {
  const list = document.getElementById(`char${charId}-docs-list`);
  const li   = document.createElement("li");
  li.className = "mini-file-item";
  li.innerHTML = `<span class="file-icon">📰</span><span class="file-name" title="${name}">${name}</span>`;
  list.appendChild(li);
  document.getElementById(`char${charId}-docs-clear`).classList.remove("hidden");
}

function updateCharDocBadge(charId) {
  const count  = charDocFiles[charId].length;
  const badge  = document.getElementById(`char${charId}-docs-badge`);
  badge.textContent = count;
  badge.classList.toggle("hidden", count === 0);
}

async function clearCharDocs(charId) {
  await fetch("/api/remove-char-docs", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, char_id: charId }),
  });
  charDocFiles[charId] = [];
  document.getElementById(`char${charId}-docs-list`).innerHTML = "";
  document.getElementById(`char${charId}-docs-clear`).classList.add("hidden");
  updateCharDocBadge(charId);
  toast(`Character ${charId} profile docs cleared.`, "info");
}

// ── Context upload ────────────────────────────────────────────────────────────
function handleFileSelect(event) { uploadContextFiles(event.target.files); event.target.value = ""; }
function handleContextDrop(event) {
  event.preventDefault();
  handleDragLeave("file-drop-zone");
  uploadContextFiles(event.dataTransfer.files);
}

async function uploadContextFiles(files) {
  if (!files || files.length === 0) return;
  const form = new FormData();
  form.append("session_id", sessionId);
  for (const f of files) form.append("files", f);

  toast("Uploading context files…", "info", 2000);
  try {
    const res  = await fetch("/api/upload-context", { method: "POST", body: form });
    const data = await res.json();
    if (data.success && data.files.length > 0) {
      data.files.forEach(name => {
        if (!loadedContextFiles.includes(name)) {
          loadedContextFiles.push(name);
          addContextChip(name);
        }
      });
      updateContextSubtitle();
      toast(`${data.files.length} context file(s) loaded.`, "success");
    } else {
      toast("No text could be extracted.", "error");
    }
  } catch (err) {
    toast("Upload failed.", "error");
    console.error(err);
  }
}

function addContextChip(name) {
  const list = document.getElementById("file-list");
  const li   = document.createElement("li");
  li.className = "file-item";
  const ext   = name.split(".").pop().toLowerCase();
  const icons = { pdf: "📕", docx: "📘", doc: "📘", txt: "📄", md: "📝" };
  li.innerHTML = `<span class="file-icon">${icons[ext] || "📄"}</span>
    <span class="file-name" title="${name}">${name}</span>`;
  list.appendChild(li);
  document.getElementById("btn-clear-context").classList.remove("hidden");
}

function updateContextSubtitle() {
  document.getElementById("context-subtitle").textContent = loadedContextFiles.length
    ? `${loadedContextFiles.length} file${loadedContextFiles.length > 1 ? "s" : ""} loaded`
    : "No files loaded";
}

async function clearContext() {
  await fetch("/api/remove-context", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId }),
  });
  loadedContextFiles = [];
  document.getElementById("file-list").innerHTML = "";
  document.getElementById("btn-clear-context").classList.add("hidden");
  updateContextSubtitle();
  toast("Context cleared.", "info");
}

// ── Drag-drop helpers ─────────────────────────────────────────────────────────
function handleDragOver(event, dropId) {
  event.preventDefault();
  document.getElementById(dropId)?.classList.add("drag-over");
}
function handleDragLeave(dropId) {
  document.getElementById(dropId)?.classList.remove("drag-over");
}

// ── Clear session ──────────────────────────────────────────────────────────────
async function clearSession() {
  if (botConversationActive) stopBotConversation(false);
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
  stopVAD();

  await fetch("/api/clear", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionId }),
  });

  document.getElementById("chat-messages").innerHTML = `
    <div class="empty-state" id="empty-state">
      <div class="empty-icon">🎙</div>
      <h2 class="empty-title">Ready to talk</h2>
      <p class="empty-desc">Configure your character in the sidebar,<br>then tap the microphone to begin.</p>
    </div>`;

  // Reset context
  loadedContextFiles = [];
  document.getElementById("file-list").innerHTML = "";
  document.getElementById("btn-clear-context").classList.add("hidden");
  updateContextSubtitle();

  // Reset char docs
  ["1","2"].forEach(id => {
    charDocFiles[id] = [];
    document.getElementById(`char${id}-docs-list`).innerHTML = "";
    document.getElementById(`char${id}-docs-clear`).classList.add("hidden");
    updateCharDocBadge(id);
  });

  isProcessing = isPlaying = false;
  setStatus("ready", "Ready");
  toast("Session cleared.", "info");
}

// ── Utility ────────────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
