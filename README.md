# Tic Tac Cube — Multiplayer on Cloudflare

3D tic-tac-toe (3×3×3 cube, 49 winning lines) with three ways to play:

- **Lokal** — dua pemain bergantian di satu perangkat (seperti versi awal).
- **Online · Room Code** — buat room, bagikan kode/link ke teman, main berdua.
- **Online · Random** — _belum diaktifkan_ (lihat Roadmap).

Seluruhnya berjalan di ekosistem Cloudflare: **satu Worker** (Hono) + **satu
Durable Object** (`GameRoom`) + **Static Assets**.

---

## Arsitektur

```
Browser (public/index.html, Three.js)
   │  fetch POST /api/create   → dapat kode room
   │  WebSocket /api/room/:code
   ▼
Worker (src/index.ts, Hono)
   ├─ static assets  → public/index.html
   ├─ POST /api/create        → generate kode 4 huruf
   └─ GET  /api/room/:code     → upgrade WebSocket → teruskan ke DO
   ▼
GameRoom (src/room.ts, Durable Object)
   • 1 instance per kode room (idFromName(code))
   • menyimpan papan 27 sel + giliran + skor (server-authoritative)
   • WebSocket Hibernation: tidur saat idle, koneksi tetap hidup
   • validasi tiap langkah, lalu broadcast state ke kedua pemain
```

Server bersifat **authoritative**: klien hanya mengirim "saya klik sel X".
Durable Object yang memvalidasi giliran, mengecek kemenangan, menambah skor,
lalu menyiarkan state baru. Klien menggambar ulang dari state itu. Ini mencegah
curang dan desync.

## Struktur file

```
.
├── public/
│   └── index.html      game 3D + layer online (WebSocket)
├── src/
│   ├── index.ts        Worker router (Hono)
│   └── room.ts         GameRoom Durable Object
├── wrangler.toml       config: assets + DO binding + migration
├── package.json
└── tsconfig.json
```

> Catatan: file `index.html` di root repo adalah salinan lama; yang dipakai saat
> deploy adalah `public/index.html`. Anda boleh menghapus yang di root.

## Menjalankan secara lokal

```bash
npm install
npm run dev          # wrangler dev — buka http://localhost:8787
```

Buka dua tab browser: tab 1 "Buat Room Baru" → muncul kode; tab 2 "Gabung Room"
→ masukkan kode. Keduanya kini bermain di room yang sama. (Durable Objects
berjalan penuh di `wrangler dev`.)

## Deploy

```bash
npm run deploy       # wrangler deploy
```

Pertama kali, login dulu: `npx wrangler login`. Setelah deploy, game tersedia di
`https://tic-tac-cube.<subdomain>.workers.dev`. Bagikan link
`https://.../?room=KODE` agar teman langsung masuk ke room.

## Cara kerja mode online (klien)

- Tombol **🌐 Main Online** membuka panel: Buat Room / Gabung Room.
- Saat tersambung, klien tahu perannya (`P` Pink atau `M` Mint). Klik hanya
  dikirim ke server saat giliranmu; selain itu diabaikan.
- `applyServerState()` menggambar papan dari pesan `state` server (termasuk
  animasi pop & garis kemenangan), jadi kedua layar selalu sinkron.
- Badge di atas layar menampilkan peran & status giliran. Tombol ✕ keluar dari
  room dan kembali ke mode lokal.
- `/?room=KODE` otomatis bergabung ke room saat halaman dibuka (untuk link share).

## Protokol WebSocket

Klien → server: `{type:"move", index}` · `{type:"reset"}` · `{type:"newgame"}`
Server → klien: `{type:"welcome", role, state}` · `{type:"state", state}` ·
`{type:"presence", players}` · `{type:"error", message}`

State: `{ board[27], currentPlayer, scores{P,M,D}, gameActive, winLine, winner }`

## Roadmap

- **Random matchmaking** — tambah satu DO "lobby" (atau KV) yang memasangkan
  pemain yang menunggu, lalu mengarahkan keduanya ke kode room yang sama.
- **Leaderboard / riwayat** — D1 (SQLite) untuk menyimpan hasil match.
- **Rekoneksi** — simpan peran di `localStorage` agar refresh tetap di kursi yang sama.

## Biaya

Workers + Durable Objects punya free tier yang cukup untuk memulai. Karena game
turn-based (banyak idle), WebSocket Hibernation membuat DO tidur saat menunggu,
sehingga biaya per room sangat kecil.
