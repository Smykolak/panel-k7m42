import {
  normalize,
  tryDecryptScene,
  decryptString
} from './crypto-core.js';

const STORAGE_KEY = 'mikolaj_state_v1';
const CONTENT_URL = 'content.enc.json';

/** @type {any} */
let bundle = null;

/** @type {ReturnType<typeof defaultState>} */
let state = defaultState();

let typeToken = 0;
let skipPlayback = false;
let logoClicks = 0;
let logoTimer = null;
let unreadHints = 0;
/** @type {AudioContext|null} */
let audioCtx = null;

function defaultState() {
  return {
    screen: 'login', // login | codename | scene
    currentScene: null,
    unlocked: {}, // sceneId -> canonical key used to unlock it
    sceneTitles: {}, // id -> title (do menu po odświeżeniu)
    codename: null,
    oathDone: {},
    hintsShown: {},
    // Osobna historia Pierniczka na każdy ekran/akt
    elfByScene: {},
    cache: {} // sceneId -> decrypted scene object
  };
}

/* ---------- storage ---------- */

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    state = Object.assign(defaultState(), parsed);
    if (!state.unlocked) state.unlocked = {};
    if (!state.sceneTitles) state.sceneTitles = {};
    if (!state.oathDone) state.oathDone = {};
    if (!state.hintsShown) state.hintsShown = {};
    state.cache = {};
    if (!state.elfByScene || typeof state.elfByScene !== 'object') {
      state.elfByScene = {};
    }
    // Migracja ze starego wspólnego logu
    if (Array.isArray(state.elfLog) && state.elfLog.length) {
      const key = state.currentScene || 'login';
      if (!state.elfByScene[key]) state.elfByScene[key] = state.elfLog;
      delete state.elfLog;
    }
  } catch {
    /* ignore */
  }
}

function saveState() {
  try {
    // Nie zapisujemy cache (treści / kodu karty) — tylko kanoniczne klucze.
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        screen: state.screen,
        currentScene: state.currentScene,
        unlocked: state.unlocked,
        sceneTitles: state.sceneTitles,
        codename: state.codename,
        oathDone: state.oathDone,
        hintsShown: state.hintsShown,
        elfByScene: state.elfByScene
      })
    );
  } catch {
    /* ignore */
  }
}

function resetProgress() {
  const msg =
    (bundle?.plain?.system?.resetConfirm) ||
    'Czy na pewno wyzerować postęp? Tej operacji nie da się cofnąć.';
  if (!confirm(msg)) return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  state = defaultState();
  unreadHints = 0;
  render();
}

/* ---------- helpers ---------- */

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fillCodename(text) {
  const name = state.codename || bundle?.plain?.codenameScreen?.default || 'Mami';
  return String(text ?? '').replaceAll('{{codename}}', name);
}

function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function sleepPlayback(ms, runId) {
  if (skipPlayback || reducedMotion()) return;
  const step = 80;
  let left = ms;
  while (left > 0) {
    if (runId != null && runId !== typeToken) return;
    if (skipPlayback) return;
    const chunk = Math.min(step, left);
    await sleep(chunk);
    left -= chunk;
  }
}

function updateKeyboardOffset() {
  const vv = window.visualViewport;
  if (!vv) {
    document.documentElement.style.setProperty('--kb', '0px');
    return;
  }
  const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
  document.documentElement.style.setProperty('--kb', `${Math.round(kb)}px`);
}

function ensureAudio() {
  if (reducedMotion()) return null;
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  } catch {
    return null;
  }
}

/** Miękki „tick” klawisza — rzadko, cicho (szum, nie pisk). */
function playTypeTick() {
  const ctx = ensureAudio();
  if (!ctx) return;
  const t = ctx.currentTime;
  const len = 0.018;
  const buf = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (data.length * 0.25));
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 1400;
  filter.Q.value = 0.7;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.012, t);
  gain.gain.exponentialRampToValueAtTime(0.0008, t + len);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);
  src.start(t);
  src.stop(t + len);
}

/** Jeden miękki sygnał na początek wiadomości (nie ciągły pisk). */
function playMessageBlip() {
  const ctx = ensureAudio();
  if (!ctx) return;
  const t = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(420, t);
  osc.frequency.exponentialRampToValueAtTime(320, t + 0.08);
  gain.gain.setValueAtTime(0.025, t);
  gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.1);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(t);
  osc.stop(t + 0.11);
}

function playUiSound(kind) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const t = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.connect(gain);
  gain.connect(ctx.destination);
  if (kind === 'ok') {
    osc.frequency.setValueAtTime(520, t);
    osc.frequency.exponentialRampToValueAtTime(700, t + 0.1);
    gain.gain.setValueAtTime(0.03, t);
    gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.16);
    osc.start(t);
    osc.stop(t + 0.17);
  } else if (kind === 'bad') {
    osc.frequency.setValueAtTime(220, t);
    osc.frequency.exponentialRampToValueAtTime(160, t + 0.12);
    gain.gain.setValueAtTime(0.028, t);
    gain.gain.exponentialRampToValueAtTime(0.0008, t + 0.14);
    osc.start(t);
    osc.stop(t + 0.15);
  } else if (kind === 'hint') {
    playMessageBlip();
  }
}

