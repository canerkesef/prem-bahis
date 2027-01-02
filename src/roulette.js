'use strict';

// RULET (ortak masa). Premier Lig bakiyesinden (ASCU) AYRI bir bakiyeyle oynanir: RASCU.
// Turlar saate baglidir: her ROUND_MS'de bir tur. Ilk BET_MS boyunca bahisler acik, sonra top atilir.
// Tur sonucu sunucu anahtariyla (HMAC) uretilir: herkes ayni sayiyi gorur, kimse onceden bilemez.
// Kuponlar "tembel" sonuclanir: oyuncu rulet sayfasini actiginda/bahis yaptiginda biten turlari hesaplanir.

const crypto = require('crypto');
const { sql } = require('./db');

const ROUND_MS = 45000;        // 30 sn bahis + ~9 sn donus + ~6 sn sonuc
const BET_MS = 30000;
const RASCU_START = Number(process.env.RASCU_START || 100000);
const CHIPS = [10, 50, 100, 500, 1000];
const SECRET = process.env.ROULETTE_SECRET || process.env.SESSION_SECRET || 'lutfen-bu-anahtari-degistir';
const REDS = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);

const roundOf = (t) => Math.floor(t / ROUND_MS);
const roundStart = (r) => r * ROUND_MS;
const betsOpen = (t) => t - roundStart(roundOf(t)) < BET_MS;
// Ag gecikmesi payi: kapanistan hemen once dokunulan fisler sunucuya gec ulassa da kabul edilir.
// Sonuc, bu pay dolmadan hicbir yerde gosterilmez (kimse sonucu gorup gec bahis yapamaz).
const GRACE_MS = 3500;
const ACCEPT_MS = BET_MS + 3000; // bu ana kadar gelen istekler kabul (sonuc GRACE dolunca acilir)
const lastRevealed = (t) => { const c = roundOf(t); return t - roundStart(c) >= BET_MS + GRACE_MS ? c : c - 1; };

function resultFor(roundId) {
  const h = crypto.createHmac('sha256', SECRET).update('rulet:' + roundId).digest();
  return h.readUInt32BE(0) % 37;
}

// Gecerli bahis anahtarlari: n0..n36, col1..col3, d1..d3, olow/ohigh/oeven/oodd/ored/oblack
function validKey(k) {
  if (/^n(\d|[12]\d|3[0-6])$/.test(k)) return true;
  return /^(col[123]|d[123]|olow|ohigh|oeven|oodd|ored|oblack)$/.test(k);
}

// Toplam geri donen (bahis dahil). Kaybeden bahiste 0.
function payout(k, v, n) {
  if (k[0] === 'n') return Number(k.slice(1)) === n ? v * 36 : 0;
  if (n === 0) return 0;
  if (k.startsWith('col')) return n % 3 === Number(k.slice(3)) % 3 ? v * 3 : 0;
  if (k[0] === 'd') { const d = Number(k.slice(1)); return n > (d - 1) * 12 && n <= d * 12 ? v * 3 : 0; }
  const m = { olow: n <= 18, ohigh: n >= 19, oeven: n % 2 === 0, oodd: n % 2 === 1, ored: REDS.has(n), oblack: !REDS.has(n) };
  return m[k] ? v * 2 : 0;
}

let schemaReady = null;
function ensureRouletteSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    await sql.unsafe('ALTER TABLE users ADD COLUMN IF NOT EXISTS rascu numeric NOT NULL DEFAULT ' + Number(RASCU_START));
    await sql`CREATE TABLE IF NOT EXISTS roulette_bets (
      id bigserial PRIMARY KEY,
      user_id bigint NOT NULL,
      round_id bigint NOT NULL,
      bet_key text NOT NULL,
      stake numeric NOT NULL,
      result int,
      payout numeric,
      created_at timestamptz NOT NULL DEFAULT now(),
      settled_at timestamptz
    )`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS rl_round bigint`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS rl_seq bigint`;
    await sql`CREATE INDEX IF NOT EXISTS idx_rb_user_round ON roulette_bets(user_id, round_id)`;
    // Tur suresi degistiginde eski tur numarasiyla kalmis sonuclanmamis bahisleri iade et.
    const cur = roundOf(Date.now());
    await sql.begin(async (tx) => {
      const stale = await tx`SELECT id, user_id, stake FROM roulette_bets WHERE settled_at IS NULL AND round_id > ${cur + 1}`;
      for (const b of stale) {
        await tx`UPDATE users SET rascu = rascu + ${b.stake} WHERE id=${b.user_id}`;
        await tx`DELETE FROM roulette_bets WHERE id=${b.id}`;
      }
    });
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

