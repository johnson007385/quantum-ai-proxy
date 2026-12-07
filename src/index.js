/**
 * Quantum AI Proxy — Cloudflare Worker
 *
 * Menyembunyikan API key di sisi server supaya tidak bisa dicuri dari
 * halaman publik. Kunci TIDAK ADA di file ini — diisi sebagai Worker secret
 * (GEMINI_API_KEY) lewat dashboard Cloudflare oleh pemilik akun.
 *
 * Rantai mesin (berhenti di yang pertama berhasil):
 *   1. Gemini Gemma 4 31B  (14.400 req/hari, 30 RPM, 16K TPM)
 *   2. Gemini Gemma 4 26B  (cadangan model yang sama)
 *   3. Cloudflare Workers AI — Llama 3.1 8B (tanpa kunci, ~80-750/hari)
 *   4. NaraRouter (opsional, perlu secret NARAROUTER_API_KEY, ~8.750/hari)
 *   5. OpenRouter :free (opsional, perlu secret OPENROUTER_API_KEY, 50/hari)
 *
 * Pollinations TIDAK dipakai di sini: di belakang proxy semua pengunjung
 * berbagi satu IP server jadi mentok 100/hari total. Pollinations tetap
 * jadi fallback sisi-klien di halaman Quantum AI (per-IP pengunjung).
 *
 * Batas per-IP: 50 pesan/hari/IP via KV (binding RATE_LIMIT_KV, opsional —
 * kalau KV belum di-binding, batas dilewati dan kuota upstream yang jadi
 * pengaman). KV write gratis mentok 1.000/hari, jadi kalau sudah lewat,
 * put() gagal dan dibiarkan lolos (fail-open).
 */

const GEMINI_MODELS = ["gemma-4-31b-it", "gemma-4-26b-a4b-it"];
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const PER_IP_DAILY_LIMIT = 50;

const STYLE_CONFIG = {
  santai: { temperature: 0.9, maxOutputTokens: 800 },
  singkat: { temperature: 0.5, maxOutputTokens: 300 },
  detail: { temperature: 0.7, maxOutputTokens: 1500 },
  kreatif: { temperature: 1.0, maxOutputTokens: 1000 },
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders, ...extraHeaders },
  });
}

function todayKey(ip) {
  const d = new Date();
  const ymd = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return `rl:${ip}:${ymd}`;
}

async function checkRateLimit(env, ip) {
  const kv = env.RATE_LIMIT_KV;
  if (!kv || !ip) return { allowed: true, remaining: null };
  try {
    const key = todayKey(ip);
    const raw = await kv.get(key);
    const count = raw ? parseInt(raw, 10) || 0 : 0;
    if (count >= PER_IP_DAILY_LIMIT) {
      return { allowed: false, remaining: 0 };
    }
    return { allowed: true, remaining: PER_IP_DAILY_LIMIT - count - 1, key, count };
  } catch {
    return { allowed: true, remaining: null }; // fail-open kalau KV error
  }
}

async function bumpRateLimit(env, info) {
  const kv = env.RATE_LIMIT_KV;
  if (!kv || !info || !info.key) return;
  try {
    await kv.put(info.key, String(info.count + 1), { expirationTtl: 90000 });
  } catch {
    // KV write gratis mentok 1.000/hari — kalau habis, biarkan lolos
  }
}

// Gemini: role "assistant" dari halaman dipetakan ke "model"
function toGeminiContents(messages) {
  return messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content || "") }],
  }));
}

async function tryGemini(apiKey, model, messages, system, cfg) {
  const url = `${GEMINI_BASE}/${model}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: toGeminiContents(messages),
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: {
        temperature: cfg.temperature,
        maxOutputTokens: cfg.maxOutputTokens,
      },
    }),
  });
  if (!res.ok) throw new Error(`Gemini ${model} HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || "")
    .join("")
    .trim();
  if (!text) throw new Error(`Gemini ${model} balasan kosong`);
  return { reply: text, engine: "gemini", model };
}

async function tryWorkersAI(env, messages, system, cfg) {
  if (!env.AI) throw new Error("Workers AI tidak di-binding");
  const msgs = [
    ...(system ? [{ role: "system", content: system }] : []),
    ...messages.map((m) => ({ role: m.role, content: String(m.content || "") })),
  ];
  const out = await env.AI.run("@cf/meta/llama-3.1-8b-instruct", {
    messages: msgs,
    max_tokens: Math.min(cfg.maxOutputTokens, 1024),
    temperature: cfg.temperature,
  });
  const text = (out?.response || "").trim();
  if (!text) throw new Error("Workers AI balasan kosong");
  return { reply: text, engine: "workers-ai", model: "llama-3.1-8b-instruct" };
}