function wrongMessage() {
  if (elfHidden()) return 'Hasło niepoprawne. Sprawdź wiadomość od Kontakta.';
  const list = bundle?.plain?.system?.wrong_generic;
  if (Array.isArray(list) && list.length) {
    return list[Math.floor(Math.random() * list.length)];
  }
  return 'Hasło niepoprawne.';
}

function canonicalForScene(sceneId) {
  // Pierwszy alias jest kanoniczny — zapisujemy ten, którym odszyfrowaliśmy
  // po udanym decrypt, mapując przez meta / znaną listę w stanie.
  return state.unlocked[sceneId] || null;
}

/* ---------- typewriter ---------- */

async function typeText(el, text, msPerChar, runId) {
  const token = runId != null ? runId : typeToken;
  const skipBtn = $('skip-btn');
  const onSkip = () => {
    skipPlayback = true;
  };

  const delay = reducedMotion() ? 0 : msPerChar;
  if (delay > 0 && skipBtn) {
    skipBtn.hidden = false;
    skipBtn.onclick = onSkip;
  }

  el.classList.add('typing-cursor');
  if (!delay || skipPlayback) {
    el.textContent = text;
  } else {
    for (let i = 0; i < text.length; i++) {
      if (token !== typeToken || skipPlayback) {
        el.textContent = text;
        break;
      }
      el.textContent = text.slice(0, i + 1);
      if (i % 4 === 0) playTypeTick();
      await sleep(delay);
    }
  }
  el.classList.remove('typing-cursor');
  if (skipBtn && token === typeToken) {
    // zostaw przycisk jeśli jeszcze gra się toczy — ukryje go koniec playBlocks
  }
}

/* ---------- elf / hints ---------- */

function elfHidden() {
  return state.screen === 'scene' && state.cache[state.currentScene]?.hideElf === true;
}

function elfKey() {
  if (state.screen === 'login') return 'login';
  return state.currentScene || 'login';
}

function currentElfLog() {
  const key = elfKey();
  if (!state.elfByScene[key]) state.elfByScene[key] = [];
  return state.elfByScene[key];
}

function pushElf(body, label) {
  const who = label || bundle?.plain?.system?.hintLabel || 'PIERNICZEK';
  const log = currentElfLog();
  log.push({ who, body, at: Date.now() });
  if (log.length > 30) state.elfByScene[elfKey()] = log.slice(-30);
  unreadHints += 1;
  saveState();
  renderElf();
  updateAskButton();
  const badge = $('elf-badge');
  const panel = $('elf-panel');
  if (badge) {
    badge.hidden = false;
    badge.textContent = String(unreadHints);
  }
  if (panel && !panel.hidden && badge) {
    badge.hidden = true;
    unreadHints = 0;
  }
}

function renderElf() {
  const hidden = elfHidden();
  $('elf-chat').hidden = hidden;
  if (hidden) {
    $('elf-panel').hidden = true;
    $('elf-toggle').setAttribute('aria-expanded', 'false');
    return;
  }
  const box = $('elf-messages');
  if (!box) return;
  const log = currentElfLog();
  if (!log.length) {
    box.innerHTML =
      '<div class="elf-msg"><div class="who">PIERNICZEK</div><div class="body">Cześć, agentko! Jeśli utkniesz, kliknij „Zapytaj o podpowiedź”.</div></div>';
  } else {
    box.innerHTML = log
      .map(
        (m) =>
          `<div class="elf-msg"><div class="who">${esc(m.who)}</div><div class="body">${esc(m.body)}</div></div>`
      )
      .join('');
  }
  box.scrollTop = box.scrollHeight;
  updateAskButton();
}

function updateAskButton() {
  const btn = $('elf-ask');
  if (!btn) return;
  const hints = sceneHints();
  const level = currentHintLevel();
  const left = Math.max(0, Math.min(3, hints.length) - level);
  if (!hints.length) {
    btn.disabled = true;
    btn.textContent = 'Brak podpowiedzi w tej scenie';
    return;
  }
  if (left <= 0) {
    btn.disabled = true;
    btn.textContent = 'Wykorzystano wszystkie podpowiedzi';
    return;
  }
  btn.disabled = false;
  btn.textContent = `Zapytaj o podpowiedź (${left}/3)`;
}

function sceneHints() {
  if (elfHidden()) return [];
  if (state.screen === 'login') {
    return bundle?.plain?.login?.hints || [];
  }
  const id = state.currentScene;
  if (!id) return [];
  const scene = state.cache[id];
  return scene?.hints || [];
}