// Oyuncunun bahisleri kapanmis turlardaki bahislerini sonuclandirir.
async function settleUser(tx, userId, now) {
  const lastClosed = lastRevealed(now);
  const open = await tx`SELECT id, round_id, bet_key, stake FROM roulette_bets
    WHERE user_id=${userId} AND settled_at IS NULL AND round_id <= ${lastClosed}`;
  let total = 0;
  for (const b of open) {
    const n = resultFor(Number(b.round_id));
    const p = payout(b.bet_key, Number(b.stake), n);
    total += p;
    await tx`UPDATE roulette_bets SET result=${n}, payout=${p}, settled_at=now() WHERE id=${b.id}`;
  }
  if (total > 0) await tx`UPDATE users SET rascu = rascu + ${total} WHERE id=${userId}`;
}

async function state(userId) {
  await ensureRouletteSchema();
  const now = Date.now();
  const cur = roundOf(now);
  // Biten turlarin TUM oyuncular icin sonuclandirilmasi (siralama herkes icin guncel kalsin).
  const lastClosedAll = lastRevealed(now);
  const waiting = await sql`SELECT DISTINCT user_id FROM roulette_bets WHERE settled_at IS NULL AND round_id <= ${lastClosedAll}`;
  const ids = new Set([userId, ...waiting.map((w) => Number(w.user_id))]);
  for (const id of ids) {
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${id})`;
      await settleUser(tx, id, now);
    });
  }
  const [u] = await sql`SELECT rascu FROM users WHERE id=${userId}`;
  const mine = await sql`SELECT bet_key, SUM(stake) AS s FROM roulette_bets WHERE user_id=${userId} AND round_id=${cur} GROUP BY bet_key`;
  const order = await sql`SELECT bet_key, stake FROM roulette_bets WHERE user_id=${userId} AND round_id=${cur} ORDER BY id`;
  const open = betsOpen(now);
  // Son 12 turun sonuclari (kapanmis turlar). Donmekte olan turun sonucu da "spin" olarak verilir.
  const lastClosed = lastRevealed(now);
  const recent = [];
  for (let r = lastClosed; r > lastClosed - 12; r--) recent.push({ round: r, n: resultFor(r) });
  // Oyuncunun son turlari (ozet).
  const hist = await sql`SELECT round_id, SUM(stake) AS stake, SUM(COALESCE(payout,0)) AS back, MAX(result) AS n
    FROM roulette_bets WHERE user_id=${userId} AND settled_at IS NOT NULL
    GROUP BY round_id ORDER BY round_id DESC LIMIT 10`;
  const board = await sql`SELECT id, username, rascu FROM users WHERE status='approved' AND COALESCE(is_bot,false)=false ORDER BY rascu DESC, id ASC LIMIT 10`;
  return {
    now, round: cur, round_start: roundStart(cur), round_ms: ROUND_MS, bet_ms: BET_MS, open,
    spin: { round: lastClosed, n: resultFor(lastClosed) }, // son sonucu acilan tur (yeni tur baslasa da verilir)
    rascu: Number(u.rascu), chips: CHIPS, start: RASCU_START,
    bets: Object.fromEntries(mine.map((b) => [b.bet_key, Number(b.s)])),
    bet_list: order.map((b) => [b.bet_key, Number(b.stake)]),
    recent,
    history: hist.map((h) => ({ round: Number(h.round_id), stake: Number(h.stake), back: Number(h.back), n: Number(h.n) })),
    board: board.map((b) => ({ id: Number(b.id), username: b.username, rascu: Number(b.rascu) })),
    feed: (await feed(userId)).items,
  };
}

async function placeBet(userId, key, stake) {
  await ensureRouletteSchema();
  const now = Date.now();
  if (now - roundStart(roundOf(now)) >= ACCEPT_MS) return { error: 'Bahisler kapandı, yeni turu bekleyin.' };
  if (!validKey(key)) return { error: 'Geçersiz bahis.' };
  if (!CHIPS.includes(stake)) return { error: 'Geçersiz fiş.' };
  const cur = roundOf(now);
  let ok = false;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${userId})`;
    await settleUser(tx, userId, now);
    const upd = await tx`UPDATE users SET rascu = rascu - ${stake} WHERE id=${userId} AND rascu >= ${stake} RETURNING id`;
    if (!upd.length) return;
    await tx`INSERT INTO roulette_bets (user_id, round_id, bet_key, stake) VALUES (${userId}, ${cur}, ${key}, ${stake})`;
    ok = true;
  });
  if (!ok) return { error: 'Yetersiz RASCU.' };
  return { ok: true };
}

