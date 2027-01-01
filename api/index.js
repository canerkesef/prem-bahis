'use strict';

const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');

const { sql, ensureAdmin, ensureSchema, getSeason } = require('../src/db');
const { seedSampleMatches } = require('../src/seed');
const { refreshMatches, refreshResults, hasApi, fetchStandings, normName, fetchLiveScores } = require('../src/oddsApi');
const { settleMatch, voidMatch, applyHalfTime } = require('../src/settle');
const { generatePending, apiFootballDiag, regenerateReports, fplLeaderboards, fplFixtureGoals, fplGoalsFor, fplGameweeks } = require('../src/aiReport');
const { botSync } = require('../src/bot');
const { computeMarkets } = require('../src/odds-derive');
const roulette = require('../src/roulette');

const app = express();
const SECRET = process.env.SESSION_SECRET || 'lutfen-bu-anahtari-degistir';
// Baslangic bakiyesi SABIT 12.500 ASCU (Vercel'deki eski START_BALANCE=1000 ayari artik kullanilmaz).
const START_BALANCE = 12500;
// KURAL 1: Her maca en az bu kadar ASCU ile kupon yapilabilir.
const MIN_STAKE = Number(process.env.MIN_STAKE || 50);
// KURAL 2: Turnuva bu tarihte biter; bu andan sonra yeni kupon yapilamaz.
const TOURNAMENT_END = process.env.TOURNAMENT_END || '2027-01-01T00:00:00+03:00';
// Saha Raporu yazma yetkisi (zamanlanmis gorev bu anahtarla rapor gonderir).
const REPORT_TOKEN = (process.env.REPORT_TOKEN || '').trim();
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

app.set('trust proxy', 1);
app.use(express.json());
app.use(cookieParser(SECRET));

// -------- Baslangic (instance basina bir kez) --------
let initPromise = null;
async function init() {
  await ensureSchema();
  await ensureAdmin();
  if (!hasApi()) await seedSampleMatches();
}
// Statik arayuz her zaman yuklenir (veritabani gerektirmez).
app.use(express.static(PUBLIC_DIR));

// Veritabani hazirligi YALNIZCA API istekleri icin gerekli.
// Boylece veritabani gecici olarak kapaliysa bile site acilir, sadece veri gelmez.
app.use('/api', async (req, res, next) => {
  try {
    if (!initPromise) initPromise = init();
    await initPromise;
    next();
  } catch (e) {
    initPromise = null;
    console.error('[init] hata:', e.message);
    res.status(503).json({ error: 'Veritabanina su an ulasilamiyor, lutfen biraz sonra tekrar deneyin.' });
  }
});

// -------- Yardimcilar --------
async function currentUser(req) {
  const uid = req.signedCookies && req.signedCookies.uid;
  if (!uid) return null;
  const rows = await sql`SELECT id, username, is_admin, status, balance, eliminated FROM users WHERE id=${Number(uid)}`;
  return rows[0] || null;
}
async function requireAuth(req, res, next) {
  try {
    const u = await currentUser(req);
    if (!u) return res.status(401).json({ error: 'Giris yapmalisiniz.' });
    if (u.status !== 'approved') return res.status(403).json({ error: 'Hesabiniz henuz onaylanmadi.' });
    req.user = { id: Number(u.id), username: u.username, is_admin: !!u.is_admin, balance: Number(u.balance), eliminated: !!u.eliminated };
    next();
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
}
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.user.is_admin) return res.status(403).json({ error: 'Yetkiniz yok.' });
    next();
  });
}
function setLoginCookie(res, id) {
  res.cookie('uid', String(id), {
    httpOnly: true,
    signed: true,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });
}

// Bahis pazarlari artik her mac icin markets (jsonb) icinde tutuluyor.

// ================= AUTH =================
app.post('/api/register', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (username.length < 3) return res.status(400).json({ error: 'Kullanici adi en az 3 karakter olmali.' });
    if (password.length < 4) return res.status(400).json({ error: 'Sifre en az 4 karakter olmali.' });
    const exists = await sql`SELECT id FROM users WHERE username=${username}`;
    if (exists.length) return res.status(409).json({ error: 'Bu kullanici adi zaten alinmis.' });
    const hash = bcrypt.hashSync(password, 10);
    await sql`INSERT INTO users (username, password_hash, status, balance)
              VALUES (${username}, ${hash}, 'pending', ${START_BALANCE})`;
    res.json({ ok: true, message: 'Kayit alindi. Admin onayindan sonra giris yapabilirsiniz.' });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const rows = await sql`SELECT * FROM users WHERE username=${username}`;
    const user = rows[0];
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Kullanici adi veya sifre hatali.' });
    }
    if (user.status === 'pending') return res.status(403).json({ error: 'Hesabiniz henuz admin tarafindan onaylanmadi.' });
    if (user.status === 'rejected') return res.status(403).json({ error: 'Hesabiniz reddedilmis.' });
    setLoginCookie(res, user.id);
    res.json({ ok: true, user: { id: Number(user.id), username: user.username, is_admin: !!user.is_admin, balance: Number(user.balance) } });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('uid');
  res.json({ ok: true });
});

// GIZLI KUPON DONEMI: turnuva bitimine son 10 mac kala oyuncular birbirlerinin BEKLEYEN kuponlarini goremez
// (kupon kopyalamayi onlemek icin). Kosul: sezon bitisine en fazla 14 gun kala VE bitisten once oynanacak,
// henuz baslamamis mac sayisi 1-10 arasi. (14 gun sarti, fikstur henuz tam yuklenmemisken yanlis acilmasini onler.)
const SECRET_LAST_MATCHES = 10;
async function secretMode() {
  try {
    const season = await getSeason();
    const end = new Date(season.end).getTime(), now = Date.now();
    if (now >= end || end - now > 14 * 86400000) return { on: false, remaining: null };
    const [r] = await sql`SELECT COUNT(*)::int AS n FROM matches WHERE status='open' AND commence_time > now() AND commence_time <= ${new Date(end)}`;
    return { on: r.n > 0 && r.n <= SECRET_LAST_MATCHES, remaining: r.n };
  } catch (_) { return { on: false, remaining: null }; }
}

