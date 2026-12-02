/* LinguaTutor web (iPhone/Android). Everything stays on the device: settings + data in localStorage,
   sleep-cue audio cached in IndexedDB. The browser talks directly to Google's Gemini API with the user's key. */
'use strict';
const VERSION = '1.0.0';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = (d = new Date()) => d.toLocaleDateString('en-CA');             // YYYY-MM-DD local
const addDays = (n, d = new Date()) => { const x = new Date(d); x.setDate(x.getDate() + n); return today(x); };
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9' ]+/g, ' ').trim().replace(/\s+/g, ' ');

// ------------------------------------------------------------------ storage
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('lt_' + k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem('lt_' + k, JSON.stringify(v)); },
};
const DEFAULT_SETTINGS = {
  key: '', language: 'english', explainIn: 'English',
  levels: { english: 'intermediate', spanish: 'beginner' },
  sleep: { delay: 30, duration: 60, volume: 0.15, gap: 6 },
};
let S = Object.assign({}, DEFAULT_SETTINGS, store.get('settings', {}));
S.sleep = Object.assign({}, DEFAULT_SETTINGS.sleep, S.sleep);
S.levels = Object.assign({}, DEFAULT_SETTINGS.levels, S.levels);
let DB = Object.assign({ cards: [], mistakes: [], activity: {} }, store.get('db', {}));
const saveS = () => store.set('settings', S);
const saveDB = () => store.set('db', DB);
const L = () => S.language;
const LANG = { english: { name: 'English', bcp: 'en-US' }, spanish: { name: 'Spanish', bcp: 'es-ES' } };

function toast(msg, ms = 2500) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms);
}

// ------------------------------------------------------------------ deck (SM-2), mistakes, activity
const Deck = {
  add(term, meaning, example = '') {
    term = String(term || '').trim(); meaning = String(meaning || '').trim();
    if (!term || !meaning) return false;
    if (DB.cards.some(c => c.language === L() && c.term.toLowerCase() === term.toLowerCase())) return false;
    DB.cards.push({ id: Date.now() + Math.random(), language: L(), term, meaning, example: String(example || '').trim(),
                    ease: 2.5, interval: 0, reps: 0, due: today(), added: today() });
    saveDB(); return true;
  },
  mine() { return DB.cards.filter(c => c.language === L()); },
  due(limit = 20) { return this.mine().filter(c => c.due <= today()).sort((a, b) => a.due.localeCompare(b.due)).slice(0, limit); },
  recent(days = 1) { const since = addDays(-(days - 1)); return this.mine().filter(c => c.added >= since); },
  grade(card, quality) {                                    // 0 forgot, 1 hard, 2 good, 3 easy
    const q5 = [1, 3, 4, 5][quality];
    if (q5 < 3) { card.reps = 0; card.interval = 0; }
    else {
      card.reps += 1;
      card.interval = card.reps === 1 ? 1 : card.reps === 2 ? 3 : Math.round(card.interval * card.ease);
      if (quality === 3) card.interval = Math.max(card.interval + 1, Math.round(card.interval * 1.3));
    }
    card.ease = Math.max(1.3, card.ease + 0.1 - (5 - q5) * (0.08 + (5 - q5) * 0.02));
    card.due = addDays(card.interval); saveDB(); return card.interval;
  },
  addMistake(wrong, right, why = '') {
    wrong = String(wrong || '').trim(); right = String(right || '').trim();
    if (!wrong || !right || norm(wrong) === norm(right)) return;
    if (DB.mistakes.some(m => m.language === L() && norm(m.wrong) === norm(wrong) && norm(m.right) === norm(right))) return;
    DB.mistakes.push({ id: Date.now() + Math.random(), language: L(), wrong, right, why, added: today(), fixed: 0 }); saveDB();
  },
  openMistakes(n = 8) { return DB.mistakes.filter(m => m.language === L() && m.fixed < 2).sort((a, b) => a.fixed - b.fixed || b.id - a.id).slice(0, n); },
  log(kind, n = 1) {
    const d = DB.activity[today()] ??= {}; const l = d[L()] ??= {};
    l[kind] = (l[kind] || 0) + n; saveDB();
  },
  streak() {
    let d = new Date(); if (!DB.activity[today(d)]) d.setDate(d.getDate() - 1);
    let n = 0; while (DB.activity[today(d)]) { n++; d.setDate(d.getDate() - 1); } return n;
  },
};

// ------------------------------------------------------------------ Gemini
const API = 'https://generativelanguage.googleapis.com/v1beta';
const TEXT_MODELS = ['gemini-flash-latest', 'gemini-3-flash-preview', 'gemini-flash-lite-latest', 'gemini-3.1-flash-lite'];
const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts'];
let lastModel = store.get('model', TEXT_MODELS[0]);

