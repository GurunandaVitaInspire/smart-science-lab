// Speech for every line in the app, in English or Telugu.
// Both play recorded clips (public/voice/en and public/voice/te); a line with no recording is spoken live.
// Engines: the device's own voice, ElevenLabs (eleven_v3/v4 speak Telugu) or Bhashini.
// Cloud clips are cached in the browser (Cache Storage), so a line costs credits only once.
import { settings, hasEleven, hasBhashini, keyHeaders } from './settings.js';
import { getLang, teClips } from './i18n.js';
import EN_CLIPS from './i18n/en-voice.json'; // what is said → numbers of the recorded clips
const clipMap = lang => (lang === 'en' ? EN_CLIPS : lang === 'te' ? teClips() : null);

let enabled = true;
export const setVoiceEnabled = on => { enabled = on; if (!on) stop(); };

const listeners = new Set();
export const onSpeakChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };
let speaking = false;
export const isSpeaking = () => speaking;
const emit = on => { speaking = on; listeners.forEach(fn => fn(on)); };

let token = 0, player = null, warned = new Set();
function warn(msg) {
  if (warned.has(msg)) return;
  warned.add(msg);
  document.dispatchEvent(new CustomEvent('speechnote', { detail: msg }));
}

/* ---------- which engine ---------- */
const deviceVoices = () => (window.speechSynthesis ? speechSynthesis.getVoices() : []);
export function engineFor(lang) {
  const e = settings.engine;
  if (e === 'eleven') return hasEleven() ? 'eleven' : 'device';
  if (e === 'bhashini') return hasBhashini() ? 'bhashini' : 'device';
  if (e === 'device') return 'device';
  // auto: Telugu lines with no recording → Bhashini, then ElevenLabs, then a Telugu device voice; English → ElevenLabs if set up
  if (lang === 'te') return hasBhashini() ? 'bhashini' : hasEleven() ? 'eleven' : 'device';
  return hasEleven() ? 'eleven' : 'device';
}

/* ---------- making text speakable ---------- */
const TE_LETTERS = { A: 'ఎ', B: 'బి', C: 'సి', D: 'డి', E: 'ఇ', F: 'ఎఫ్', G: 'జి', H: 'హెచ్', I: 'ఐ', J: 'జె', K: 'కె', L: 'ఎల్', M: 'ఎమ్', N: 'ఎన్', O: 'ఓ', P: 'పి', Q: 'క్యూ', R: 'ఆర్', S: 'ఎస్', T: 'టి', U: 'యు', V: 'వి', W: 'డబ్ల్యు', X: 'ఎక్స్', Y: 'వై', Z: 'జెడ్' };
const letter = (ch, lang) => (lang === 'te' ? TE_LETTERS[ch.toUpperCase()] || ch : ch.toUpperCase());
const WORDS = {
  en: { plus: 'plus', minus: 'minus', capital: 'capital', small: 'small', ratio: 'to', u: 'u', g: 'grams' },
  te: { plus: 'ప్లస్', minus: 'మైనస్', capital: 'పెద్ద', small: 'చిన్న', ratio: 'కి', u: 'యూనిట్లు', g: 'గ్రాములు' },
};
const FORMULA = /^\(?[A-Z][a-z]?\d*(?:\(?[A-Z][a-z]?\d*\)?\d*)*\)?\d*(?:\^\d*[+−-])?$/;

/** A chemical formula read aloud: "SO4^2−" → "S O 4, 2 minus". */
export function sayFormula(f, lang = getLang()) {
  const W = WORDS[lang] || WORDS.en;
  let [body, charge] = f.split('^');
  const parts = [];
  for (const m of body.matchAll(/([A-Z][a-z]?)|(\d+)|([()])/g)) {
    if (m[1]) parts.push([...m[1]].map(c => letter(c, lang)).join(' '));
    else if (m[2]) parts.push(m[2]);
  }
  let out = parts.join(' ');
  if (charge) {
    const n = charge.replace(/[+−-]/, ''), sign = /[+]/.test(charge) ? W.plus : W.minus;
    out += `, ${n ? n + ' ' : ''}${sign}`;
  }
  return out;
}

