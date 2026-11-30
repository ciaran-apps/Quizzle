/**
 * Writes Quizzle's daily questions. Run by the GitHub Action in
 * .github/workflows/daily-questions.yml every evening.
 *
 * For each day it asks an AI for twice as many questions as needed, has a
 * second AI call fact-check them, drops anything doubtful or already used,
 * and saves the result to questions/YYYY-MM-DD.json, which the app reads.
 *
 * The AI is Google's Gemini API on its free tier (no card, no charges):
 * requests over the free limit simply fail, they're never billed.
 *
 * Usage: node scripts/generate.mjs            (builds today and tomorrow if missing)
 *        node scripts/generate.mjs 2026-12-25 (builds that date if missing)
 * Needs the GEMINI_API_KEY environment variable (a repo secret in the Action).
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Free-tier Gemini models, tried in order. If one isn't available (Google
// renames and retires models now and then), the next is used.
const MODELS = (process.env.QUIZZLE_MODELS ||
  "gemini-3.8-flash,gemini-3.6-flash,gemini-3-flash-preview,gemini-2.5-flash").split(",");
const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const API_KEY = process.env.GEMINI_API_KEY;
const TIMEZONE = "Europe/London";   // when "today" flips over
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Who the questions are for. Music and pop culture are tuned to her taste.
const PLAYER = "a woman in her late 30s from the UK who grew up in the 1990s and loved 90s pop and boybands";

const QUIZZES = {
  general: {
    label: "General Knowledge",
    count: 5,
    brief: "General knowledge: geography, science, nature, history, food and drink, language and words, the human body, space, landmarks, inventions, sport.",
    pitch: "Pitch them at a typical UK pub quiz: challenging but fair, the kind of question where most people think \"I should know this\". Roughly 30% easy, 50% medium, 20% hard. Skip the most famous \"everyone knows it\" facts (capital of France, who painted the Mona Lisa), but don't hunt for little-known facts either.",
  },
  pop: {
    label: "Pop Culture",
    count: 5,
    brief: `Pop culture she'd remember and enjoy. Mostly the 1990s and 2000s (about 75%): teen and Saturday-morning TV (Live & Kicking, SMTV Live, CD:UK, Byker Grove, Grange Hill), Friends, Sabrina, Dawson's Creek, Buffy, Neighbours, Home and Away, rom-coms and teen films, 90s Disney, Spice World, Big Brother, Popstars, Pop Idol, The X Factor, teen magazines (Smash Hits, Just Seventeen, Bliss, Sugar), toys and crazes (Tamagotchi, Furby, Polly Pocket), fashion and beauty trends, adverts and catchphrases. The rest from the 2010s to today. Celebrities only for their careers and work.`,
    pitch: "Pitch them so she gets most right but has to think: roughly 25% easy, 55% medium, 20% hard. Skip the obvious (\"Which coffee shop do the Friends meet in?\") but no deep cuts only a superfan would know.",
  },
  music: {
    label: "Music Trivia",
    count: 5,
    brief: `Pop music she'd love. About 60% 1990s pop: boybands (Take That, Boyzone, Westlife, East 17, Backstreet Boys, *NSYNC, 911, Five, Another Level, A1, Boyz II Men, New Kids revivals), girl groups (Spice Girls, All Saints, Eternal, B*Witched, Cleopatra, TLC, Destiny's Child), pop acts (Steps, S Club 7, Billie Piper, Britney, Aqua, Robbie Williams solo), UK charts and Christmas number ones, Top of the Pops, the Brits, Smash Hits Poll Winners Party, music videos and dance routines, band members and nicknames, splits, solo careers and reunions. About 30% 2000s pop (Pop Idol, Popstars, Hear'Say, Liberty X, Girls Aloud, Sugababes, Atomic Kitten, Busted, McFly, Blue, Westlife's later years, Justin Timberlake, Christina Aguilera, early X Factor acts). About 10% 2010s to today pop (One Direction, Little Mix, Take That's comeback, 90s reunion tours). Avoid 1980s synth-pop and new wave, rock, metal, indie and Britpop lad bands, and anything before 1990.`,
    pitch: "Pitch them so a real 90s pop fan gets most right but has to think: roughly 25% easy, 55% medium, 20% hard. Good questions are about who sang what, band members, album and song titles, chart moments, videos, TV appearances, solo careers and reunions. Skip the very obvious (\"Who sang Wannabe?\") and never ask about B-sides, songwriters, producers, exact chart weeks or minor chart positions.",
  },
  mix: {
    label: "Daily Mix",
    count: 10,
    brief: "Half general knowledge, half pop culture and pop music she'd enjoy, mostly from the 1990s and 2000s (boybands, girl groups, teen TV, films, charts).",
    pitch: "Pitch them so she gets most right but has to think: roughly 25% easy, 55% medium, 20% hard. No deep cuts only a superfan would know.",
  },
};

/* ------------------------------------------------------------------ */