async function post(model, body, timeout = 30000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    return await fetch(`${API}/models/${model}:generateContent`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.key }, body: JSON.stringify(body) });
  } finally { clearTimeout(t); }
}

async function gemini(contents, system, temperature = 0.7) {
  if (!S.key) { go('settings'); throw new Error('Add your Gemini API key in Settings first.'); }
  const body = { contents, generationConfig: { responseMimeType: 'application/json', temperature } };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const errors = [];
  for (const m of [lastModel, ...TEXT_MODELS.filter(x => x !== lastModel)]) {
    let r;
    try { r = await post(m, body); } catch (e) { errors.push(`${m}: ${e.name}`); continue; }
    if (r.ok) {
      const j = await r.json().catch(() => null);
      const parsed = parseJSON(j?.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('') || '');
      if (parsed) { lastModel = m; store.set('model', m); return parsed; }
      errors.push(`${m}: bad reply (${j?.candidates?.[0]?.finishReason || 'empty'})`);   // malformed/empty -> try next model
      continue;
    }
    if ([400, 401, 403].includes(r.status)) {
      const msg = (await r.json().catch(() => ({})))?.error?.message || '';
      throw new Error(`Gemini rejected the request (${r.status}). Check your API key. ${msg.slice(0, 120)}`);
    }
    errors.push(`${m}: ${r.status}`);
  }
  throw new Error('All Gemini models are busy right now. Try again in a minute. (' + errors.join(', ') + ')');
}

function parseJSON(text) {                                 // tolerate ```json fences or text around the object
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : null; } catch { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* give up */ } }
  return null;
}

async function tts(text) {                                   // -> {pcm: Float32Array, rate}
  const body = { contents: [{ parts: [{ text: `Say softly and calmly: ${text}` }] }],
                 generationConfig: { responseModalities: ['AUDIO'] } };
  for (const m of TTS_MODELS) {
    let r; try { r = await post(m, body, 40000); } catch { continue; }
    if (!r.ok) continue;
    const part = (await r.json())?.candidates?.[0]?.content?.parts?.find(p => p.inlineData)?.inlineData;
    if (part) return decodeAudio(part.data, part.mimeType || '');
  }
  throw new Error('Could not create audio (Gemini voice busy or daily limit reached).');
}

function decodeAudio(b64, mime) {
  const bin = atob(b64); const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dv = new DataView(bytes.buffer);
  let rate = +(/rate=(\d+)/.exec(mime)?.[1] || 24000), off = 0, len = bytes.length;
  if (bin.slice(0, 4) === 'RIFF') {                         // walk WAV chunks
    let p = 12;
    while (p + 8 <= bytes.length) {
      const id = bin.slice(p, p + 4), size = dv.getUint32(p + 4, true);
      if (id === 'fmt ') rate = dv.getUint32(p + 12, true);
      if (id === 'data') { off = p + 8; len = Math.min(size, bytes.length - off); break; }
      p += 8 + size + (size & 1);
    }
  }
  const n = len >> 1, pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = dv.getInt16(off + i * 2, true) / 32768;
  return { pcm, rate };
}

const lv = () => S.levels[L()];
const P = () => ({ lang: LANG[L()].name, level: lv(), ex: S.explainIn });

function tutorSystem(topic) {
  const { lang, level, ex } = P();
  return `You are a warm, patient ${lang} conversation tutor. The learner's level is ${level}.
Explanations and meanings must be written in ${ex}.
Rules:
- Keep the conversation going in ${lang}: short natural replies (1-3 sentences), end with a question.
- Match the learner's level.
- If the learner wrote/said something wrong or unnatural, list each fix in "corrections".
- Pick 0-3 useful words or phrases from this turn worth memorising, in "new_words".
- If the learner uses ${ex} instead of ${lang}, help them say it in ${lang}.
- If the learner sent audio, write exactly what they said (with their mistakes) in "heard".
Topic/scenario: ${topic || 'free conversation'}
Respond ONLY with JSON:
{"heard":"", "reply":"...in ${lang}...", "reply_translation":"...in ${ex}...",
 "corrections":[{"wrong":"","right":"","why":"short reason in ${ex}"}],
 "new_words":[{"term":"...${lang}...","meaning":"...${ex}...","example":"short ${lang} sentence"}]}`;
}