// Masadaki bahislerin TAMAMI gonderilir (ornek: {ored: 3000, n17: 500}); sunucu bu turdaki bahisleri
// tam olarak buna esitler. Her istekte artan bir sira no (seq) vardir: istekler ayni anda yola cikabilir,
// gec ulasan ESKI istek yok sayilir. Boylece yavas agda da hizli dokunuslarin hicbiri kaybolmaz.
async function setBets(userId, round, seq, desired) {
  await ensureRouletteSchema();
  const now = Date.now();
  const cur = roundOf(now);
  if (Number(round) !== cur || now - roundStart(cur) >= ACCEPT_MS) return { error: 'Bahisler kapandı, yeni turu bekleyin.', closed: true };
  seq = Number(seq);
  if (!Number.isSafeInteger(seq) || seq <= 0) return { error: 'Geçersiz istek.' };
  if (!desired || typeof desired !== 'object' || Array.isArray(desired)) return { error: 'Geçersiz bahis.' };
  const want = {}; let spend = 0;
  const ents = Object.entries(desired);
  if (ents.length > 60) return { error: 'Geçersiz bahis.' };
  for (const [k, v0] of ents) {
    const v = Number(v0);
    if (!validKey(k) || !Number.isSafeInteger(v) || v < 0 || v % 10 !== 0 || v > 100000000) return { error: 'Geçersiz bahis.' };
    if (v > 0) { want[k] = v; spend += v; }
  }
  let out = null, err = null;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${userId})`;
    await settleUser(tx, userId, now);
    const [u] = await tx`SELECT rascu, rl_round, rl_seq FROM users WHERE id=${userId} FOR UPDATE`;
    const mineNow = async () => Object.fromEntries((await tx`SELECT bet_key, SUM(stake) AS s FROM roulette_bets WHERE user_id=${userId} AND round_id=${cur} GROUP BY bet_key`).map((b) => [b.bet_key, Number(b.s)]));
    if (Number(u.rl_round) === cur && u.rl_seq !== null && seq <= Number(u.rl_seq)) { // daha yeni bir istek zaten islendi
      out = { ok: true, stale: true, now, round: cur, seq, rascu: Number(u.rascu), bets: await mineNow() };
      return;
    }
    const [c] = await tx`SELECT COALESCE(SUM(stake),0) AS s FROM roulette_bets WHERE user_id=${userId} AND round_id=${cur} AND settled_at IS NULL`;
    const bal = Number(u.rascu) + Number(c.s) - spend;
    if (bal < 0) { err = 'Yetersiz RASCU.'; return; }
    await tx`DELETE FROM roulette_bets WHERE user_id=${userId} AND round_id=${cur} AND settled_at IS NULL`;
    for (const [k, v] of Object.entries(want)) await tx`INSERT INTO roulette_bets (user_id, round_id, bet_key, stake) VALUES (${userId}, ${cur}, ${k}, ${v})`;
    await tx`UPDATE users SET rascu=${bal}, rl_round=${cur}, rl_seq=${seq} WHERE id=${userId}`;
    out = { ok: true, now, round: cur, seq, rascu: bal, bets: want };
  });
  return err ? { error: err } : out;
}

// Herkesin son bahisleri (ortak akis, ISIMSIZ). Ayni oyuncu+tur+hucre tek satir olarak toplanir.
// Oyuncu adi/kimligi gonderilmez; yalnizca istegi yapanin kendi bahsi mi (mine) bilgisi verilir.
// Sonucu belli olan turlarda kazanc/kayip sunucuda hesaplanir (oyuncu sayfayi acmamis olsa bile).
async function feed(userId, limit = 25) {
  await ensureRouletteSchema();
  const now = Date.now();
  const lastClosed = lastRevealed(now);
  const rows = await sql`SELECT b.user_id AS uid, b.round_id, b.bet_key, SUM(b.stake) AS stake, MAX(b.id) AS mid
    FROM roulette_bets b
    GROUP BY b.user_id, b.round_id, b.bet_key
    ORDER BY mid DESC LIMIT ${limit}`;
  return {
    now,
    items: rows.map((r) => {
      const round = Number(r.round_id), stake = Number(r.stake);
      const n = round <= lastClosed ? resultFor(round) : null;
      return { mine: Number(r.uid) === Number(userId), round, key: r.bet_key, stake, n, back: n === null ? null : payout(r.bet_key, stake, n) };
    }),
  };
}

// Bu turdaki SON bahsi geri al (yalnizca bahisler aciksa).
async function undoBet(userId) {
  await ensureRouletteSchema();
  const now = Date.now();
  if (now - roundStart(roundOf(now)) >= ACCEPT_MS) return { error: 'Bahisler kapandı, geri alınamaz.' };
  const cur = roundOf(now);
  let done = false;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${userId})`;
    const [b] = await tx`SELECT id, stake FROM roulette_bets WHERE user_id=${userId} AND round_id=${cur} AND settled_at IS NULL ORDER BY id DESC LIMIT 1`;
    if (!b) return;
    await tx`DELETE FROM roulette_bets WHERE id=${b.id}`;
    await tx`UPDATE users SET rascu = rascu + ${b.stake} WHERE id=${userId}`;
    done = true;
  });
  return done ? { ok: true } : { error: 'Geri alınacak bahis yok.' };
}

module.exports = { ensureRouletteSchema, state, feed, placeBet, undoBet, setBets, RASCU_START, resultFor, payout, ROUND_MS, BET_MS };