async function main() {
  if (!API_KEY) {
    console.log("::warning::GEMINI_API_KEY isn't set, so no questions were written. The app will use its backup questions. See README.md.");
    return;
  }
  const dates = process.argv[2] ? [process.argv[2]] : [dateIn(TIMEZONE), dateIn(TIMEZONE, 1)];
  for (const date of dates) {
    const file = join(ROOT, "questions", `${date}.json`);
    if (existsSync(file)) { console.log(`${date}: already done`); continue; }
    console.log(`${date}: writing questions…`);
    const day = { date, quizzes: {} };
    for (const [key, cfg] of Object.entries(QUIZZES)) {
      // Questions already picked for this day's other quizzes, so the Daily Mix doesn't repeat them
      const sameDay = Object.values(day.quizzes).flat();
      day.quizzes[key] = await buildQuiz(key, cfg, date, sameDay);
      console.log(`  ${cfg.label}: ${day.quizzes[key].length} questions`);
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(day, null, 1) + "\n");
  }
}

async function buildQuiz(key, cfg, date, sameDay = []) {
  // seen.json = every question ever used, across all quizzes (so nothing repeats)
  const seen = new Set(await readJson("data/seen.json", []));
  // recent-<key>.json = latest questions in this category, shown to the AI so
  // it avoids the same facts even when worded differently
  const recent = await readJson(`data/recent-${key}.json`, []);

  const picked = [];
  for (let attempt = 0; attempt < 3 && picked.length < cfg.count; attempt++) {
    const avoid = [...recent.slice(-100), ...sameDay.map(asLine), ...picked.map(asLine)];
    const drafts = await draftQuestions(cfg, cfg.count * 2, avoid, date);
    const checked = await factCheck(drafts);
    for (const q of checked) {
      const id = fingerprint(q.q);
      if (seen.has(id) || picked.some(p => fingerprint(p.q) === id)) continue;
      const ans = q.a[0].trim().toLowerCase();
      if (sameDay.some(p => p.a[0].trim().toLowerCase() === ans)) continue;   // same answer as another quiz today
      picked.push(q);
      if (picked.length === cfg.count) break;
    }
  }
  if (picked.length < cfg.count) {
    throw new Error(`Only got ${picked.length}/${cfg.count} good questions for ${cfg.label}`);
  }

  picked.forEach(q => seen.add(fingerprint(q.q)));
  await writeJson("data/seen.json", [...seen]);
  await writeJson(`data/recent-${key}.json`, [...recent, ...picked.map(asLine)].slice(-600));
  return picked;
}

/* ---------- AI calls ---------- */

async function draftQuestions(cfg, n, avoid, date) {
  const prompt = `Write ${n} multiple-choice questions for the "${cfg.label}" quiz on ${date} in Quizzle, a daily quiz app. The player is ${PLAYER}.

Topic: ${cfg.brief}

Rules:
- Every fact must be well established and easy to verify. Nothing from the last 12 months. If you are not certain of a fact, choose a different one.
- Exactly 4 options. Put the CORRECT answer FIRST, then 3 plausible wrong answers of the same kind. Only one option may be correct.
- ${cfg.pitch}
- Make the wrong answers tempting: the kind of thing a well-informed person might pick (e.g. Boyzone when the answer is Westlife).
- Keep it fun: questions she'd enjoy remembering, with a nostalgic "oh I know this!" feel.
- Never obscure trivia only a specialist could know, and never ambiguous.
- Questions under 130 characters, options under 40 characters.
- "why": one short, fun sentence explaining the answer (under 120 characters).
- Never ask about crimes, allegations, scandals, deaths, illness, relationships or private lives of real people.
- Never quote song lyrics, poems or other copyrighted text.
- British spelling. Every question about a different subject.
- Do NOT reuse or reword any of these previously used questions:
${avoid.length ? avoid.map(l => "  • " + l).join("\n") : "  (none yet)"}

Reply with ONLY a JSON array, no other text:
[{"q":"...","a":["correct","wrong","wrong","wrong"],"why":"..."}]`;

  const reply = await askAI(prompt, 8000);
  return parseArray(reply).filter(isValidQuestion);
}