// ------------------------------------------------------------------ audio in: mic -> 16 kHz WAV, auto-stop on pause
class Recorder {
  async start(onAutoStop) {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.chunks = []; this.t = 0; this.calib = []; this.noise = null; this.heard = false; this.quiet = 0;
    this.proc.onaudioprocess = e => {
      const d = e.inputBuffer.getChannelData(0); this.chunks.push(new Float32Array(d));
      const dur = d.length / this.ctx.sampleRate; this.t += dur;
      let s = 0; for (let i = 0; i < d.length; i++) s += d[i] * d[i]; const rms = Math.sqrt(s / d.length);
      if (this.noise === null) { this.calib.push(rms); if (this.t >= 0.3) this.noise = Math.max(this.calib.sort()[this.calib.length >> 1], 1e-4); return; }
      if (rms > Math.max(this.noise * 3, 0.008)) { this.heard = true; this.quiet = 0; } else if (this.heard) this.quiet += dur;
      if ((this.heard && this.quiet > 1.4) || (!this.heard && this.t > 8) || this.t > 30) onAutoStop?.();
    };
    src.connect(this.proc); this.proc.connect(this.ctx.destination);
  }
  async stop() {                                           // -> base64 WAV or '' if nothing heard
    if (!this.ctx) return '';
    const rate = this.ctx.sampleRate;
    this.proc.disconnect(); this.stream.getTracks().forEach(t => t.stop()); await this.ctx.close(); this.ctx = null;
    if (!this.heard) return '';
    const total = this.chunks.reduce((a, c) => a + c.length, 0), all = new Float32Array(total);
    let o = 0; for (const c of this.chunks) { all.set(c, o); o += c.length; }
    return toBase64(wav(resample(all, rate, 16000), 16000));
  }
}

function resample(x, from, to) {
  if (from === to) return x;
  const r = from / to, n = Math.floor(x.length / r), y = new Float32Array(n);
  for (let i = 0; i < n; i++) {                            // box-filter downsample (cheap anti-alias)
    const a = Math.floor(i * r), b = Math.max(a + 1, Math.floor((i + 1) * r));
    let s = 0; for (let j = a; j < b && j < x.length; j++) s += x[j]; y[i] = s / (b - a);
  }
  return y;
}

function wav(f32, rate) {                                  // Float32 -> 16-bit mono WAV bytes
  const buf = new ArrayBuffer(44 + f32.length * 2), v = new DataView(buf);
  const w = (p, s) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + f32.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, f32.length * 2, true);
  for (let i = 0; i < f32.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, f32[i])) * 32767, true);
  return new Uint8Array(buf);
}

function toBase64(bytes) {
  let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ------------------------------------------------------------------ audio out: device voices
let voices = [];
const loadVoices = () => { voices = speechSynthesis.getVoices(); };
if ('speechSynthesis' in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }

function pickVoice(bcp) {
  const base = bcp.slice(0, 2), list = voices.filter(v => v.lang.replace('_', '-').startsWith(base));
  return list.find(v => v.lang.replace('_', '-') === bcp && /enhanced|premium|neural|natural/i.test(v.name))
      || list.find(v => v.lang.replace('_', '-') === bcp) || list[0] || null;
}

function speak(text, lang = L(), rate = 0.9) {
  return new Promise(res => {
    if (!text || !('speechSynthesis' in window)) return res();
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text), bcp = lang === 'explain' ? 'en-US' : LANG[lang].bcp;
    u.lang = bcp; const v = pickVoice(bcp); if (v) u.voice = v; u.rate = rate;
    const done = () => { clearTimeout(t); res(); };
    const t = setTimeout(done, 1500 + text.length * 120);   // iOS sometimes never fires onend
    u.onend = u.onerror = done; speechSynthesis.speak(u);
  });
}

// ------------------------------------------------------------------ navigation
const TITLES = { home: 'LinguaTutor', chat: 'Conversation', speak: 'Pronunciation', review: 'Review', mistakes: 'Fix mistakes',
                 listen: 'Listening', sleep: 'Sleep cues', progress: 'Progress', settings: 'Settings' };
function go(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('hidden', s.id !== id));
  $('#title').textContent = TITLES[id]; $('#back').classList.toggle('hidden', id === 'home');
  $('#composer').classList.toggle('hidden', !(id === 'chat' && chat.tutor));
  ({ home: renderHome, review: startReview, mistakes: renderMistakes, sleep: renderSleep, progress: renderProgress, settings: renderSettings }[id] || (() => {}))();
  if (id !== 'listen') listenStop = true;
  window.scrollTo(0, 0);
}
document.querySelectorAll('[data-go]').forEach(b => b.onclick = () => { unlockAudio(); go(b.dataset.go); });
$('#back').onclick = () => go('home');
$('#lang').onchange = e => { S.language = e.target.value; saveS(); chat.tutor = null; $('#msgs').innerHTML = ''; go('home'); };

let unlocked = false;
function unlockAudio() {                                   // iOS: speech must first be started from a tap
  if (unlocked || !('speechSynthesis' in window)) return; unlocked = true;
  const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u);
}