async function tryOpenAICompatible(url, apiKey, model, messages, system, cfg, engineName) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        ...messages.map((m) => ({ role: m.role, content: String(m.content || "") })),
      ],
      temperature: cfg.temperature,
      max_tokens: Math.min(cfg.maxOutputTokens, 1024),
    }),
  });
  if (!res.ok) throw new Error(`${engineName} HTTP ${res.status}`);
  const data = await res.json();
  const text = (data?.choices?.[0]?.message?.content || "").trim();
  if (!text) throw new Error(`${engineName} balasan kosong`);
  return { reply: text, engine: engineName, model };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET") {
      return json({
        ok: true,
        service: "quantum-ai-proxy",
        engines: [
          ...(env.GEMINI_API_KEY ? ["gemini:gemma-4"] : []),
          ...(env.AI ? ["workers-ai:llama-3.1-8b"] : []),
          ...(env.NARAROUTER_API_KEY ? ["nararouter"] : []),
          ...(env.OPENROUTER_API_KEY ? ["openrouter:free"] : []),
        ],
        kvRateLimit: Boolean(env.RATE_LIMIT_KV),
        perIpDailyLimit: PER_IP_DAILY_LIMIT,
      });
    }

    if (request.method !== "POST" || url.pathname !== "/chat") {
      return json({ ok: false, error: "Gunakan POST /chat" }, 404);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "Body harus JSON" }, 400);
    }

    const messages = Array.isArray(body.messages) ? body.messages.slice(-10) : [];
    if (!messages.length || !messages.some((m) => m.role === "user" && String(m.content || "").trim())) {
      return json({ ok: false, error: "messages kosong" }, 400);
    }
    const system = typeof body.system === "string" ? body.system.slice(0, 2000) : "";
    const style = STYLE_CONFIG[body.style] || STYLE_CONFIG.santai;
    const ip = request.headers.get("CF-Connecting-IP") || "";

    const limit = await checkRateLimit(env, ip);
    if (!limit.allowed) {
      return json(
        { ok: false, error: "Batas harian tercapai (50 pesan/hari per pengunjung). Coba lagi besok." },
        429
      );
    }

    const attempts = [];
    const tryStep = async (label, fn) => {
      try {
        const result = await fn();
        await bumpRateLimit(env, limit);
        return json(
          { ok: true, ...result },
          200,
          { "X-Engine": `${result.engine}:${result.model}` }
        );
      } catch (e) {
        attempts.push(`${label}: ${e.message}`);
        return null;
      }
    };

    // 1-2. Gemini Gemma 4 (kunci dari secret, tidak pernah ke halaman)
    if (env.GEMINI_API_KEY) {
      for (const model of GEMINI_MODELS) {
        const done = await tryStep(`gemini:${model}`, () =>
          tryGemini(env.GEMINI_API_KEY, model, messages, system, style)
        );
        if (done) return done;
      }
    } else {
      attempts.push("gemini: secret GEMINI_API_KEY belum diisi");
    }

    // 3. Workers AI (tanpa kunci)
    const doneAI = await tryStep("workers-ai", () =>
      tryWorkersAI(env, messages, system, style)
    );
    if (doneAI) return doneAI;

    // 4. NaraRouter (opsional)
    if (env.NARAROUTER_API_KEY) {
      const doneNara = await tryStep("nararouter", () =>
        tryOpenAICompatible(
          `${env.NARAROUTER_BASE_URL || "https://router.bynara.id/v1"}/chat/completions`,
          env.NARAROUTER_API_KEY,
          "agnes-2.5-flash",
          messages,
          system,
          style,
          "nararouter"
        )
      );
      if (doneNara) return doneNara;
    }

    // 5. OpenRouter :free (opsional)
    if (env.OPENROUTER_API_KEY) {
      const doneOR = await tryStep("openrouter", () =>
        tryOpenAICompatible(
          "https://openrouter.ai/api/v1/chat/completions",
          env.OPENROUTER_API_KEY,
          "meta-llama/llama-3.1-8b-instruct:free",
          messages,
          system,
          style,
          "openrouter"
        )
      );
      if (doneOR) return doneOR;
    }

    return json(
      {
        ok: false,
        error: "Semua mesin gagal. Halaman akan memakai cadangan (Puter / Pollinations).",
        attempts,
      },
      502
    );
  },
};