/** An answer choice read aloud: element symbols are spelt with capital/small so case traps can be heard. */
export function sayOption(opt, lang = getLang()) {
  const s = String(opt);
  const W = WORDS[lang] || WORDS.en;
  if (/^[A-Za-z]{1,2}$/.test(s)) return [...s].map(c => `${c === c.toUpperCase() ? W.capital : W.small} ${letter(c, lang)}`).join(', ');
  if (FORMULA.test(s) && /[\d^]|[A-Z].*[A-Z]/.test(s)) return sayFormula(s, lang);
  return speakable(s, lang);
}

/** Strip markup and turn formulas inside sentences into words. */
export function speakable(text, lang = getLang()) {
  const W = WORDS[lang] || WORDS.en;
  return String(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/(\d+)\s*:\s*(\d+)/g, `$1 ${W.ratio} $2`)
    .replace(/\b(\d+(?:\.\d+)?)\s*u\b/g, `$1 ${W.u}`)
    .replace(/\b(\d+(?:\.\d+)?)\s*g\b/g, `$1 ${W.g}`)
    .replace(/[A-Za-z0-9()]+(?:\^\d*[+−-])?/g, tok => (FORMULA.test(tok) && /\d|\^|[A-Z][a-z]?[A-Z]/.test(tok) ? sayFormula(tok, lang) : tok))
    .replace(/[·•]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ---------- cloud audio with caching ---------- */
const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); };
// key → promise of its audio: shared while it loads, so a clip is fetched once. Once Cache Storage holds it,
// it is dropped from memory; it is kept only if Cache Storage can't be used (so a paid line is fetched once).
const memo = new Map();
let store = null;
function cached(key, make) {
  if (memo.has(key)) return memo.get(key);
  const url = `https://voice.cache/${key}`;
  let keep = false;
  const p = (async () => {
    let c = null;
    try {
      c = await (store ??= caches.open('ssl-voice-v1'));
      const hit = await c.match(url);
      if (hit) return await hit.blob();
    } catch { keep = true; c = null; }
    const b = await make();
    if (c) await c.put(url, new Response(b, { headers: { 'Content-Type': b.type } })).catch(() => { keep = true; });
    return b;
  })();
  memo.set(key, p);
  p.then(() => { if (!keep) memo.delete(key); }, () => memo.delete(key));
  return p;
}

async function cloudClip(engine, text, lang) {
  if (engine === 'eleven') {
    const key = `el/${settings.elevenModel}/${settings.elevenVoice}/${lang}/${hash(text)}`;
    return cached(key, async () => {
      const r = await fetch('/api/eleven', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...keyHeaders() },
        body: JSON.stringify({ text, voiceId: settings.elevenVoice, modelId: settings.elevenModel, lang }),
      });
      if (!r.ok) throw new Error('API ' + ((await r.json().catch(() => ({}))).error || `ElevenLabs error ${r.status}`));
      return r.blob();
    });
  }
  const key = `bh/${settings.bhashiniGender}/${lang}/${hash(text)}`;
  return cached(key, async () => {
    const r = await fetch('/api/bhashini', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...keyHeaders() },
      body: JSON.stringify({ task: 'tts', text, lang, gender: settings.bhashiniGender }),
    });
    if (!r.ok) throw new Error('API ' + ((await r.json().catch(() => ({}))).error || `Bhashini error ${r.status}`));
    return r.blob();
  });
}

/* ---------- recorded voice ---------- */
/** The recorded clips for a line ({ lang, n }), or null when it has to be spoken live. */
function recorded(clips, lang) {
  const map = clipMap(lang);
  if (!clips || !map || settings.engine !== 'auto') return null;
  const nums = clips.map(k => map[k]);
  // English can always be spoken live, so a line missing any recording is said whole by the live voice
  // (Telugu leaves the missing part out: most devices have no Telugu voice)
  if (lang === 'en' && (!nums.length || nums.includes(undefined))) return null;
  return nums.flatMap((x = []) => x.map(n => ({ lang, n })));
}
// change "te1" / "en1" when clips are re-recorded, so browsers fetch the new ones
const VERSION = { te: 'te1', en: 'en1' };
const clipBlob = ({ lang, n }) => cached(`${VERSION[lang]}/${n}`, async () => {
  const r = await fetch(`/voice/${lang}/${n}.mp3`);
  if (!r.ok) throw new Error('API Recorded voice not found.');
  return r.blob();
});
async function playClips(nums, my) {
  const blobs = nums.map(clipBlob);
  blobs.forEach(b => b.catch(() => {})); // a failure is reported when its turn comes
  for (const b of blobs) if (!(await playBlob(await b, my))) return false;
  return true;
}