async function busy(btn, fn) {
  const old = btn.textContent; btn.disabled = true; btn.textContent = '…';
  try { return await fn(); } catch (e) { toast(e.message, 5000); } finally { btn.disabled = false; btn.textContent = old; }
}

// ------------------------------------------------------------------ home
function renderHome() {
  const due = Deck.due(9999).length, mk = Deck.openMistakes(999).length;
  $('#stats').innerHTML = `<div><b>${Deck.streak()}🔥</b><span>day streak</span></div>
    <div><b>${Deck.mine().length}</b><span>words</span></div><div><b>${due}</b><span>due</span></div>`;
  $('#dueBadge').textContent = due || ''; $('#mistakeBadge').textContent = mk || '';
  if (!S.key) toast('Start in Settings: paste your Gemini key', 4000);
}

// ------------------------------------------------------------------ conversation
const chat = { tutor: null, history: [], rec: null, last: '' };

function addMsg(cls, html) {
  const d = document.createElement('div'); d.className = 'msg ' + cls; d.innerHTML = html;
  $('#msgs').appendChild(d); d.scrollIntoView({ behavior: 'smooth', block: 'end' }); return d;
}

async function tutorTurn(parts, shownText) {
  const contents = [...chat.history, { role: 'user', parts }];
  const data = await gemini(contents, chat.tutor);
  const said = shownText === null ? parts[0].text : (shownText ?? data.heard ?? '');
  if (shownText === undefined && said) addMsg('me', '🎤 ' + esc(said));
  chat.history = [...chat.history, { role: 'user', parts: [{ text: said || '(audio)' }] },
                  { role: 'model', parts: [{ text: data.reply || '' }] }].slice(-30);
  let html = '';
  for (const c of data.corrections || []) {
    html += `<div class="corr"><span class="wrong">${esc(c.wrong)}</span> → <span class="right">${esc(c.right)}</span> <span class="muted">${esc(c.why)}</span></div>`;
    Deck.addMistake(c.wrong, c.right, c.why);
  }
  html += `<div>${esc(data.reply)}</div>`;
  if (data.reply_translation && norm(data.reply_translation) !== norm(data.reply)) html += `<div class="tr">${esc(data.reply_translation)}</div>`;
  for (const w of data.new_words || []) if (Deck.add(w.term, w.meaning, w.example)) html += `<div class="saved">+ saved: <b>${esc(w.term)}</b> - ${esc(w.meaning)}</div>`;
  addMsg('ai', html); chat.last = data.reply || '';
  if (shownText !== null) Deck.log('chat');
  if ($('#speakReplies').checked) speak(chat.last);
}

$('#chatStart').onclick = e => busy(e.target, async () => {
  chat.tutor = tutorSystem($('#topic').value.trim()); chat.history = []; $('#msgs').innerHTML = '';
  $('#composer').classList.remove('hidden');
  await tutorTurn([{ text: '(Start the conversation with a friendly greeting and a first question.)' }], null);
});

async function sendText() {
  const t = $('#say').value.trim(); if (!t || !chat.tutor) return;
  $('#say').value = ''; addMsg('me', esc(t));
  await busy($('#send'), () => tutorTurn([{ text: t }], t));
}
$('#send').onclick = sendText;
$('#say').onkeydown = e => { if (e.key === 'Enter') sendText(); };

$('#mic').onclick = async () => {
  const btn = $('#mic');
  if (chat.rec) return finishRec();
  speechSynthesis.cancel();
  chat.rec = new Recorder();
  try { await chat.rec.start(finishRec); } catch { chat.rec = null; return toast('Microphone blocked. Allow it in iPhone Settings › Safari › Microphone.', 5000); }
  btn.classList.add('rec'); btn.textContent = '■';
  async function finishRec() {
    if (!chat.rec) return; const r = chat.rec; chat.rec = null;
    btn.classList.remove('rec'); btn.textContent = '🎤';
    const b64 = await r.stop();
    if (!b64) return toast("Didn't hear anything. Tap 🎤 and speak.");
    await busy(btn, () => tutorTurn([{ inline_data: { mime_type: 'audio/wav', data: b64 } },
      { text: '(The learner spoke this audio. Transcribe it into "heard" exactly as said, then reply as the tutor.)' }]));
  }
};