app.get('/api/me', async (req, res) => {
  try {
    const u = await currentUser(req);
    const season = await getSeason();
    const sm = await secretMode();
    const config = { secret_mode: sm.on, secret_last: SECRET_LAST_MATCHES, min_stake: MIN_STAKE, tournament_end: season.end, season_no: season.no, start_balance: START_BALANCE, no_bet_penalty: Number(process.env.NO_BET_PENALTY || 100) };
    if (!u) return res.json({ user: null, config });
    const [pend] = await sql`SELECT COALESCE(SUM(stake),0) AS p FROM coupons WHERE user_id=${u.id} AND status='pending'`;
    res.json({ user: { id: Number(u.id), username: u.username, is_admin: !!u.is_admin, status: u.status, balance: Number(u.balance), pending: Number(pend.p), eliminated: !!u.eliminated }, config });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ================= MACLAR =================
function parseMarkets(v) {
  if (!v) return {};
  if (typeof v === 'string') {
    try { return JSON.parse(v); } catch (_) { return {}; }
  }
  return v;
}
function matchOut(m) {
  return {
    id: m.id,
    home_team: m.home_team,
    away_team: m.away_team,
    commence_time: m.commence_time,
    status: m.status,
    home_score: m.home_score,
    away_score: m.away_score,
    ht_home: m.ht_home,
    ht_away: m.ht_away,
    odds: parseMarkets(m.markets),
  };
}
function num(v) {
  return v == null ? null : Number(v);
}

app.get('/api/matches', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM matches WHERE status='open' ORDER BY commence_time ASC`;
    // Kullanicinin daha once kupon yaptigi maclar (bilgilendirme rozeti icin).
    const mine = await sql`SELECT match_id, COUNT(*)::int AS n FROM coupons WHERE user_id=${req.user.id} GROUP BY match_id`;
    const cmap = {};
    for (const c of mine) cmap[c.match_id] = c.n;
    res.json({ matches: rows.map((m) => { const o = matchOut(m); o.my_bets = cmap[m.id] || 0; o.has_report = !!m.report; return o; }) });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Canli skor — PAYLASIMLI onbellek (kisi bazli football-data istegi YOK).
// 10 sn TTL + kilit => football-data'ya en fazla 10 sn'de 1 istek (=6/dk) gider.
app.get('/api/live', requireAuth, async (req, res) => {
  try {
    // Su an oynaniyor olabilecek (baslamis, henuz sonuclanmamis) mac var mi?
    const started = await sql`SELECT id, home_team, away_team FROM matches
      WHERE status='open' AND commence_time <= now() AND commence_time > now() - interval '3.5 hours'`;
    if (!started.length) return res.json({ live: {} });

    const [st] = await sql`SELECT live_scores, live_scores_at FROM app_state WHERE id=1`;
    const fresh = st && st.live_scores_at && (Date.now() - new Date(st.live_scores_at).getTime() < 10000);
    let map = st && st.live_scores ? (typeof st.live_scores === 'string' ? JSON.parse(st.live_scores) : st.live_scores) : {};
    if (!fresh) {
      // Kilidi kapabilen tek istek football-data'yi cagirir; digerleri onbellekten okur.
      const claim = await sql`UPDATE app_state SET live_lock=now()
        WHERE id=1 AND (live_lock IS NULL OR live_lock < now() - interval '15 seconds')
          AND (live_scores_at IS NULL OR live_scores_at < now() - interval '10 seconds')
        RETURNING id`;
      if (claim.length) {
        const r = await fetchLiveScores();
        if (r.has) {
          map = r.map || {};
          await sql`UPDATE app_state SET live_scores=${JSON.stringify(map)}::jsonb, live_scores_at=now(), live_lock=NULL WHERE id=1`;
        } else {
          await sql`UPDATE app_state SET live_lock=NULL WHERE id=1`;
        }
      }
    }
    // Bizim mac id'lerine eslestir.
    const out = {};
    for (const m of started) {
      const key = normName(m.home_team) + '|' + normName(m.away_team);
      if (map[key]) out[m.id] = map[key];
    }
    res.json({ live: out });
  } catch (e) {
    res.json({ live: {}, error: String(e.message || e) });
  }
});

// Lig geneli istatistikler (gol/asist/form/puan/kaleci/kart) — FPL'den, ücretsiz + otomatik.
app.get('/api/stats', requireAuth, async (req, res) => {
  try {
    const data = await fplLeaderboards();
    if (!data) return res.json({ ok: false, error: 'FPL verisi alınamadı' });
    res.json({ ok: true, ...data });
  } catch (e) {
    res.json({ ok: false, error: String(e.message || e) });
  }
});

// Premier Lig haftaları (gameweek sınırları) — Analiz'de haftayı PL haftası olarak saymak için.
app.get('/api/gameweeks', requireAuth, async (req, res) => {
  try {
    const data = await fplGameweeks();
    if (!data) return res.json({ ok: false, error: 'FPL verisi alınamadı' });
    res.json({ ok: true, ...data });
  } catch (e) {
    res.json({ ok: false, error: String(e.message || e) });
  }
});

// Maç önizleme raporu: mevcut oranlar + gerçek puan durumu/formdan otomatik.
// (Ücretsiz; ek API/anahtar gerektirmez. IY skoru gibi puan durumu football-data'dan.)
app.get('/api/matches/:id/preview', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM matches WHERE id=${req.params.id}`;
    const m = rows[0];
    if (!m) return res.status(404).json({ error: 'Mac bulunamadi.' });
    const mk = parseMarkets(m.markets);

    // Oranlardan olasilik (marji cikarmak icin normalize).
    const pct = (x) => Math.round(x * 1000) / 10;
    const normSet = (obj, keys) => {
      if (!obj) return null;
      const inv = keys.map((k) => (obj[k] ? 1 / Number(obj[k]) : 0));
      const s = inv.reduce((a, b) => a + b, 0);
      if (!s) return null;
      const out = {};
      keys.forEach((k, i) => { out[k] = pct(inv[i] / s); });
      return out;
    };
    const probs = normSet(mk['1x2'], ['1', 'X', '2']);
    const ou = normSet(mk['ou25'], ['over', 'under']);
    const kg = normSet(mk['btts'], ['yes', 'no']);

    // En olasi skorlar (cs pazarindan; dusuk oran = yuksek olasilik).
    let scores = [];
    if (mk['cs']) {
      const entries = Object.entries(mk['cs']).filter(([k, v]) => k !== 'diger' && Number(v) > 0);
      const inv = entries.map(([k, v]) => [k, 1 / Number(v)]);
      const tot = inv.reduce((a, [, p]) => a + p, 0) + (mk['cs'].diger ? 1 / Number(mk['cs'].diger) : 0);
      scores = inv.sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, p]) => ({ score: k, prob: pct(p / tot) }));
    }

    // Gerçek puan durumu / form (football-data; token gerekli, yoksa atlanir).
    let home = null, away = null, standingsError = null;
    const st = await fetchStandings();
    if (st.ok && Array.isArray(st.table)) {
      const find = (name) => st.table.find((t) => normName(t.full) === normName(name) || normName(t.team) === normName(name)) || null;
      const slim = (t) => t && { pos: t.pos, points: t.points, played: t.played, form: t.form, won: t.won, draw: t.draw, lost: t.lost };
      home = slim(find(m.home_team));
      away = slim(find(m.away_team));
    } else {
      standingsError = st.error || null;
    }

    res.json({
      home_team: m.home_team, away_team: m.away_team, commence_time: m.commence_time,
      probs, ou, kg, scores, home, away, standingsError,
      report: m.report ? parseMarkets(m.report) : null, report_at: m.report_at || null,
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// --- Saha Raporu: yazma & kuyruk (REPORT_TOKEN ile; zamanlanmis gorev kullanir) ---
function reportAuth(req, res, next) {
  if (!REPORT_TOKEN) return res.status(503).json({ error: 'REPORT_TOKEN tanimli degil.' });
  if ((req.headers.authorization || '') !== `Bearer ${REPORT_TOKEN}`) return res.status(401).json({ error: 'Yetkisiz.' });
  next();
}
// Rapor bekleyen yaklasan maclar (+ oran verisi). Gorev bunlari uretir.
app.get('/api/report/queue', reportAuth, async (req, res) => {
  try {
    const days = Number(req.query.days || 2);
    const rows = await sql`SELECT id, home_team, away_team, commence_time, markets, report_at
      FROM matches WHERE status='open' AND commence_time > now() AND commence_time < now() + (${days} * interval '1 day')
      ORDER BY commence_time ASC`;
    res.json({ matches: rows.map((m) => ({
      id: m.id, home_team: m.home_team, away_team: m.away_team, commence_time: m.commence_time,
      odds: parseMarkets(m.markets), has_report: !!m.report_at,
    })) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
// Bir maca "Saha Raporu" yaz/guncelle.
app.post('/api/report/:id', reportAuth, async (req, res) => {
  try {
    const report = req.body && req.body.report;
    if (!report || typeof report !== 'object') return res.status(400).json({ error: 'Gecersiz rapor.' });
    const upd = await sql`UPDATE matches SET report=${JSON.stringify(report)}::jsonb, report_at=now() WHERE id=${req.params.id} RETURNING id`;
    if (!upd.length) return res.status(404).json({ error: 'Mac bulunamadi.' });
    // Rapor yazıldı -> bot bu maça kuponunu yapar.
    try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// AI ile rapor üretimi: admin elle tetikler (test/ilk doldurma).
app.post('/api/admin/generate-reports', requireAdmin, async (req, res) => {
  try {
    const r = await generatePending({ budgetMs: 55000 });
    // Yeni rapor üretildiyse bot o maçlara kuponunu yapar.
    if (r && r.generated > 0) { try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); } }
    res.json(r);
  }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
// TEK TUS: tum yaklasan maclarin raporunu yeniden uret (mevcut olani da gunceller).
app.post('/api/admin/refresh-reports', requireAdmin, async (req, res) => {
  try {
    const r = await regenerateReports({ budgetMs: 55000 });
    if (r && r.generated > 0) { try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); } }
    res.json(r);
  }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
// Admin tani: API-Football anahtarinin plani ve maca dair gercek yaniti gosterir.
app.get('/api/admin/apifootball-check', requireAdmin, async (req, res) => {
  try {
    const rows = await sql`SELECT id, home_team, away_team, commence_time, markets
      FROM matches WHERE status='open' AND commence_time > now()
      ORDER BY commence_time ASC LIMIT 1`;
    res.json(await apiFootballDiag(rows[0] || null));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
// Kullanim-tetiklemeli üretim (fire-and-forget; kilitli, bütçeli).
app.post('/api/generate-report', requireAuth, async (req, res) => {
  try {
    const r = await generatePending({ budgetMs: 45000 });
    // Yeni rapor üretildiyse bot o maçlara kuponunu yapar (maç günü gündeme göre).
    if (r && r.generated > 0) { try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); } }
    res.json(r);
  }
  catch (e) { res.json({ ok: false, error: String(e.message || e) }); }
});

// Admin: Saha Raporu yaz/sil (admin oturumuyla; tarayicidan yapistirma icin).
app.post('/api/admin/report/:id', requireAdmin, async (req, res) => {
  try {
    const report = req.body && req.body.report;
    if (!report || typeof report !== 'object') return res.status(400).json({ error: 'Gecersiz rapor (JSON bekleniyor).' });
    const upd = await sql`UPDATE matches SET report=${JSON.stringify(report)}::jsonb, report_at=now() WHERE id=${req.params.id} RETURNING id`;
    if (!upd.length) return res.status(404).json({ error: 'Mac bulunamadi.' });
    // Rapor yazıldı -> bot bu maça kuponunu yapar.
    try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/admin/report/:id/delete', requireAdmin, async (req, res) => {
  try { await sql`UPDATE matches SET report=NULL, report_at=NULL WHERE id=${req.params.id}`; res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Gercek Premier Lig puan durumu (football-data.org)
app.get('/api/standings', requireAuth, async (req, res) => {
  try {
    const r = await fetchStandings();
    if (!r.ok) return res.status(400).json(r);
    res.json(r);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.get('/api/matches/results', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM matches WHERE status IN ('settled','void') ORDER BY commence_time DESC LIMIT 100`;
    const out = rows.map(matchOut);
    // Golcu/asist detayini FPL fixtures'tan ekle (dakika yok; golcu+asist var). Bulunamazsa null.
    const gmap = await fplFixtureGoals().catch(() => null);
    if (gmap) {
      for (const m of out) {
        if (m.status !== 'settled') continue;
        const g = fplGoalsFor(gmap, m.home_team, m.away_team, m.commence_time);
        if (g) m.goals = g;
      }
    }
    res.json({ matches: out });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ================= KUPONLAR =================
app.post('/api/coupons', requireAuth, async (req, res) => {
  try {
    const matchId = String(req.body.match_id || '');
    const market = String(req.body.market || '');
    const selection = String(req.body.selection || '');
    const stake = Number(req.body.stake);

    if (!market || !selection) return res.status(400).json({ error: 'Gecersiz bahis secimi.' });
    if (!Number.isFinite(stake) || stake <= 0) return res.status(400).json({ error: 'Gecerli bir bahis tutari girin.' });
    // KURAL 13: Elenmis (Kaybetti) oyuncu yeni kupon yapamaz.
    if (req.user.eliminated) return res.status(400).json({ error: 'Bakiyeniz yetersiz kaldigi icin turnuvadan elendiniz (Kaybetti). Yeni kupon yapamazsiniz.' });
    // KURAL 2: Turnuva bittiyse yeni kupon yok.
    if (Date.now() >= new Date((await getSeason()).end).getTime()) {
      return res.status(400).json({ error: 'Sezon sona erdi. Yeni sezon baslayana kadar kupon yapilamaz.' });
    }
    // KURAL 1: Minimum kupon tutari.
    if (stake < MIN_STAKE) return res.status(400).json({ error: `Minimum kupon tutari ${MIN_STAKE} ASCU.` });

    const rows = await sql`SELECT * FROM matches WHERE id=${matchId} AND status='open'`;
    const match = rows[0];
    if (!match) return res.status(404).json({ error: 'Mac bulunamadi veya bahse kapali.' });
    if (new Date(match.commence_time).getTime() <= Date.now()) {
      return res.status(400).json({ error: 'Mac baslamis, bu maca kupon yapilamaz.' });
    }
    const mkts = parseMarkets(match.markets);
    const odd = num(mkts[market] && mkts[market][selection]);
    if (!odd) return res.status(400).json({ error: 'Bu secim icin oran mevcut degil.' });

    const potentialWin = Math.round(stake * odd * 100) / 100;

    // Bakiye dusme atomik: yeterli bakiye varsa dus, degilse 0 satir etkilenir.
    // CIFT KUPON KORUMASI: ayni kullanicinin es zamanli istekleri advisory kilitle
    // sirayla islenir; son ~20 sn icinde AYNI kupon (mac+market+secim+tutar) varsa
    // yeni kupon acilmaz (kazara cift gonderim engellenir).
    let ok = false, duplicate = false;
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${req.user.id})`;
      const dup = await tx`
        SELECT id FROM coupons
        WHERE user_id=${req.user.id} AND match_id=${match.id}
          AND market=${market} AND selection=${selection} AND stake=${stake}
          AND created_at > now() - interval '20 seconds'
        LIMIT 1`;
      if (dup.length) { duplicate = true; return; }
      // Bahis bakiyeden düşülür: yeterli bakiye varsa düş, değilse 0 satır etkilenir (yetersiz bakiye).
      const upd = await tx`
        UPDATE users SET balance = balance - ${stake}
        WHERE id=${req.user.id} AND balance >= ${stake}
        RETURNING id`;
      if (upd.length === 0) return; // yetersiz bakiye
      ok = true;
      await tx`
        INSERT INTO coupons (user_id, match_id, home_team, away_team, commence_time,
          market, selection, odd, stake, potential_win)
        VALUES (${req.user.id}, ${match.id}, ${match.home_team}, ${match.away_team}, ${match.commence_time},
          ${market}, ${selection}, ${odd}, ${stake}, ${potentialWin})`;
    });
    if (duplicate) {
      const brows = await sql`SELECT balance FROM users WHERE id=${req.user.id}`;
      return res.status(409).json({ error: 'Bu kupon az önce zaten oluşturuldu; çift gönderim engellendi.', duplicate: true, balance: Number(brows[0].balance) });
    }
    if (!ok) return res.status(400).json({ error: 'Yetersiz bakiye.' });

    const brows = await sql`
      SELECT balance,
        COALESCE((SELECT SUM(stake) FROM coupons c WHERE c.user_id=${req.user.id} AND c.status='pending'), 0) AS pending
      FROM users WHERE id=${req.user.id}`;
    res.json({ ok: true, balance: Number(brows[0].balance), pending: Number(brows[0].pending) });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get('/api/coupons/mine', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM coupons WHERE user_id=${req.user.id} ORDER BY commence_time DESC, created_at DESC`;
    res.json({ coupons: rows.map(couponOut) });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

function couponOut(c) {
  return {
    id: Number(c.id),
    match_id: c.match_id,
    home_team: c.home_team,
    away_team: c.away_team,
    commence_time: c.commence_time,
    market: c.market,
    selection: c.selection,
    odd: num(c.odd),
    stake: num(c.stake),
    potential_win: num(c.potential_win),
    status: c.status,
    home_score: c.home_score,
    away_score: c.away_score,
    created_at: c.created_at,
  };
}

// ================= KULLANICILAR =================
app.get('/api/users', requireAuth, async (req, res) => {
  try {
    // 1) Mevcut lideri (en yuksek bakiye) bul ve liderlik takibini guncelle.
    //    Lider degistiyse: eski liderin gecen suresini TOPLAM liderligine ekle,
    //    yeni lider icin sayaci sifirla. Ayni anda cift saymayi FOR UPDATE onler.
    // Gizli kupon doneminde siralama ve gosterilen bakiye, HENUZ BASLAMAMIS maclara yatirilan tutarlar
    // bakiyeye geri eklenerek hesaplanir: kupon yapmak kimsenin gorunen bakiyesini/sirasini degistirmez,
    // boylece kupona ne kadar yatirildigi siralamadan anlasilamaz. Mac baslayinca gercek bakiye gorunur.
    const smOn = (await secretMode()).on;
    const eff = smOn
      ? sql`(balance + COALESCE((SELECT SUM(stake) FROM coupons c WHERE c.user_id=users.id AND c.status='pending' AND c.commence_time > now()),0))`
      : sql`balance`;
    const topRow = await sql`SELECT id FROM users WHERE status='approved' ORDER BY ${eff} DESC, id ASC LIMIT 1`;
    let leaderId = null, leaderSince = null, leaderDays = 0;
    if (topRow.length) {
      const topId = Number(topRow[0].id);
      await sql.begin(async (tx) => {
        const [st] = await tx`SELECT leader_id, leader_since FROM app_state WHERE id=1 FOR UPDATE`;
        const cur = st && st.leader_id != null ? Number(st.leader_id) : null;
        if (cur !== topId || !st.leader_since) {
          if (cur != null && st.leader_since) {
            await tx`UPDATE users SET leader_ms = COALESCE(leader_ms,0)
              + (EXTRACT(EPOCH FROM (now() - ${st.leader_since})) * 1000)::bigint WHERE id=${cur}`;
          }
          await tx`UPDATE app_state SET leader_id=${topId}, leader_since=now() WHERE id=1`;
        }
      });
      const [st2] = await sql`SELECT leader_id, leader_since FROM app_state WHERE id=1`;
      leaderId = Number(st2.leader_id);
      leaderSince = st2.leader_since;
      leaderDays = Math.max(0, Math.floor((Date.now() - new Date(leaderSince).getTime()) / 86400000));
    }

    // 1b) Ayni mantikla SONUNCU (elenmemis en dusuk bakiye) takibi.
    const botRow = await sql`SELECT id FROM users WHERE status='approved' AND eliminated=false ORDER BY ${eff} ASC, id ASC LIMIT 1`;
    let lastId = null, lastSince = null, lastDays = 0;
    if (botRow.length) {
      const botId = Number(botRow[0].id);
      await sql.begin(async (tx) => {
        const [st] = await tx`SELECT last_id, last_since FROM app_state WHERE id=1 FOR UPDATE`;
        const cur = st && st.last_id != null ? Number(st.last_id) : null;
        if (cur !== botId || !st.last_since) {
          if (cur != null && st.last_since) {
            await tx`UPDATE users SET last_ms = COALESCE(last_ms,0)
              + (EXTRACT(EPOCH FROM (now() - ${st.last_since})) * 1000)::bigint WHERE id=${cur}`;
          }
          await tx`UPDATE app_state SET last_id=${botId}, last_since=now() WHERE id=1`;
        }
      });
      const [st3] = await sql`SELECT last_id, last_since FROM app_state WHERE id=1`;
      lastId = Number(st3.last_id);
      lastSince = st3.last_since;
      lastDays = Math.max(0, Math.floor((Date.now() - new Date(lastSince).getTime()) / 86400000));
    }

    // 2) Oyuncular (guncel leader_ms + last_ms ile).
    const rows = await sql`SELECT id, username, is_admin, is_bot, balance, eliminated, lost_badge, COALESCE(leader_ms,0) AS leader_ms, COALESCE(last_ms,0) AS last_ms, COALESCE((SELECT SUM(stake) FROM coupons c WHERE c.user_id=users.id AND c.status='pending'),0) AS pending, ${eff} AS shown_balance FROM users WHERE status='approved' ORDER BY ${eff} DESC, id ASC`;

    // Kupon istatistikleri (kazanan/kaybeden/bekleyen + tutturulan toplam oran).
    const stats = await sql`
      SELECT user_id,
        COUNT(*) FILTER (WHERE status='won')     AS won,
        COUNT(*) FILTER (WHERE status='lost')    AS lost,
        COUNT(*) FILTER (WHERE status='pending') AS pending,
        COALESCE(SUM(odd) FILTER (WHERE status='won'), 0) AS won_odds
      FROM coupons GROUP BY user_id`;
    const statMap = {};
    for (const s of stats) statMap[Number(s.user_id)] = s;

    // Kacirilan mac = kupon oynanmamis sonuclanmis mac sayisi.
    // Yalnizca bu sezonun maclari (sezon baslatildiktan sonra baslayanlar) sayilir.
    let seasonStart = new Date(0);
    try { const [ls] = await sql`SELECT season_started AS t FROM app_state WHERE id=1`; if (ls && ls.t) seasonStart = new Date(ls.t); } catch (_) {}
    const totalSettledRow = await sql`SELECT COUNT(*)::int AS n FROM matches WHERE status='settled' AND commence_time > ${seasonStart}`;
    const totalSettled = totalSettledRow[0].n;
    const played = await sql`
      SELECT c.user_id, COUNT(DISTINCT c.match_id)::int AS n
      FROM coupons c JOIN matches m ON m.id = c.match_id AND m.status='settled' AND m.commence_time > ${seasonStart}
      GROUP BY c.user_id`;
    const playedMap = {};
    for (const p of played) playedMap[Number(p.user_id)] = p.n;

    // Gizli kupon doneminde baskalarinin "kuponda" tutari gosterilmez (smOn yukarida).
    // Sampiyonluk sayisi (gecmis sezonlar).
    const titleMap = {};
    try { for (const t of await sql`SELECT champion_id, COUNT(*)::int AS n FROM seasons WHERE champion_id IS NOT NULL GROUP BY champion_id`) titleMap[Number(t.champion_id)] = t.n; } catch (_) {}
    const now = Date.now();
    const users = rows.map((u) => {
      const id = Number(u.id);
      const s = statMap[id] || {};
      const ongoing = id === leaderId && leaderSince ? now - new Date(leaderSince).getTime() : 0;
      const totalLeaderDays = Math.floor((Number(u.leader_ms) + ongoing) / 86400000);
      const ongoingLast = id === lastId && lastSince ? now - new Date(lastSince).getTime() : 0;
      const totalLastDays = Math.floor((Number(u.last_ms) + ongoingLast) / 86400000);
      return {
        id, username: u.username, is_admin: !!u.is_admin, is_bot: !!u.is_bot,
        // Kendi satiri: gercek bakiye (ust bardaki bakiyeyle ayni). Digerleri: gizli donemde kupon tutari gizlenmis bakiye.
        balance: id === req.user.id ? Number(u.balance) : Number(u.shown_balance), eliminated: !!u.eliminated, lost_badge: !!(u.lost_badge || u.eliminated),
        pending_stake: smOn && id !== req.user.id ? null : (Number(u.pending) || 0),
        won: Number(s.won || 0), lost: Number(s.lost || 0), pending: Number(s.pending || 0),
        won_odds: Math.round(Number(s.won_odds || 0) * 100) / 100,
        missed: Math.max(totalSettled - (playedMap[id] || 0), 0),
        leader_total_days: totalLeaderDays,
        last_total_days: totalLastDays,
        titles: titleMap[id] || 0,
      };
    });

    res.json({ users, leaderDays, lastDays, lastId });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.get('/api/users/:id', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT id, username, is_admin, is_bot, balance, eliminated, lost_badge, created_at FROM users WHERE id=${Number(req.params.id)} AND status='approved'`;
    const u = rows[0];
    if (!u) return res.status(404).json({ error: 'Kullanici bulunamadi.' });
    let coupons = (await sql`SELECT * FROM coupons WHERE user_id=${Number(u.id)} ORDER BY commence_time DESC, created_at DESC`).map(couponOut);
    const stats = coupons.reduce(
      (a, c) => {
        a.total++;
        if (c.status === 'won') a.won++;
        else if (c.status === 'lost') a.lost++;
        else if (c.status === 'pending') a.pending++;
        return a;
      },
      { total: 0, won: 0, lost: 0, pending: 0 }
    );
    const pending = coupons.filter((c) => c.status === 'pending').reduce((s, c) => s + (Number(c.stake) || 0), 0);
    // Gizli kupon donemi: baskasinin bekleyen kuponlarinda yalnizca HANGI MACA kupon yaptigi gorunur;
    // pazar/secim/oran/tutar/olasi kazanc gonderilmez. Admin de oyuncu oldugu icin dahil
    // (admin kuponu yine iptal edebilir: kupon id'si gonderilir, icerigi gonderilmez).
    let hiddenPending = 0, pendingOut = pending, balanceOut = Number(u.balance), balanceMasked = false;
    if (Number(u.id) !== req.user.id && (await secretMode()).on) {
      const nowMs = Date.now();
      // Siralamadaki gibi: baslamamis maclara yatirilan tutar bakiyeye geri eklenir.
      balanceOut += coupons.filter((c) => c.status === 'pending' && new Date(c.commence_time).getTime() > nowMs).reduce((s, c) => s + (Number(c.stake) || 0), 0);
      balanceMasked = true;
      coupons = coupons.map((c) => {
        // Bekleyen kuponlar + maci henuz baslamamis iptal kuponlari gizlenir.
        const notStarted = new Date(c.commence_time).getTime() > nowMs;
        if (!(c.status === 'pending' || (c.status === 'void' && notStarted))) return c;
        hiddenPending++;
        return { id: c.id, match_id: c.match_id, home_team: c.home_team, away_team: c.away_team, commence_time: c.commence_time, status: c.status, hidden: true };
      });
      pendingOut = null; // toplam kupondaki tutar da gizli
    }
    // Bakiye hareket kaydi (son 50) — varsa. Tablo yoksa bos don (eski DB).
    let balanceLog = [];
    try {
      const lg = await sql`SELECT old_balance, new_balance, delta, created_at
        FROM balance_log WHERE user_id=${Number(u.id)} ORDER BY created_at DESC, id DESC LIMIT 50`;
      balanceLog = lg.map((r) => ({
        old: Number(r.old_balance), new: Number(r.new_balance),
        delta: Number(r.delta), at: r.created_at,
      }));
    } catch (_) { balanceLog = []; }
    if (balanceMasked) balanceLog = []; // bakiye hareketleri kupon tutarlarini gosterir
    let titles = 0;
    try { const [t] = await sql`SELECT COUNT(*)::int AS n FROM seasons WHERE champion_id=${Number(u.id)}`; titles = t.n; } catch (_) {}
    res.json({ user: { id: Number(u.id), username: u.username, is_admin: !!u.is_admin, is_bot: !!u.is_bot, balance: balanceOut, pending: pendingOut, titles, eliminated: !!u.eliminated, lost_badge: !!(u.lost_badge || u.eliminated), created_at: u.created_at }, coupons, stats, balanceLog, hidden_pending: hiddenPending, balance_masked: balanceMasked });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ================= ADMIN =================
app.get('/api/admin/pending', requireAdmin, async (req, res) => {
  try {
    const rows = await sql`SELECT id, username, created_at FROM users WHERE status='pending' ORDER BY created_at ASC`;
    res.json({ pending: rows.map((u) => ({ id: Number(u.id), username: u.username, created_at: u.created_at })) });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

app.post('/api/admin/users/:id/approve', requireAdmin, async (req, res) => {
  try { await sql`UPDATE users SET status='approved' WHERE id=${Number(req.params.id)}`; res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/admin/users/:id/reject', requireAdmin, async (req, res) => {
  try { await sql`UPDATE users SET status='rejected' WHERE id=${Number(req.params.id)}`; res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/admin/users/:id/balance', requireAdmin, async (req, res) => {
  try {
    const balance = Number(req.body.balance);
    if (!Number.isFinite(balance) || balance < 0) return res.status(400).json({ error: 'Gecersiz bakiye.' });
    await sql`UPDATE users SET balance=${balance} WHERE id=${Number(req.params.id)}`;
    // Bakiye yeterliyse elenme bayragini kaldir (oyuncu yine kupon yapabilir).
    // "Kaybetti" rozeti (lost_badge) bilerek KALIR; yalnizca lig sifirlaninca silinir.
    await sql`UPDATE users SET eliminated=false WHERE id=${Number(req.params.id)} AND balance >= ${MIN_STAKE}`;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Admin: BEKLEYEN bir kuponu iptal et — yatirilan tutari oyuncuya iade eder (void).
// Sonuclanmis (kazandi/kaybetti/iptal) kupon iptal edilemez.
app.post('/api/admin/coupons/:id/cancel', requireAdmin, async (req, res) => {
  try {
    const cid = Number(req.params.id);
    const rows = await sql`SELECT id, user_id, stake, status FROM coupons WHERE id=${cid}`;
    const c = rows[0];
    if (!c) return res.status(404).json({ error: 'Kupon bulunamadi.' });
    if (c.status !== 'pending') return res.status(400).json({ error: 'Sadece BEKLEYEN kupon iptal edilebilir; sonuclanmis kupon iptal edilemez.' });
    await sql.begin(async (tx) => {
      await tx`UPDATE users SET balance = balance + ${c.stake} WHERE id=${c.user_id}`;
      await tx`UPDATE coupons SET status='void', settled_at=now() WHERE id=${cid}`;
    });
    await sql`UPDATE users SET eliminated=false WHERE id=${c.user_id} AND balance >= ${MIN_STAKE}`;
    const b = await sql`SELECT balance FROM users WHERE id=${c.user_id}`;
    // Gizli kupon doneminde baskasinin kuponunu iptal eden admin iade tutarini gormez.
    const hideAmt = Number(c.user_id) !== req.user.id && (await secretMode()).on;
    res.json({ ok: true, refunded: hideAmt ? null : Number(c.stake), balance: hideAmt ? null : Number(b[0].balance) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ================= RULET (RASCU, ASCU'dan ayri) =================
app.get('/api/roulette/state', requireAuth, async (req, res) => {
  try { res.json(await roulette.state(req.user.id)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.get('/api/roulette/feed', requireAuth, async (req, res) => {
  try { res.json(await roulette.feed(req.user.id)); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/roulette/bet', requireAuth, async (req, res) => {
  try {
    const r = await roulette.placeBet(req.user.id, String(req.body.key || ''), Number(req.body.stake));
    if (r.error) return res.status(400).json(r);
    res.json(await roulette.state(req.user.id));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/roulette/set', requireAuth, async (req, res) => {
  try {
    const r = await roulette.setBets(req.user.id, req.body.round, req.body.seq, req.body.bets);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
app.post('/api/roulette/undo', requireAuth, async (req, res) => {
  try {
    const r = await roulette.undoBet(req.user.id);
    if (r.error) return res.status(400).json(r);
    res.json(await roulette.state(req.user.id));
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Gecmis sezonlar ve sampiyonlari (en yeni once).
app.get('/api/seasons', requireAuth, async (req, res) => {
  try {
    const rows = await sql`SELECT season_no, ended_at, champion_id, champion_name, champion_balance, standings FROM seasons ORDER BY season_no DESC, id DESC`;
    res.json({ seasons: rows.map((s) => ({
      season_no: Number(s.season_no), ended_at: s.ended_at,
      champion_id: s.champion_id != null ? Number(s.champion_id) : null,
      champion_name: s.champion_name, champion_balance: Number(s.champion_balance),
      standings: typeof s.standings === 'string' ? JSON.parse(s.standings) : (s.standings || []),
    })) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Admin: sezonu sifirla — tum kuponlari sil, herkesin bakiyesini basa dondur
// (kullanici hesaplari SILINMEZ). Istege bagli: maclarin sonuclarini da temizle.
app.post('/api/admin/reset', requireAdmin, async (req, res) => {
  try {
    const alsoMatches = req.body && req.body.matches === true;
    // Yeni sezonun bitis tarihi (YYYY-AA-GG). O gunun sonuna kadar kupon yapilabilir (TR saati).
    const endDay = String((req.body && req.body.season_end) || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(endDay)) return res.status(400).json({ error: 'Yeni sezonun bitis tarihini girin.' });
    const newEnd = new Date(endDay + 'T23:59:59+03:00');
    if (!(newEnd.getTime() > Date.now())) return res.status(400).json({ error: 'Bitis tarihi gelecekte olmali.' });
    let archived = null;
    await roulette.ensureRouletteSchema();
    await sql.begin(async (tx) => {
      // Biten sezonu arsivle: sampiyon = en yuksek bakiyeli oyuncu (bot haric).
      // Yalnizca sezonda kupon oynandiysa (cift basmada bos sezon arsivlenmez).
      const [cnt] = await tx`SELECT COUNT(*)::int AS n FROM coupons`;
      const [st] = await tx`SELECT season_no, season_end FROM app_state WHERE id=1 FOR UPDATE`;
      const seasonNo = Number((st && st.season_no) || 1);
      // Bitis ani: sezonun bitis tarihi (gectiyse), yoksa simdi.
      const oldEnd = new Date(st && st.season_end ? st.season_end : TOURNAMENT_END).getTime() - 1000;
      const endedAt = new Date(Math.min(Date.now(), oldEnd));
      if (cnt.n > 0) {
        const table = await tx`SELECT id, username, balance, COALESCE(is_bot,false) AS is_bot FROM users WHERE status='approved' ORDER BY balance DESC, id ASC`;
        const standings = table.map((u, i) => ({ rank: i + 1, id: Number(u.id), username: u.username, balance: Number(u.balance), is_bot: !!u.is_bot }));
        const champ = standings.find((u) => !u.is_bot) || null;
        await tx`INSERT INTO seasons (season_no, ended_at, champion_id, champion_name, champion_balance, standings)
          VALUES (${seasonNo}, ${endedAt}, ${champ ? champ.id : null}, ${champ ? champ.username : null}, ${champ ? champ.balance : null}, ${JSON.stringify(standings)}::jsonb)`;
        await tx`UPDATE app_state SET season_no=${seasonNo + 1} WHERE id=1`;
        archived = { season_no: seasonNo, champion: champ ? champ.username : null };
      }
      await tx`UPDATE app_state SET season_end=${newEnd}, season_started=now() WHERE id=1`;
      await tx`DELETE FROM coupons`;
      // Rulet de yeni sezonda sifirlanir (RASCU baslangic bakiyesi).
      await tx`DELETE FROM roulette_bets`;
      await tx`UPDATE users SET rascu = ${roulette.RASCU_START}`;
      await tx`UPDATE users SET balance = ${START_BALANCE}, eliminated = false, lost_badge = false, leader_ms = 0, last_ms = 0`;
      await tx`UPDATE app_state SET leader_id = NULL, leader_since = NULL, last_id = NULL, last_since = NULL WHERE id=1`;
      if (alsoMatches) {
        await tx`UPDATE matches SET status='open', home_score=NULL, away_score=NULL, ht_home=NULL, ht_away=NULL WHERE status IN ('settled','void')`;
      }
    });
    res.json({ ok: true, archived, season_end: newEnd.toISOString() });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Admin: kullaniciyi ve tum kuponlarini sil (kendi hesabini silemez)
app.post('/api/admin/users/:id/delete', requireAdmin, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    if (targetId === req.user.id) return res.status(400).json({ error: 'Kendi hesabini silemezsin.' });
    const rows = await sql`SELECT id FROM users WHERE id=${targetId}`;
    if (rows.length === 0) return res.status(404).json({ error: 'Kullanici bulunamadi.' });
    await sql.begin(async (tx) => {
      await tx`DELETE FROM coupons WHERE user_id=${targetId}`;
      await tx`DELETE FROM users WHERE id=${targetId}`;
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/api/admin/refresh-matches', requireAdmin, async (req, res) => {
  try {
    const r = await refreshMatches();
    if (!r.ok) return res.status(400).json(r);
    res.json(r);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/api/admin/refresh-results', requireAdmin, async (req, res) => {
  try {
    try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); }
    const r = await refreshResults(
      (id, h, a, htH, htA) => settleMatch(id, h, a, htH, htA),
      (id, htH, htA) => applyHalfTime(id, htH, htA)
    );
    if (!r.ok) return res.status(400).json(r);
    res.json(r);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Kullanim-tetiklemeli otomatik sonuclandirma (ucretsiz-guvenli):
// - Yalnizca bitmis ama sonuclanmamis / IY'si eksik mac varsa calisir.
// - Atomik kilit + soguma suresi ile ayni anda birden fazla calismayi engeller.
// - Sadece skor endpoint'ini kullanir (Odds API: 1 istek), gunluk limiti asmaz.
async function maybeAutoSettle() {
  const cd = Number(process.env.AUTO_SETTLE_COOLDOWN_MIN || 20);
  const work = await sql`
    SELECT 1 FROM matches
    WHERE (status='open' AND commence_time < now() - interval '2 hours')
       OR (status='settled' AND ht_home IS NULL)
    LIMIT 1`;
  if (!work.length) return { ran: false, reason: 'no-work' };
  const claim = await sql`
    UPDATE app_state SET last_auto_settle = now()
    WHERE id=1 AND (last_auto_settle IS NULL OR last_auto_settle < now() - (${cd} * interval '1 minute'))
    RETURNING id`;
  if (!claim.length) return { ran: false, reason: 'cooldown' };
  try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); }
  const r = await refreshResults(
    (id, h, a, htH, htA) => settleMatch(id, h, a, htH, htA),
    (id, htH, htA) => applyHalfTime(id, htH, htA)
  );
  return { ran: true, settled: r.settled || 0, iyFixed: r.iyFixed || 0 };
}

app.post('/api/auto-settle', requireAuth, async (req, res) => {
  try { res.json(await maybeAutoSettle()); }
  catch (e) { res.json({ ran: false, error: String(e.message || e) }); }
});

app.post('/api/admin/matches/:id/settle', requireAdmin, async (req, res) => {
  const h = Number(req.body.home_score);
  const a = Number(req.body.away_score);
  if (!Number.isInteger(h) || !Number.isInteger(a) || h < 0 || a < 0) {
    return res.status(400).json({ error: 'Gecerli skor girin (0 veya uzeri tam sayi).' });
  }
  // Devre (ilk yari) skoru istege bagli; girilirse ilk yari kuponlari da hesaplanir.
  let htH = req.body.ht_home, htA = req.body.ht_away;
  htH = htH === '' || htH == null ? null : Number(htH);
  htA = htA === '' || htA == null ? null : Number(htA);
  const haveHT = Number.isInteger(htH) && Number.isInteger(htA);
  if (haveHT && (htH < 0 || htA < 0 || htH > h || htA > a)) {
    return res.status(400).json({ error: 'Devre skoru gecersiz (0+ ve mac sonu skorundan buyuk olamaz).' });
  }
  const correct = req.body.correct === true; // KURAL 8: yonetici duzeltmesi
  try { await botSync(); } catch (e) { console.error('[bot] sync', e.message); }
  try { res.json(await settleMatch(req.params.id, h, a, haveHT ? htH : null, haveHT ? htA : null, { correct })); }
  catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

app.post('/api/admin/matches/:id/void', requireAdmin, async (req, res) => {
  try { res.json(await voidMatch(req.params.id)); }
  catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

// PREMİER LİG BOT: botu TEMİZ yeniden kurar (rebuild). Tum bot kuponlarini siler,
// bakiyeyi baslangica sifirlar ve YALNIZCA saha raporu olan maclara yeniden oynar
// (gelecege/erken bahis temizlenir). Sonuclanan raporlu maclar aninda notlanir.
// Ilk kurulumda / yanlis gecmisi duzeltmek icin bir kez basilir; guvenle tekrar basilabilir.
app.post('/api/admin/bot-sync', requireAdmin, async (req, res) => {
  try { res.json(await botSync({ rebuild: true })); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// PREMİER LİG BOT: bakiye DENETİMİ (hicbir sey degistirmez). Botun bakiyesini
// kuponlarindan sifirdan hesaplar ve kayitli bakiyeyle karsilastirir:
//   dogru_bakiye = START - Σstake(tum) + Σpotential_win(kazanan) + Σstake(iptal)
// diff != 0 ise bir sapma var demektir (eski surum/cift sayim); "Botu Yeniden Kur" duzeltir.
app.get('/api/admin/bot-audit', requireAdmin, async (req, res) => {
  try {
    const [bot] = await sql`SELECT id, balance FROM users WHERE is_bot=true ORDER BY id ASC LIMIT 1`;
    if (!bot) return res.json({ ok: false, error: 'Bot bulunamadi. Once "Botu Yeniden Kur".' });
    const agg = await sql`
      SELECT status, COUNT(*)::int AS n,
        COALESCE(SUM(stake),0) AS stake, COALESCE(SUM(potential_win),0) AS pw
      FROM coupons WHERE user_id=${bot.id} GROUP BY status`;
    const by = {};
    let totalStake = 0, wonPw = 0, voidStake = 0, totalCoupons = 0;
    for (const r of agg) {
      const n = Number(r.n), stake = Number(r.stake), pw = Number(r.pw);
      by[r.status] = { n, stake, potential_win: pw };
      totalStake += stake; totalCoupons += n;
      if (r.status === 'won') wonPw += pw;
      if (r.status === 'void') voidStake += stake;
    }
    const start = START_BALANCE;
    const computed = Math.round((start - totalStake + wonPw + voidStake) * 100) / 100;
    const stored = Math.round(Number(bot.balance) * 100) / 100;
    const diff = Math.round((stored - computed) * 100) / 100;
    // Net kar/zarar = dogru_bakiye - baslangic
    const netProfit = Math.round((computed - start) * 100) / 100;
    res.json({
      ok: true, start, storedBalance: stored, computedBalance: computed, diff,
      drift: Math.abs(diff) >= 0.01, totalCoupons, netProfit,
      byStatus: by,
      note: Math.abs(diff) >= 0.01
        ? 'SAPMA VAR: kayitli bakiye kuponlardan hesaplanan ile tutmuyor. "Botu Yeniden Kur" ile duzelir.'
        : 'Bakiye kuponlarla tutarli (dogru).',
    });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Mevcut ACIK maclarin markets verisini, SAKLANAN 1X2 + Alt/Ust oranlarindan
// YENIDEN hesaplar (Odds API GEREKMEZ). Boylece yeni eklenen pazarlar (ornegin
// "Hangi Yari Daha Cok Gol") var olan maclara da gelir. Yeniden turetme cekirdek
// oranlari AYNEN korur (marj iki kez uygulanmaz); sadece eksik pazarlari ekler.
app.post('/api/admin/recompute-markets', requireAdmin, async (req, res) => {
  try {
    const rows = await sql`SELECT id, markets FROM matches WHERE status='open'`;
    let updated = 0, skipped = 0;
    for (const r of rows) {
      let mk = r.markets;
      if (typeof mk === 'string') { try { mk = JSON.parse(mk); } catch { mk = null; } }
      const x = mk && mk['1x2'];
      if (!x || !x['1'] || !x.X || !x['2']) { skipped++; continue; }
      const base = {
        odd_1: Number(x['1']), odd_x: Number(x.X), odd_2: Number(x['2']),
        odd_over: mk.ou25 && Number(mk.ou25.over) || null,
        odd_under: mk.ou25 && Number(mk.ou25.under) || null,
      };
      const fresh = computeMarkets(base);
      if (!fresh) { skipped++; continue; }
      await sql`UPDATE matches SET markets=${JSON.stringify(fresh)}::jsonb, last_update=now() WHERE id=${r.id}`;
      updated++;
    }
    res.json({ ok: true, updated, skipped });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/api/admin/matches', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const home = String(b.home_team || '').trim();
    const away = String(b.away_team || '').trim();
    const commence = String(b.commence_time || '').trim();
    if (!home || !away || !commence) return res.status(400).json({ error: 'Ev sahibi, deplasman ve tarih zorunlu.' });
    const id = 'manual-' + Date.now();
    const base = {
      odd_1: Number(b.odd_1) || null, odd_x: Number(b.odd_x) || null, odd_2: Number(b.odd_2) || null,
      odd_over: Number(b.odd_over) || null, odd_under: Number(b.odd_under) || null,
    };
    const markets = computeMarkets(base);
    if (!markets) return res.status(400).json({ error: 'En az 1, X, 2 oranlari gerekli.' });
    await sql`
      INSERT INTO matches (id, home_team, away_team, commence_time, status, markets)
      VALUES (${id}, ${home}, ${away}, ${commence}, 'open', ${JSON.stringify(markets)}::jsonb)`;
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ================= CRON (Vercel gunluk otomatik guncelleme) =================
app.all('/api/cron/refresh', async (req, res) => {
  const secret = process.env.CRON_SECRET || '';
  if (!secret) return res.status(503).json({ error: 'CRON_SECRET tanimli degil.' });
  if (req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Yetkisiz.' });
  try {
    const m = await refreshMatches();
    const r = await refreshResults(
      (id, h, a, htH, htA) => settleMatch(id, h, a, htH, htA),
      (id, htH, htA) => applyHalfTime(id, htH, htA)
    );
    let reports = null;
    try { reports = (await generatePending({ budgetMs: 50000 })).generated; } catch (_) {}
    // Raporlar üretildikten SONRA bot, o maçların raporuna göre kuponunu yapar.
    let bot = null;
    try { bot = await botSync(); } catch (e) { console.error('[bot] sync', e.message); }
    res.json({ ok: true, matches: m.count ?? null, settled: r.settled ?? null, iyFixed: r.iyFixed ?? null, reports, botPlaced: bot ? bot.placed : null });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Tum diger istekler -> arayuz
app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Yerelde dogrudan calistirilinca dinle; Vercel'de app export edilir.
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`Prem Bahis calisiyor -> http://localhost:${PORT}`);
    console.log(hasApi() ? '[mod] Canli veri (The Odds API) aktif.' : '[mod] Ornek mac modu (API anahtari yok).');
  });
}

module.exports = app;
