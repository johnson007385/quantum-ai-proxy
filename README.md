# Quantum AI Proxy — Cloudflare Worker

Proxy gratis yang menyembunyikan API key di sisi server supaya kunci tidak
bisa dicuri dari halaman publik Quantum AI.

## Cara kerja

Halaman Quantum AI memanggil `POST https://<worker>.workers.dev/chat` dengan
body `{messages:[{role,content}], system, style}`. Worker mencoba mesin
berurutan sampai ada yang berhasil:

1. **Gemini Gemma 4 31B** → 26B (14.400 req/hari) — perlu secret `GEMINI_API_KEY`
2. **Cloudflare Workers AI** Llama 3.1 8B (tanpa kunci)
3. **NaraRouter** (opsional, perlu secret `NARAROUTER_API_KEY`)
4. **OpenRouter :free** (opsional, perlu secret `OPENROUTER_API_KEY`)

Batas per-IP 50 pesan/hari via KV (binding `RATE_LIMIT_KV`, opsional).
Pollinations sengaja TIDAK dipakai di Worker — di belakang proxy semua
pengunjung berbagi satu IP server jadi mentok 100/hari total; Pollinations
tetap jadi fallback sisi-klien di halaman (per-IP pengunjung).

## Deploy (2 langkah cepat dari HP pemilik akun)

Repo ini sudah siap deploy lewat Git:

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Workers** →
   **Connect to Git** → pilih repo `johnson007385/quantum-ai-proxy` → Deploy.
   URL Worker jadi `https://quantum-ai-proxy.<subdomain>.workers.dev`.
2. Di Worker itu → **Settings → Variables → Add secret** →
   `GEMINI_API_KEY` = kunci Gemini (AI Studio) yang sama dengan NekoChat.
   (Opsional: tambahkan KV namespace binding `RATE_LIMIT_KV` untuk batas
   per-IP, dan secret `NARAROUTER_API_KEY` / `OPENROUTER_API_KEY` kalau ada.)

Setelah Worker hidup, halaman Quantum AI diedit supaya memanggil Worker ini
sebagai mesin utama (Puter → Pollinations → offline tetap jadi cadangan).

## Cek kesehatan

`GET https://<worker>.workers.dev/` → daftar mesin yang aktif.

## File

- `src/index.js` — seluruh logika Worker (tanpa kunci apa pun di dalamnya)
- `wrangler.toml` — config Worker + binding Workers AI