// ------------------------------------------------------------------ pronunciation
const pr = { items: [], i: 0, rec: null };
function showPhrase() {
  const p = pr.items[pr.i]; $('#pCard').classList.remove('hidden');
  $('#pCount').textContent = `Phrase ${pr.i + 1} of ${pr.items.length}`;
  $('#pText').textContent = p.text; $('#pTrans').textContent = p.translation || ''; $('#pTip').textContent = p.tip ? 'Tip: ' + p.tip : '';
  $('#pResult').innerHTML = ''; speak(p.text);
}
$('#pNew').onclick = e => busy(e.target, async () => {
  const { lang, level, ex } = P();
  const d = await gemini([{ role: 'user', parts: [{ text:
    `Create 5 ${lang} sentences for pronunciation practice for a ${level} learner. Topic: ${$('#pTopic').value.trim() || 'everyday life'}.
Vary length (3-12 words), include sounds that are hard for learners.
Respond ONLY with JSON: {"phrases":[{"text":"...${lang}...","translation":"...${ex}...","tip":"one short pronunciation tip in ${ex}"}]}` }] }], null, 0.9);
  pr.items = (d.phrases || []).filter(p => p.text); pr.i = 0; if (pr.items.length) showPhrase();
});
$('#pFromBank').onclick = () => {
  const seen = new Set(); pr.items = [...Deck.due(50), ...Deck.recent(7)].filter(c => c.example && !seen.has(c.id) && seen.add(c.id))
    .slice(0, 8).map(c => ({ text: c.example, translation: c.meaning, tip: '' }));
  pr.i = 0; pr.items.length ? showPhrase() : toast('No example sentences yet. Have a conversation first.');
};
$('#pListen').onclick = () => speak(pr.items[pr.i]?.text);
$('#pSlow').onclick = () => speak(pr.items[pr.i]?.text, L(), 0.6);
$('#pNext').onclick = () => { if (pr.i < pr.items.length - 1) { pr.i++; showPhrase(); } else toast('Done! Tap "New phrases" for more.'); };
$('#pRec').onclick = async () => {
  const btn = $('#pRec');
  if (pr.rec) return finish();
  speechSynthesis.cancel(); pr.rec = new Recorder();
  try { await pr.rec.start(finish); } catch { pr.rec = null; return toast('Microphone blocked. Allow it in Settings.', 5000); }
  btn.classList.add('rec'); btn.textContent = '■ Stop';
  async function finish() {
    if (!pr.rec) return; const r = pr.rec; pr.rec = null; btn.classList.remove('rec'); btn.textContent = '🎙️ Repeat';
    const b64 = await r.stop(); if (!b64) return toast("Didn't hear anything, try again.");
    const target = pr.items[pr.i].text, { lang, level, ex } = P();
    await busy(btn, async () => {
      const d = await gemini([{ role: 'user', parts: [{ inline_data: { mime_type: 'audio/wav', data: b64 } }, { text:
        `A ${level} ${lang} learner tried to say: "${target}". Listen to the audio and judge their pronunciation honestly but kindly.
Respond ONLY with JSON: {"heard":"exact transcription","score":0-100,"words":[{"word":"each word of the target","ok":true,"note":"short note in ${ex} if not ok"}],"tip":"one concrete tip in ${ex}"}` }] }], null, 0.2);
      const score = Math.round(+d.score || 0), col = score >= 85 ? 'right' : score >= 60 ? 'tip' : 'wrong';
      $('#pResult').innerHTML = `<p class="muted">Heard: <i>${esc(d.heard)}</i></p>
        <p>${(d.words || []).map(w => `<span class="${w.ok ? 'w-ok' : 'w-bad'}" title="${esc(w.note)}">${esc(w.word)}</span>`).join(' ')}</p>
        ${(d.words || []).filter(w => !w.ok && w.note).map(w => `<div class="corr"><b>${esc(w.word)}</b>: ${esc(w.note)}</div>`).join('')}
        <p class="big ${col === 'wrong' ? 'w-bad' : col === 'right' ? 'w-ok' : ''}">${score}%${score >= 85 ? ' Excellent!' : ''}</p>
        <div class="tip">${esc(d.tip)}</div>`;
      Deck.log('pronounce');
    });
  }
};

// ------------------------------------------------------------------ review
let rQueue = [];
function startReview() { rQueue = Deck.due(20); nextCard(); }
function nextCard() {
  const box = $('#rBox'), c = rQueue[0];
  if (!c) { box.innerHTML = `<div class="card">All done for now 🎉<br><span class="muted">Have a conversation to collect new words.</span></div>`; return; }
  box.innerHTML = `<div class="card"><div class="muted">${rQueue.length} left · meaning:</div><div class="big">${esc(c.meaning)}</div>
    <input id="rAns" placeholder="Type the ${LANG[L()].name} word" autocapitalize="off" autocomplete="off">
    <div class="row"><button id="rShow" class="primary">Check</button></div><div id="rRes"></div></div>`;
  $('#rAns').onkeydown = e => { if (e.key === 'Enter') $('#rShow').click(); };
  $('#rShow').onclick = () => {
    const ok = !!$('#rAns').value.trim() && norm($('#rAns').value) === norm(c.term);
    speak(c.term);
    $('#rRes').innerHTML = `<p>${ok ? '<span class="right">Correct!</span> ' : ''}<b>${esc(c.term)}</b><br><span class="muted">${esc(c.example)}</span></p>
      <div class="muted">How well did you know it?</div>
      <div class="grades">${['Forgot', 'Hard', 'Good', 'Easy'].map((g, i) => `<button data-q="${i}" class="${i === (ok ? 2 : 0) ? 'primary' : ''}">${g}</button>`).join('')}</div>`;
    $('#rShow').remove();
    document.querySelectorAll('[data-q]').forEach(b => b.onclick = () => {
      const days = Deck.grade(c, +b.dataset.q); Deck.log('review'); rQueue.shift();
      if (days === 0) rQueue.push(c);
      toast(days === 0 ? 'Again later today' : `Next review in ${days} day(s)`, 1200); nextCard();
    });
  };
}