function currentHintLevel() {
  if (state.screen === 'login') return state.hintsShown.login || 0;
  return state.hintsShown[state.currentScene] || 0;
}

function setHintLevel(n) {
  if (state.screen === 'login') state.hintsShown.login = n;
  else if (state.currentScene) state.hintsShown[state.currentScene] = n;
  saveState();
}

function markSceneEnter() {
  unreadHints = 0;
  const badge = $('elf-badge');
  if (badge) badge.hidden = true;
  saveState();
  renderElf();
}

function askHintNow() {
  const level = currentHintLevel();
  const text = sceneHints()[level];
  if (!text || level >= 3) return;
  ensureAudio();
  setHintLevel(level + 1);
  playUiSound('hint');
  pushElf(text);
}

/* ---------- decrypt helpers ---------- */

async function unlockScene(sceneId, passwordRaw) {
  const packets = bundle?.scenes?.[sceneId];
  if (!packets) return { ok: false };
  const result = await tryDecryptScene(packets, passwordRaw, sceneId);
  if (!result.ok) return { ok: false };

  const canonical = result.data._canonicalKey || result.key;
  state.unlocked[sceneId] = canonical;
  state.cache[sceneId] = result.data;
  if (result.data.title) {
    state.sceneTitles[sceneId] = result.data.title;
  }
  saveState();
  return { ok: true, data: result.data, canonical };
}

async function unlockFinale(answer) {
  const packets = bundle?.scenes?.finale;
  const finaleId = bundle?.meta?.finaleScene || 'finale';
  if (!packets) return { ok: false };

  const previousKey = state.unlocked.akt7;
  if (!previousKey) return { ok: false };

  const unlockCfg = state.cache.akt7?.gate?.rewardUnlock || {};
  const n = normalize(answer);
  const aliases = unlockCfg.aliases || [];
  const canonicalAnswer = unlockCfg.canonical || aliases[0];
  if (!canonicalAnswer || (aliases.length && !aliases.includes(n))) {
    return { ok: false };
  }

  const sep = unlockCfg.separator || '|';
  const rewardKey = `${previousKey}${sep}${canonicalAnswer}`;
  try {
    const text = await decryptString(packets[0], rewardKey, finaleId);
    const data = JSON.parse(text);
    state.unlocked.finale = rewardKey;
    state.cache.finale = data;
    if (data.title) state.sceneTitles.finale = data.title;
    saveState();
    return { ok: true, data };
  } catch {
    return { ok: false };
  }
}

/* ---------- render blocks ---------- */

function blockHtml(block, idx) {
  const t = block.type;
  if (t === 'narration') {
    return `<div class="block block-narration" data-type="narration" data-i="${idx}"></div>`;
  }
  if (t === 'chat') {
    return `<div class="block block-chat" data-type="chat" data-i="${idx}">
      <div class="chat-avatar" aria-hidden="true">◆</div>
      <div class="chat-bubble">
        <div class="chat-speaker">${esc(block.speaker || 'Pierniczek')}</div>
        <div class="chat-text"></div>
      </div>
    </div>`;
  }
  if (t === 'dialogue') {
    return `<div class="block block-dialogue" data-type="dialogue" data-i="${idx}">
      <div class="dialogue-speaker">${esc(block.speaker || '')}</div>
      <div class="dialogue-text"></div>
    </div>`;
  }
  if (t === 'evidence') {
    return `<div class="block block-evidence" data-type="evidence" data-i="${idx}">
      <div class="evidence-title"><span aria-hidden="true">${esc(block.icon || '')}</span> ${esc(fillCodename(block.title || ''))}</div>
      <div class="evidence-text"></div>
    </div>`;
  }
  if (t === 'dossier') {
    return `<div class="block block-dossier" data-type="dossier" data-i="${idx}">
      <div class="dossier-stamp" aria-hidden="true">POUFNE</div>
      <div class="dossier-head">TECZKA</div>
      <div class="dossier-name">${esc(block.name || '')}</div>
      <div class="dossier-role">${esc(block.role || '')}</div>
      <div class="dossier-text"></div>
      <div class="dossier-meta">${esc(block.meta || '')}</div>
    </div>`;
  }
  if (t === 'notice') {
    const tone = block.tone || 'info';
    return `<div class="block block-notice ${esc(tone)}" data-type="notice" data-i="${idx}"></div>`;
  }
  if (t === 'video') {
    return `<div class="block" data-type="video" data-i="${idx}"></div>`;
  }
  if (t === 'image') {
    const src = block.src || '';
    const alt = block.alt || block.caption || 'Dowód';
    const caption = block.caption || '';
    return `<div class="block block-image" data-type="image" data-i="${idx}">
      <figure class="image-frame">
        ${caption ? `<div class="image-caption">${esc(caption)}</div>` : ''}
        <img src="${esc(src)}" alt="${esc(alt)}" />
      </figure>
    </div>`;
  }
  if (t === 'oath') {
    return `<div class="block block-oath" data-type="oath" data-i="${idx}">
      <div class="oath-text"></div>
      <button type="button" class="btn accent block oath-btn">${esc(block.button || 'PRZYJMUJĘ')}</button>
    </div>`;
  }
  if (t === 'reward') {
    return `<div class="block block-reward" data-type="reward" data-i="${idx}">
      <div class="reward-title">${esc(block.title || 'ODBIÓR PREZENTU')}</div>
      <div class="reward-note">${esc(fillCodename(block.note || ''))}</div>
      <div class="reward-message">${esc(block.message)}</div>
      <button type="button" class="btn accent copy-btn" aria-live="polite">KOPIUJ WIADOMOŚĆ</button>
    </div>`;
  }
  if (t === 'diploma') {
    return `<div class="block block-diploma" data-type="diploma" data-i="${idx}">
      <div class="diploma-corners" aria-hidden="true">✦  ✦</div>
      <h2 class="diploma-title">${esc(block.title || '')}</h2>
      <div class="diploma-body"></div>
      <div class="diploma-sign">${esc(block.signature || '')}</div>
      <div class="diploma-corners" aria-hidden="true">✦  ✦</div>
    </div>`;
  }
  return '';
}