/* ---------- playing ---------- */
function playBlob(blob, my) {
  return new Promise(resolve => {
    if (my !== token) return resolve(false);
    const url = URL.createObjectURL(blob);
    const a = new Audio(url);
    a.playbackRate = settings.rate;
    player = a;
    const done = ok => { URL.revokeObjectURL(url); if (player === a) player = null; resolve(ok); };
    a.onended = () => done(true);
    a.onerror = () => done(false);
    a.onpause = () => { if (!a.ended) done(false); }; // stopped half way
    a.play().catch(() => done(false));
  });
}

function pickVoice(lang) {
  const vs = deviceVoices();
  const want = lang === 'te' ? /^te/i : /^en/i;
  const pref = lang === 'te' ? [/te-IN/i] : [/en-IN/i, /en-GB/i, /en-US/i];
  const list = vs.filter(v => want.test(v.lang));
  for (const p of pref) { const v = list.find(x => p.test(x.lang) && /female|zira|heera|samantha|google|neural|online/i.test(x.name)) || list.find(x => p.test(x.lang)); if (v) return v; }
  return list[0] || null;
}

function deviceSay(text, lang, my) {
  return new Promise(resolve => {
    const ss = window.speechSynthesis;
    const voice = pickVoice(lang);
    if (!ss || (lang !== 'en' && !voice)) {
      if (lang === 'te') warn('This device has no Telugu voice. Choose Auto in Settings to hear the recorded Telugu voice.');
      return resolve(false);
    }
    // long text is cut into sentences (some browsers stop after ~15 s)
    const parts = text.match(/[^.!?।]+[.!?।]?/g)?.map(s => s.trim()).filter(Boolean) || [text];
    let k = 0;
    const next = () => {
      if (my !== token) return resolve(false);
      if (k >= parts.length) return resolve(true);
      const u = new SpeechSynthesisUtterance(parts[k++]);
      if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = lang === 'te' ? 'te-IN' : 'en-IN';
      u.rate = 0.98 * settings.rate; u.pitch = 1.15;
      u.onend = next; u.onerror = () => resolve(false);
      ss.speak(u);
    };
    next();
  });
}

/** Stop whatever is being said. */
export function stop() {
  token++;
  try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
  if (player) { player.pause(); player = null; }
  emit(false);
}

/** Say one line (interrupts anything already playing). Resolves true when it was heard to the end. */
export async function say(text, { lang = getLang(), onend, clips } = {}) {
  stop();
  const ok = await sayKeep({ text, clips }, lang, token);
  onend?.();
  return ok;
}

/** Say several lines ({ text, clips }) one after another; onitem(i) fires as each starts. Returns false if interrupted. */
export async function sequence(lines, { onitem, lang = getLang() } = {}) {
  stop();
  const my = token;
  prefetch(lines, lang, my);
  for (let i = 0; i < lines.length; i++) {
    if (my !== token) return false;
    onitem?.(i);
    // say() bumps the token, so carry ours forward
    const ok = await sayKeep(lines[i], lang, my);
    if (!ok && my !== token) return false;
  }
  return true;
}
async function sayKeep({ text, clips }, lang, my) {
  if (!enabled || !text) return false;
  const words = speakable(text, lang), engine = engineFor(lang), nums = recorded(clips, lang);
  emit(true);
  let ok = false;
  try {
    if (nums) ok = await playClips(nums, my);
    else if (engine === 'device') ok = await deviceSay(words, lang, my);
    else ok = await playBlob(await cloudClip(engine, words, lang), my);
  } catch (e) {
    warn((e?.message || 'Voice service failed').replace(/^API /, '') + ' Using the device voice instead.');
    if (my === token) ok = await deviceSay(words, lang, my);
  }
  if (my === token) emit(false);
  return ok;
}

/** Fetch clips ahead of time so the next lines start without a pause. */
function prefetch(lines, lang, my) {
  if (!enabled) return;
  const engine = engineFor(lang), live = [];
  // recorded clips are small static files: ask for all of them at once
  for (const l of lines) { const nums = recorded(l.clips, lang); if (nums) nums.forEach(n => clipBlob(n).catch(() => {})); else live.push(l); }
  if (engine === 'device') return;
  // paid voices: one line at a time, and stop when the speech is interrupted
  (async () => {
    for (const { text } of live) {
      if (my !== token) return;
      try { await cloudClip(engine, speakable(text, lang), lang); } catch { return; }
    }
  })();
}