// ------------------------------------------------------------------ mistakes
function renderMistakes() {
  const open = Deck.openMistakes();
  $('#mList').innerHTML = open.length ? `<div class="card"><b>Your recent mistakes</b>${open.map(m =>
    `<div class="corr"><span class="wrong">${esc(m.wrong)}</span> → <span class="right">${esc(m.right)}</span> <span class="muted">${esc(m.why)}</span></div>`).join('')}</div>`
    : '<div class="card">No open mistakes. Corrections from your conversations appear here.</div>';
  $('#mStart').classList.toggle('hidden', !open.length); $('#mBox').innerHTML = '';
}
$('#mStart').onclick = e => busy(e.target, async () => {
  const open = Deck.openMistakes(), { lang, level, ex } = P();
  const d = await gemini([{ role: 'user', parts: [{ text:
    `A ${level} ${lang} learner made these mistakes (wrong -> right):\n${open.map(m => `- ${m.wrong} -> ${m.right} (${m.why})`).join('\n')}
Write 5 NEW short ${lang} sentences that each contain the same kind of mistake, for the learner to fix.
Respond ONLY with JSON: {"drills":[{"wrong":"sentence with the mistake","right":"corrected sentence","tip":"short rule in ${ex}"}]}` }] }], null, 0.9);
  const items = (d.drills || []).filter(x => x.wrong && x.right); let i = 0, score = 0;
  const show = () => {
    if (i >= items.length) {
      const pass = score >= Math.ceil(items.length * 0.8);
      if (pass) { open.forEach(m => m.fixed++); saveDB(); }
      $('#mBox').innerHTML = `<div class="card big">${score}/${items.length} correct</div>${pass ? '<p class="right">These mistakes moved closer to mastered (2 good sessions = mastered).</p>' : ''}`;
      return;
    }
    const it = items[i];
    $('#mBox').innerHTML = `<div class="card"><div class="muted">${i + 1}/${items.length} · Fix this:</div><div class="big">${esc(it.wrong)}</div>
      <input id="mAns" placeholder="Your correction" autocapitalize="sentences"><div class="row"><button id="mCheck" class="primary">Check</button></div><div id="mRes"></div></div>`;
    $('#mAns').value = it.wrong;
    $('#mCheck').onclick = () => {
      const ok = norm($('#mAns').value) === norm(it.right); $('#mCheck').remove(); Deck.log('drill');
      const next = () => { i++; show(); };
      if (ok) { score++; $('#mRes').innerHTML = `<p class="right">Correct!</p><p class="tip">${esc(it.tip)}</p><button id="mNext" class="primary">Next ›</button>`; }
      else $('#mRes').innerHTML = `<p>Suggested: <span class="right">${esc(it.right)}</span></p><p class="tip">${esc(it.tip)}</p>
        <div class="row"><button id="mAlso">Mine was also right</button><button id="mNext" class="primary">Next ›</button></div>`;
      $('#mNext').onclick = next; const a = $('#mAlso'); if (a) a.onclick = () => { score++; next(); };
    };
  };
  show();
});

// ------------------------------------------------------------------ listening loop
let listenStop = true;
function audioCards(days, limit) {
  const seen = new Set(); return [...Deck.recent(days), ...Deck.due(50)].filter(c => !seen.has(c.id) && seen.add(c.id)).slice(0, limit);
}
$('#lPlay').onclick = async () => {
  const items = audioCards(3, 40); if (!items.length) return toast('No words yet. Have a conversation first.');
  listenStop = false; const rounds = Math.max(1, +$('#lRounds').value || 3);
  for (let r = 0; r < rounds && !listenStop; r++) {
    for (const c of items.sort(() => Math.random() - 0.5)) {
      if (listenStop) break;
      $('#lNow').innerHTML = `${esc(c.term)}<div class="muted">round ${r + 1}/${rounds}</div>`;
      await speak(c.term); await sleepMs(2500); if (listenStop) break;
      $('#lNow').innerHTML = `${esc(c.term)}<div class="muted">${esc(c.meaning)}</div>`;
      await speak(c.meaning, 'explain'); await sleepMs(600); await speak(c.term); await sleepMs(600);
      if (c.example) await speak(c.example); await sleepMs(1200);
    }
    if (!listenStop) Deck.log('listen');
  }
  $('#lNow').textContent = listenStop ? '' : 'Finished ✔';
};
$('#lStop').onclick = () => { listenStop = true; speechSynthesis.cancel(); };