function videoHtml(block) {
  const id = block.youtubeId || '';
  const caption = block.caption || 'TRANSMISJA';
  const sys = bundle?.plain?.system || {};
  const isPlaceholder =
    !id ||
    String(id).includes('YOUTUBE_ID') ||
    String(id).includes('PLACEHOLDER');

  if (isPlaceholder) {
    return `<div class="video-frame">
      <div class="video-caption">${esc(caption)}</div>
      <div class="video-placeholder">${esc(sys.videoUnavailable || '[TRANSMISJA NIEDOSTĘPNA]')}</div>
    </div>`;
  }

  const embed = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}`;
  const watch = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  return `<div class="video-frame">
    <div class="video-caption">${esc(caption)}</div>
    <div class="video-embed">
      <iframe src="${esc(embed)}" title="${esc(caption)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen loading="lazy"></iframe>
    </div>
  </div>
  <p class="video-fallback"><a href="${esc(watch)}" target="_blank" rel="noopener noreferrer">${esc(sys.videoFallback || 'Nie działa? Otwórz w nowej karcie')}</a></p>`;
}

function bindCopyButton(copyBtn, message) {
  copyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(message);
      copyBtn.textContent = bundle?.plain?.system?.copied || 'Skopiowano.';
    } catch {
      copyBtn.textContent = 'Przytrzymaj słowo i skopiuj ręcznie';
    }
  });
}

async function playBlocks(container, blocks, sceneId, prefixHtml = '') {
  const runId = typeToken;
  skipPlayback = false;
  const ms = bundle?.plain?.config?.typingMsPerChar ?? 18;
  const oathDone = state.oathDone[sceneId];
  const oathIndex = blocks.findIndex((b) => b.type === 'oath');
  const limit = oathIndex >= 0 && !oathDone ? oathIndex + 1 : blocks.length;
  const skipBtn = $('skip-btn');

  container.innerHTML = prefixHtml || '';
  for (let i = 0; i < limit; i++) {
    if (runId !== typeToken) return;
    const block = blocks[i];
    const wrap = document.createElement('div');
    wrap.innerHTML = blockHtml(block, i);
    const el = wrap.firstElementChild;
    if (!el) continue;
    container.appendChild(el);

    if (block.type === 'chat' || block.type === 'dialogue') {
      if (i > 0) await sleepPlayback(480, runId);
      if (runId !== typeToken) return;
      playMessageBlip();
    }

    if (block.type === 'video') {
      el.innerHTML = videoHtml(block);
      continue;
    }

    if (block.type === 'image') {
      continue;
    }

    if (block.type === 'oath') {
      const textEl = el.querySelector('.oath-text');
      await typeText(textEl, fillCodename(block.text || ''), ms, runId);
      if (runId !== typeToken) return;
      if (skipBtn) skipBtn.hidden = true;
      const btn = el.querySelector('.oath-btn');
      await new Promise((resolve) => {
        btn.addEventListener(
          'click',
          async () => {
            if (runId !== typeToken) {
              resolve();
              return;
            }
            state.oathDone[sceneId] = true;
            saveState();
            btn.disabled = true;
            const badge = document.createElement('div');
            badge.className = 'badge';
            badge.textContent = `AGENT ${state.codename || 'Mami'} · BIURO ŚW. MIKOŁAJA`;
            el.after(badge);
            await playBlocksFrom(container, blocks, oathIndex + 1, sceneId, runId);
            resolve();
          },
          { once: true }
        );
      });
      return;
    }

    if (block.type === 'reward') {
      bindCopyButton(el.querySelector('.copy-btn'), block.message);
      continue;
    }

    if (block.type === 'diploma') {
      const body = el.querySelector('.diploma-body');
      await typeText(body, fillCodename(block.body || ''), ms, runId);
      continue;
    }

    const textTarget =
      el.querySelector('.chat-text') ||
      el.querySelector('.dialogue-text') ||
      el.querySelector('.evidence-text') ||
      el.querySelector('.dossier-text') ||
      (block.type === 'notice' || block.type === 'narration' ? el : null);

    if (textTarget) {
      await typeText(
        textTarget,
        fillCodename(block.text || block.statement || ''),
        ms,
        runId
      );
    }
  }
  if (runId === typeToken && skipBtn) skipBtn.hidden = true;
}

async function playBlocksFrom(container, blocks, start, sceneId, runId) {
  const ms = bundle?.plain?.config?.typingMsPerChar ?? 18;
  const skipBtn = $('skip-btn');
  for (let i = start; i < blocks.length; i++) {
    if (runId !== typeToken) return;
    const block = blocks[i];
    const wrap = document.createElement('div');
    wrap.innerHTML = blockHtml(block, i);
    const el = wrap.firstElementChild;
    if (!el) continue;
    container.appendChild(el);

    if (block.type === 'chat' || block.type === 'dialogue') {
      await sleepPlayback(480, runId);
      if (runId !== typeToken) return;
      playMessageBlip();
    }

    if (block.type === 'video') {
      el.innerHTML = videoHtml(block);
      continue;
    }
    if (block.type === 'image') {
      continue;
    }
    if (block.type === 'reward') {
      bindCopyButton(el.querySelector('.copy-btn'), block.message);
      continue;
    }
    if (block.type === 'diploma') {
      const body = el.querySelector('.diploma-body');
      await typeText(body, fillCodename(block.body || ''), ms, runId);
      continue;
    }
    const textTarget =
      el.querySelector('.chat-text') ||
      el.querySelector('.dialogue-text') ||
      el.querySelector('.evidence-text') ||
      el.querySelector('.dossier-text') ||
      (block.type === 'notice' || block.type === 'narration' ? el : null);
    if (textTarget) {
      await typeText(
        textTarget,
        fillCodename(block.text || block.statement || ''),
        ms,
        runId
      );
    }
  }
  if (runId !== typeToken) return;
  if (skipBtn) skipBtn.hidden = true;
  showGateForScene(sceneId);
}

/* ---------- screens ---------- */

function setGateVisible(show) {
  const bar = $('gate-bar');
  if (bar) bar.hidden = !show;
}

function setFeedback(msg, ok) {
  const el = $('gate-feedback');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('ok', !!ok);
}

function shakeGate() {
  playUiSound('bad');
  const bar = $('gate-bar');
  if (!bar) return;
  bar.classList.remove('shake');
  void bar.offsetWidth;
  bar.classList.add('shake');
  setTimeout(() => bar.classList.remove('shake'), 220);
}

function showGateForScene(sceneId) {
  const scene = state.cache[sceneId];
  const gate = scene?.gate;
  const bar = $('gate-bar');
  const label = $('gate-label');
  const input = $('gate-input');
  const submit = $('gate-submit');

  if (!gate) {
    setGateVisible(false);
    return;
  }

  if (gate.type === 'button') {
    setGateVisible(true);
    if (label) {
      label.textContent = '';
      label.hidden = true;
    }
    if (input) {
      input.hidden = true;
      input.setAttribute('aria-hidden', 'true');
    }
    if (submit) {
      submit.textContent = gate.label || 'OK';
      submit.classList.add('block');
      submit.style.flex = '1';
      submit.setAttribute('aria-label', gate.label || 'OK');
      setTimeout(() => submit.focus(), 50);
    }
    setFeedback('');
    return;
  }

  setGateVisible(true);
  if (label) {
    label.hidden = false;
    label.textContent = gate.label || 'HASŁO';
  }
  if (input) {
    input.hidden = false;
    input.removeAttribute('aria-hidden');
    input.value = '';
    input.placeholder = gate.placeholder || '';
    setTimeout(() => {
      input.focus({ preventScroll: false });
      input.scrollIntoView({ block: 'nearest' });
    }, 80);
  }
  if (submit) {
    submit.textContent = 'OK';
    submit.classList.remove('block');
    submit.style.flex = '';
    submit.setAttribute('aria-label', 'Zatwierdź');
  }
  setFeedback('');
}

async function runVerifySequence() {
  playUiSound('ok');
  const steps = bundle?.plain?.system?.verifying || [
    'Weryfikacja…',
    'Odszyfrowywanie…',
    'DOSTĘP PRZYZNANY'
  ];
  for (const step of steps) {
    setFeedback(step, true);
    await sleep(400);
  }
  await sleep(200);
}

async function enterScene(sceneId, opts = {}) {
  const runId = ++typeToken;
  skipPlayback = false;
  const skipBtn = $('skip-btn');
  if (skipBtn) skipBtn.hidden = true;

  if (!state.cache[sceneId] && state.unlocked[sceneId]) {
    const packets = bundle.scenes[sceneId];
    const key = state.unlocked[sceneId];
    if (sceneId === 'finale') {
      try {
        const text = await decryptString(
          packets[0],
          key,
          bundle?.meta?.finaleScene || 'finale'
        );
        state.cache[sceneId] = JSON.parse(text);
      } catch {
        /* leave */
      }
    } else {
      const r = await tryDecryptScene(packets, key, sceneId);
      if (r.ok) state.cache[sceneId] = r.data;
      else {
        for (const p of packets || []) {
          try {
            const text = await decryptString(p, key, sceneId);
            state.cache[sceneId] = JSON.parse(text);
            break;
          } catch {
            /* next */
          }
        }
      }
    }
    if (state.cache[sceneId]?.title) {
      state.sceneTitles[sceneId] = state.cache[sceneId].title;
    }
    saveState();
  }

  const scene = state.cache[sceneId];
  if (!scene) {
    const main = $('main');
    if (main && Object.keys(state.unlocked).length) {
      main.innerHTML =
        '<p style="color:var(--alert)">Nie udało się odtworzyć tej sceny z zapisanego postępu.</p>' +
        '<p class="boot-line">Spróbuj odświeżyć stronę albo wyzeruj postęp (3× klik w logo).</p>' +
        '<button type="button" class="btn accent block" id="recover-reset">Wyzeruj postęp</button>';
      $('recover-reset')?.addEventListener('click', () => resetProgress());
      setGateVisible(false);
      return;
    }
    state.screen = 'login';
    render();
    return;
  }

  if (runId !== typeToken) return;

  state.screen = 'scene';
  state.currentScene = sceneId;
  if (scene.title) state.sceneTitles[sceneId] = scene.title;
  saveState();

  if (opts.glitch || scene.glitchOnEnter) {
    await playGlitch();
    if (runId !== typeToken) return;
  }

  const main = $('main');
  const bar = $('scene-bar');
  const menuBtn = $('menu-btn');
  if (bar) {
    bar.hidden = false;
    bar.textContent = fillCodename(scene.title || sceneId);
  }
  if (menuBtn) menuBtn.hidden = false;
  if (main) main.scrollTop = 0;
  window.scrollTo(0, 0);

  markSceneEnter();
  setGateVisible(false);
  setFeedback('');

  let finaleBanner = '';

  if (sceneId === 'finale') {
    main.innerHTML =
      `<div class="block-notice info" aria-hidden="true">Odszyfrowywanie raportu końcowego…</div>` +
      `<div class="progress-bar" aria-hidden="true"><span></span></div>`;
    await sleepPlayback(2000, runId);
    if (runId !== typeToken) return;
    finaleBanner = `<p class="finale-banner">${esc(scene.banner)}</p>`;
  }

  await playBlocks(main, scene.blocks || [], sceneId, finaleBanner);
  if (runId !== typeToken) return;

  const hasOath = (scene.blocks || []).some((b) => b.type === 'oath');
  if (!hasOath || state.oathDone[sceneId]) {
    showGateForScene(sceneId);
  }

  updateMenuButton();
}

async function playGlitch() {
  if (reducedMotion()) return;
  const overlay = $('glitch-overlay');
  document.body.classList.add('glitching');
  if (overlay) {
    overlay.hidden = false;
    overlay.setAttribute('aria-hidden', 'false');
  }
  await sleep(1500);
  document.body.classList.remove('glitching');
  if (overlay) {
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
  }
}

function renderLogin() {
  typeToken += 1;
  const login = bundle.plain.login;
  const main = $('main');
  const bar = $('scene-bar');
  const menuBtn = $('menu-btn');
  if (bar) bar.hidden = true;
  if (menuBtn) menuBtn.hidden = true;

  main.innerHTML = `<div class="login-wrap">
    <div class="login-icon" aria-hidden="true">&gt;_</div>
    <h1 class="login-title">${esc(login.title)}</h1>
    <div class="login-sub">${esc(login.subtitle)}</div>
    <hr class="login-rule" />
    <div class="login-lines">${(login.lines || []).map((l) => `<p>${esc(l)}</p>`).join('')}</div>
  </div>`;

  const gate = $('gate-bar');
  const label = $('gate-label');
  const input = $('gate-input');
  const submit = $('gate-submit');
  setGateVisible(true);
  if (label) label.textContent = login.label || 'HASŁO DOSTĘPU';
  if (input) {
    input.hidden = false;
    input.value = '';
    input.placeholder = '';
  }
  if (submit) {
    submit.textContent = login.button || 'ZATWIERDŹ';
    submit.classList.remove('block');
  }
  setFeedback('');
  state.screen = 'login';
  state.currentScene = null;
  markSceneEnter();
}

function renderCodename() {
  typeToken += 1;
  setGateVisible(false);
  const cfg = bundle.plain.codenameScreen;
  const main = $('main');
  const bar = $('scene-bar');
  if (bar) bar.hidden = true;
  main.innerHTML = `<div class="codename-wrap">
    <label for="codename-input">${esc(cfg.label)}</label>
    <div class="gate-row" style="margin-top:0.5rem">
      <input id="codename-input" class="gate-input" type="text" maxlength="32" autocomplete="off" spellcheck="false" value="${esc(cfg.default || 'Mami')}" />
      <button type="button" id="codename-btn" class="btn accent">${esc(cfg.button || 'POTWIERDŹ')}</button>
    </div>
  </div>`;
  const confirmCodename = () => {
    const v = $('codename-input')?.value?.trim() || cfg.default || 'Mami';
    state.codename = v;
    saveState();
    enterScene('akt1');
  };
  $('codename-btn')?.addEventListener('click', confirmCodename);
  $('codename-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmCodename();
    }
  });
  setTimeout(() => $('codename-input')?.focus(), 50);
}

function render() {
  renderElf();
  updateMenuButton();
  if (!bundle) {
    $('main').innerHTML = '<p>Ładowanie…</p>';
    return;
  }
  if (state.unlocked.akt1 && !state.codename) {
    renderCodename();
    return;
  }
  if (state.currentScene && state.unlocked[state.currentScene]) {
    enterScene(state.currentScene);
    return;
  }
  if (Object.keys(state.unlocked).length) {
    const order = bundle?.meta?.sceneOrder || Object.keys(state.unlocked);
    const last = [...order].reverse().find((id) => state.unlocked[id]);
    if (last) {
      enterScene(last);
      return;
    }
  }
  renderLogin();
}

function updateMenuButton() {
  const btn = $('menu-btn');
  if (!btn) return;
  const n = Object.keys(state.unlocked).length;
  btn.hidden = n === 0;
}

function openMenu(show) {
  const menu = $('scene-menu');
  if (!menu) return;
  menu.hidden = !show;
  if (!show) return;
  const list = $('scene-menu-list');
  const order = bundle?.meta?.sceneOrder || Object.keys(state.unlocked);
  list.innerHTML = '';
  for (const id of order) {
    if (!state.unlocked[id]) continue;
    const scene = state.cache[id];
    const title = scene?.title || state.sceneTitles[id] || id;
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = title;
    if (id === state.currentScene) b.classList.add('current');
    b.addEventListener('click', () => {
      openMenu(false);
      enterScene(id);
    });
    li.appendChild(b);
    list.appendChild(li);
  }
}

/* ---------- gate submit ---------- */

function cryptoAvailable() {
  return !!(globalThis.crypto && globalThis.crypto.subtle);
}

async function onGateSubmit() {
  const sceneId = state.currentScene;
  const input = $('gate-input');
  const submit = $('gate-submit');

  if (!cryptoAvailable()) {
    setFeedback(
      'Szyfrowanie niedostępne: otwórz stronę przez HTTPS (GitHub Pages) albo lokalny serwer https:// — zwykłe http://IP na telefonie nie działa.',
      false
    );
    shakeGate();
    return;
  }

  // Login
  if (state.screen === 'login') {
    const raw = input?.value || '';
    if (!raw.trim()) return;
    if (submit) submit.disabled = true;
    setFeedback(
      (bundle?.plain?.system?.verifying?.[1] || 'Odszyfrowywanie…') +
        ' (to może chwilę potrwać)',
      true
    );
    try {
      const r = await unlockScene('akt1', raw);
      if (!r.ok) {
        setFeedback(wrongMessage(), false);
        shakeGate();
        return;
      }
      await runVerifySequence();
      state.screen = 'codename';
      saveState();
      renderCodename();
    } finally {
      if (submit) submit.disabled = false;
    }
    return;
  }

  const scene = state.cache[sceneId];
  const gate = scene?.gate;
  if (!gate) return;

  // Przycisk (np. wróć do akt)
  if (gate.type === 'button') {
    if (gate.action === 'openScene' && gate.target) {
      // upewnij się, że target jest odblokowany
      if (state.unlocked[gate.target]) {
        enterScene(gate.target);
      }
    }
    return;
  }

  const raw = input?.value || '';
  if (!raw.trim()) return;
  if (submit) submit.disabled = true;
  setFeedback(
    (bundle?.plain?.system?.verifying?.[1] || 'Odszyfrowywanie…') +
      ' (to może chwilę potrwać)',
    true
  );

  try {
    // Akt 6 — gałęzie
    if (gate.branches) {
      await handleBranches(raw);
      return;
    }

    // Finał — klucz złożony
    if (gate.combinesWithKey || gate.next === 'finale') {
      const r = await unlockFinale(raw);
      if (!r.ok) {
        setFeedback(wrongMessage(), false);
        shakeGate();
        return;
      }
      await runVerifySequence();
      await enterScene('finale');
      return;
    }

    const next = gate.next;
    if (!next) return;
    const r = await unlockScene(next, raw);
    if (!r.ok) {
      setFeedback(wrongMessage(), false);
      shakeGate();
      return;
    }
    await runVerifySequence();
    await enterScene(next, { glitch: !!state.cache[next]?.glitchOnEnter });
  } finally {
    if (submit) submit.disabled = false;
  }
}

function showSpecialRejection(message) {
  setFeedback('TROP ODRZUCONY. Pole pozostaje otwarte.', false);
  shakeGate();
  const main = $('main');
  if (main) {
    main.querySelectorAll('.special-reject').forEach((el) => el.remove());
    const note = document.createElement('div');
    note.className = 'block block-notice warn special-reject';
    note.textContent = message;
    main.appendChild(note);
    note.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  pushElf(message);
}

async function handleBranches(raw) {
  const n = normalize(raw);
  const special = bundle?.plain?.special_answers || {};

  if (special[n]) {
    showSpecialRejection(special[n]);
    return;
  }

  const gate = state.cache[state.currentScene]?.gate;
  const branches = gate?.branches || {};
  const preferred = branches[n];

  // Tylko znany trop z mapy — bez próbowania wszystkich paczek (za wolne na telefonie)
  if (preferred) {
    const r = await unlockScene(preferred, raw);
    if (r.ok) {
      await runVerifySequence();
      const glitch = preferred === 'akt7' || !!r.data.glitchOnEnter;
      await enterScene(preferred, { glitch });
      return;
    }
  }

  setFeedback(wrongMessage(), false);
  shakeGate();
}

/* ---------- boot ---------- */

function bindUi() {
  $('gate-submit')?.addEventListener('click', () => onGateSubmit());
  $('gate-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onGateSubmit();
    }
  });
  $('gate-input')?.addEventListener('focus', () => updateKeyboardOffset());
  window.visualViewport?.addEventListener('resize', updateKeyboardOffset);
  window.visualViewport?.addEventListener('scroll', updateKeyboardOffset);
  window.addEventListener('resize', updateKeyboardOffset);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const menu = $('scene-menu');
    const elfPanel = $('elf-panel');
    if (menu && !menu.hidden) openMenu(false);
    if (elfPanel && !elfPanel.hidden) {
      elfPanel.hidden = true;
      $('elf-toggle')?.setAttribute('aria-expanded', 'false');
    }
  });

  $('logo-btn')?.addEventListener('click', () => {
    logoClicks += 1;
    if (logoTimer) clearTimeout(logoTimer);
    logoTimer = setTimeout(() => {
      logoClicks = 0;
    }, 1500);
    if (logoClicks >= 3) {
      logoClicks = 0;
      resetProgress();
    }
  });

  $('menu-btn')?.addEventListener('click', () => openMenu(true));
  $('menu-close')?.addEventListener('click', () => openMenu(false));
  $('scene-menu')?.addEventListener('click', (e) => {
    if (e.target === $('scene-menu')) openMenu(false);
  });

  const elfToggle = $('elf-toggle');
  const elfPanel = $('elf-panel');
  const elfClose = $('elf-close');
  const elfBadge = $('elf-badge');

  elfToggle?.addEventListener('click', () => {
    ensureAudio();
    const open = elfPanel?.hidden;
    if (elfPanel) elfPanel.hidden = !open;
    elfToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      renderElf();
      if (elfBadge) {
        elfBadge.hidden = true;
        unreadHints = 0;
      }
    }
  });
  elfClose?.addEventListener('click', () => {
    if (elfPanel) elfPanel.hidden = true;
    elfToggle?.setAttribute('aria-expanded', 'false');
  });
  $('elf-ask')?.addEventListener('click', askHintNow);
}

async function main() {
  bindUi();
  loadState();
  const mainEl = $('main');
  if (mainEl) mainEl.innerHTML = '<p style="color:var(--fg-dim)">Inicjalizacja portalu…</p>';

  if (!cryptoAvailable()) {
    if (mainEl) {
      mainEl.innerHTML =
        '<p style="color:var(--alert)">Ten adres nie obsługuje odszyfrowywania (brak bezpiecznego kontekstu).</p>' +
        '<p>Na telefonie nie używaj <code>http://192.168…</code>. Wejdź przez <strong>HTTPS</strong> (GitHub Pages albo <code>node tools/serve-https.mjs</code> → <code>https://IP:8443</code>).</p>';
    }
    return;
  }

  try {
    const res = await fetch(CONTENT_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    bundle = await res.json();
  } catch (err) {
    if (mainEl) {
      mainEl.innerHTML =
        '<p style="color:var(--alert)">Błąd ładowania content.enc.json. Uruchom przez localhost/HTTPS i wygeneruj plik przez tools/encrypt.js.</p>';
    }
    console.error(err);
    return;
  }

  render();
}

main();