async function factCheck(drafts) {
  if (!drafts.length) return [];
  const prompt = `You are a strict fact-checker for a quiz app. For each question, check that:
1. the FIRST option is definitely correct,
2. the other three options are definitely wrong,
3. the question is clear, has only one possible answer, and won't go out of date soon.

When in doubt, fail it.

${JSON.stringify(drafts.map((d, i) => ({ i, q: d.q, options: d.a })), null, 1)}

Reply with ONLY a JSON array of the "i" numbers that pass, e.g. [0,2,3]`;

  const reply = await askAI(prompt, 3000);
  const passed = new Set(parseArray(reply).filter(Number.isInteger));
  return drafts.filter((_, i) => passed.has(i));
}

let workingModel = null;   // remember the first model that works

async function askAI(prompt, maxTokens) {
  let lastError;
  const order = workingModel ? [workingModel, ...MODELS.filter(m => m !== workingModel)] : MODELS;
  for (const model of order) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      let res, text;
      try {
        res = await fetch(`${API_BASE}/${model}:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": API_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: maxTokens },
          }),
        });
        text = await res.text();
      } catch (err) {
        lastError = `Network error (${model}): ${err.message}`;
        console.log(lastError);
        await sleep(10000);
        continue;
      }
      let data = null;
      try { data = JSON.parse(text); } catch {}
      const content = (data?.candidates?.[0]?.content?.parts || [])
        .filter(p => !p.thought).map(p => p.text || "").join("");
      if (res.ok && typeof content === "string" && content.trim()) {
        if (workingModel !== model) console.log(`Using ${model}`);
        workingModel = model;
        return content;
      }

      lastError = `Gemini ${res.status} (${model}): ${text.slice(0, 300).replace(/\s+/g, " ")}`;
      console.log(lastError);
      if (res.status === 401 || res.status === 403) throw new Error(lastError + "\nCheck the GEMINI_API_KEY secret.");
      if (res.status >= 500 && attempt >= 2) break;   // model overloaded: move on to the next one
      if (res.status === 429 || res.status >= 500) {
        // busy or over the per-minute limit: wait and try again
        const wait = Math.min(60, Number(res.headers.get("retry-after")) || 15 * attempt);
        await sleep(wait * 1000);
        continue;
      }
      break; // e.g. model not available: try the next one
    }
  }
  throw new Error(lastError || "AI request failed");
}

/* ---------- helpers ---------- */

async function readJson(rel, fallback) {
  try { return JSON.parse(await readFile(join(ROOT, rel), "utf8")); } catch { return fallback; }
}
async function writeJson(rel, value) {
  await mkdir(dirname(join(ROOT, rel)), { recursive: true });
  await writeFile(join(ROOT, rel), JSON.stringify(value) + "\n");
}

function parseArray(text) {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try { const v = JSON.parse(match[0]); return Array.isArray(v) ? v : []; } catch { return []; }
}

function isValidQuestion(q) {
  return q && typeof q.q === "string" && q.q.trim() &&
    Array.isArray(q.a) && q.a.length === 4 &&
    q.a.every(o => typeof o === "string" && o.trim()) &&
    new Set(q.a.map(o => o.trim().toLowerCase())).size === 4 &&
    (q.why === undefined || typeof q.why === "string");
}

// Same question with different punctuation/capitals counts as a repeat
const fingerprint = text => text.toLowerCase().replace(/[^a-z0-9]/g, "");
const asLine = q => `${q.q} → ${q.a[0]}`;

// YYYY-MM-DD in the given time zone, offset by whole days
function dateIn(timeZone, offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 864e5);
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

main().catch(err => { console.error(err); process.exit(1); });