// ------------------------------------------------------------------ sleep cue mode
const idb = {                                              // tiny IndexedDB key-value store for cue audio
  db: null,
  async open() { return this.db ??= await new Promise((res, rej) => { const r = indexedDB.open('linguatutor', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('cues'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  async get(k) { const db = await this.open(); return new Promise(res => { const q = db.transaction('cues').objectStore('cues').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); },
  async set(k, v) { const db = await this.open(); return new Promise(res => { const t = db.transaction('cues', 'readwrite'); t.objectStore('cues').put(v, k); t.oncomplete = res; t.onerror = res; }); },
};
const NIGHT_RATE = 8000;                                    // low sample rate keeps a 90-min track small

async function cueFor(c) {                                  // Float32 @ 8 kHz, cached per word
  const k = `${c.language}|${c.term.toLowerCase()}`; let v = await idb.get(k);
  if (!v) { const { pcm, rate } = await tts(c.term); v = resample(pcm, rate, NIGHT_RATE); await idb.set(k, v); }
  return v;
}

function sleepWords() { return (audioCards(1, 15).length ? audioCards(1, 15) : audioCards(3, 15)); }

function renderSleep() {
  const w = sleepWords();
  $('#sWords').innerHTML = w.length ? `Tonight's words (${w.length}): ${w.map(c => esc(c.term)).join(', ')}` : 'No recent words yet. Learn some words today first.';
  $('#sDelay').value = S.sleep.delay; $('#sDur').value = S.sleep.duration; $('#sVol').value = S.sleep.volume;
}
const readSleep = () => { S.sleep.delay = Math.min(45, Math.max(0, +$('#sDelay').value || 0)); S.sleep.duration = Math.min(75, Math.max(5, +$('#sDur').value || 60));
                          S.sleep.volume = +$('#sVol').value; saveS(); };

$('#sStudy').onclick = async e => {
  const w = sleepWords(); if (!w.length) return toast('No words to study yet.');
  const btn = e.target; btn.disabled = true; listenStop = false;
  for (let r = 0; r < 2 && !listenStop; r++) for (const c of w) {
    if (listenStop) break; btn.textContent = `${c.term} - ${c.meaning}`;
    await speak(c.term); await sleepMs(500); await speak(c.meaning, 'explain'); await sleepMs(500); await speak(c.term); await sleepMs(1800);
  }
  btn.disabled = false; btn.textContent = '1 · Bedtime study (5 min) ✔'; Deck.log('listen');
};

function buildNight(cues, delayMin, durMin, vol, gap) {   // -> WAV bytes, written straight as 16-bit PCM
  const R = NIGHT_RATE, total = Math.round((delayMin + durMin) * 60 * R);
  const buf = new ArrayBuffer(44 + total * 2), v = new DataView(buf), pcm = new Int16Array(buf, 44);
  const w = (p, s) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + total * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, R, true); v.setUint32(28, R * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, total * 2, true);
  let p = Math.round(delayMin * 60 * R); const start = p, gapN = Math.round(gap * R);
  let order = [];
  while (p < total) {
    if (!order.length) order = cues.map((_, i) => i).sort(() => Math.random() - 0.5);
    const cue = cues[order.pop()], g = vol * Math.min(1, 0.2 + (p - start) / R / 300) * 32767;   // fade in over 5 min
    for (let i = 0; i < cue.length && p + i < total; i++) pcm[p + i] = Math.max(-32767, Math.min(32767, cue[i] * g));
    p += cue.length + gapN;
  }
  return new Uint8Array(buf);
}

let nightUrl = null;
function playBlob(bytes) {
  const a = $('#sAudio'); if (nightUrl) URL.revokeObjectURL(nightUrl);
  nightUrl = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })); a.src = nightUrl; return a.play();
}

$('#sTest').onclick = e => busy(e.target, async () => {
  readSleep(); const w = sleepWords(); if (!w.length) throw new Error('No words yet.');
  const cue = await cueFor(w[0]); await playBlob(buildNight([cue], 0, cue.length / NIGHT_RATE / 60 + 0.01, S.sleep.volume, 0.1));
  toast('Should be barely audible from your pillow. Adjust the slider or phone volume.', 4000);
});

$('#sStart').onclick = e => busy(e.target, async () => {
  readSleep(); const w = sleepWords(); if (!w.length) throw new Error('No words yet. Learn some words today first.');
  const cues = [];
  for (const [i, c] of w.entries()) { $('#sStatus').textContent = `Preparing audio ${i + 1}/${w.length}…`; try { cues.push(await cueFor(c)); } catch (err) { if (!cues.length && i === w.length - 1) throw err; } }
  if (!cues.length) throw new Error('Could not prepare audio.');
  const { delay, duration, volume, gap } = S.sleep;
  await playBlob(buildNight(cues, delay, duration, volume, gap));
  const t0 = new Date(Date.now() + delay * 60000), t1 = new Date(t0.getTime() + duration * 60000), hm = d => d.toTimeString().slice(0, 5);
  $('#sStatus').innerHTML = `🌙 Good night. Cues ${hm(t0)}–${hm(t1)} (${cues.length} words). You can lock the phone now.<br>In the morning, do <b>Review</b>.`;
  $('#sStop').classList.remove('hidden'); Deck.log('sleep');
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: 'Sleep cues', artist: 'LinguaTutor' });
});
$('#sStop').onclick = () => { const a = $('#sAudio'); a.pause(); a.removeAttribute('src'); a.load(); $('#sStop').classList.add('hidden'); $('#sStatus').textContent = 'Stopped.'; };
$('#sAudio').onended = () => { $('#sStop').classList.add('hidden'); };

// ------------------------------------------------------------------ progress
const KINDS = { chat: 'chat', review: 'review', pronounce: 'speak', drill: 'drill', listen: 'listen', sleep: 'sleep' };
function renderProgress() {
  $('#prStats').innerHTML = `<div><b>${Deck.streak()}🔥</b><span>streak</span></div><div><b>${Deck.mine().length}</b><span>words</span></div>
    <div><b>${Deck.mine().filter(c => c.interval >= 21).length}</b><span>learned</span></div><div><b>${Deck.openMistakes(999).length}</b><span>mistakes</span></div>`;
  let rows = '';
  for (let i = 6; i >= 0; i--) {
    const d = addDays(-i), a = DB.activity[d]?.[L()] || {};
    rows += `<tr><td>${new Date(d + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}</td>${Object.keys(KINDS).map(k => `<td>${a[k] || ''}</td>`).join('')}</tr>`;
  }
  $('#prTable').innerHTML = `<table><tr><th>Day</th>${Object.values(KINDS).map(k => `<th>${k}</th>`).join('')}</tr>${rows}</table>`;
  $('#prWords').innerHTML = `<table><tr><th>Word</th><th>Meaning</th><th>Next</th></tr>${Deck.mine().slice().reverse().slice(0, 60)
    .map(c => `<tr><td>${esc(c.term)}</td><td>${esc(c.meaning)}</td><td>${c.due.slice(5)}</td></tr>`).join('')}</table>`;
}

// ------------------------------------------------------------------ settings & backup
function renderSettings() { $('#key').value = S.key; $('#level').value = lv(); $('#explainIn').value = S.explainIn; $('#ver').textContent = `Version ${VERSION}`; }
$('#saveSettings').onclick = () => {
  S.key = $('#key').value.trim(); S.levels[L()] = $('#level').value; S.explainIn = $('#explainIn').value.trim() || 'English';
  saveS(); chat.tutor = null; toast('Saved ✔'); go('home');
};
$('#export').onclick = () => {
  const blob = new Blob([JSON.stringify({ app: 'linguatutor', version: 1, exported: new Date().toISOString(), ...DB }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `linguatutor-backup-${today()}.json`; a.click();
};
$('#import').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const d = JSON.parse(await f.text()); if (d.app !== 'linguatutor') throw new Error('Not a LinguaTutor backup.');
    let added = 0;
    for (const c of d.cards || []) if (!DB.cards.some(x => x.language === c.language && x.term.toLowerCase() === c.term.toLowerCase())) { DB.cards.push(c); added++; }
    for (const m of d.mistakes || []) if (!DB.mistakes.some(x => x.language === m.language && norm(x.wrong) === norm(m.wrong))) DB.mistakes.push(m);
    for (const [day, langs] of Object.entries(d.activity || {})) for (const [lg, kinds] of Object.entries(langs))
      for (const [k, n] of Object.entries(kinds)) { const t = (DB.activity[day] ??= {})[lg] ??= {}; t[k] = Math.max(t[k] || 0, n); }
    saveDB(); toast(`Imported ✔ ${added} new words`); go('home');
  } catch (err) { toast('Import failed: ' + err.message, 5000); }
  e.target.value = '';
};

// ------------------------------------------------------------------ boot
$('#lang').value = S.language;
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
go('home');
