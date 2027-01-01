'use strict';

// Supabase (Postgres) baglantisi. Serverless (Vercel) ortaminda calisir.
// DATABASE_URL: Supabase "Connection Pooling" (Transaction, port 6543) URL'i olmali.
const postgres = require('postgres');
const bcrypt = require('bcryptjs');

const connectionString = process.env.DATABASE_URL || '';
if (!connectionString) {
  console.warn('[db] UYARI: DATABASE_URL tanimli degil.');
}

// prepare:false -> Supabase transaction pooler (pgbouncer) ile uyumluluk icin sart.
// (numeric alanlar string donebilir; sunucu tarafinda para hesaplari SQL icinde,
//  arayuze giden degerler Number() ile sayiya cevriliyor.)
const isLocal = connectionString.includes('localhost') || connectionString.includes('127.0.0.1');
const sql = postgres(connectionString, {
  prepare: false,
  ssl: isLocal ? false : 'require',
  max: 3,
  idle_timeout: 20,
});

// Admin hesabini bir kez olusturur (instance basina memoize edilir).
let adminReady = null;
function ensureAdmin() {
  if (adminReady) return adminReady;
  adminReady = (async () => {
    const username = process.env.ADMIN_USERNAME || 'admin';
    const password = process.env.ADMIN_PASSWORD || 'admin1234';
    const startBalance = 12500;
    const rows = await sql`SELECT id FROM users WHERE username = ${username}`;
    if (rows.length === 0) {
      const hash = bcrypt.hashSync(password, 10);
      await sql`
        INSERT INTO users (username, password_hash, is_admin, status, balance)
        VALUES (${username}, ${hash}, true, 'approved', ${startBalance})
        ON CONFLICT (username) DO NOTHING`;
      console.log(`[db] Admin hesabi hazir -> kullanici: ${username}`);
    }
  })().catch((e) => {
    adminReady = null; // hata olursa tekrar denensin
    throw e;
  });
  return adminReady;
}

// TEK SEFERLIK: kalici rozet eklenmeden ONCE elenmis oyunculari isaretler.
//  1) Su an elenmis olanlar.
//  2) Elenip sonradan bakiyesi duzeltilenler: bakiye hareket kaydi + kuponlardan bulunur. Bir anda
//     bakiye < MIN_STAKE ve bekleyen kupon yoksa oyuncu o anda elenmistir (KURAL 13).
//     Yalnizca bu sezona bakilir: lig sifirlaninca kuponlar silindigi icin ilk kupon = sezon basi.
async function backfillLostBadge() {
  const minStake = Number(process.env.MIN_STAKE || 50);
  try {
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS lost_badge_backfilled boolean NOT NULL DEFAULT false`;
    await sql.begin(async (tx) => {
      const [st] = await tx`SELECT lost_badge_backfilled FROM app_state WHERE id=1 FOR UPDATE`;
      if (!st || st.lost_badge_backfilled) return;
      await tx`UPDATE users SET lost_badge=true WHERE eliminated=true`;
      await tx`
        WITH season AS (SELECT MIN(created_at) AS t0 FROM coupons),
        moments AS (
          SELECT user_id, created_at AS t FROM balance_log WHERE delta < 0
          UNION
          SELECT user_id, settled_at AS t FROM coupons WHERE settled_at IS NOT NULL
        )
        UPDATE users u SET lost_badge=true
        WHERE u.status='approved' AND COALESCE(u.is_bot, false)=false AND EXISTS (
          SELECT 1 FROM moments mo, season s
          WHERE mo.user_id=u.id AND mo.t >= s.t0
            AND (SELECT b.new_balance FROM balance_log b
                 WHERE b.user_id=u.id AND b.created_at <= mo.t
                 ORDER BY b.created_at DESC, b.id DESC LIMIT 1) < ${minStake}
            AND NOT EXISTS (SELECT 1 FROM coupons c
                 WHERE c.user_id=u.id AND c.created_at <= mo.t
                   AND (c.settled_at IS NULL OR c.settled_at > mo.t)))`;
      await tx`UPDATE app_state SET lost_badge_backfilled=true WHERE id=1`;
    });
  } catch (e) {
    console.error('[db] gecmis Kaybetti rozetleri islenemedi (devam ediliyor):', e.message);
  }
}

// Sema guncellemeleri (var olan Supabase veritabanina otomatik uygulanir).
// KURAL 13 icin: elenmis (Kaybetti) oyuncu bayragi.
let schemaReady = null;
function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS eliminated boolean NOT NULL DEFAULT false`;
    // KALICI "Kaybetti" ROZETI: oyuncu bir kez elendiyse true olur; bakiyesi sonradan duzelse bile
    // (admin bakiye duzenleme, iade vb.) kalir. Yalnizca admin ligi sifirlayinca (/api/admin/reset) silinir.
    // Kupon yapma engeli bu alana DEGIL, guncel durumu gosteren "eliminated" alanina baglidir.
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS lost_badge boolean NOT NULL DEFAULT false`;
    // PREMİER LİG BOT: bot oyuncu bayragi (arayuzde rozet + gercek oyunculardan ayirt etmek icin).
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_bot boolean NOT NULL DEFAULT false`;
    // BAKİYE HAREKET KAYDI: her bakiye degisimini otomatik loglar (ne zaman, eski->yeni, delta).
    // Bir Postgres trigger'i users.balance her degistiginde balance_log'a satir ekler; boylece
    // bir oyuncunun/botun bakiyesine NE, NE ZAMAN dokundugu izlenebilir. Trigger kurulumu guvenli
    // (try/catch): izin/surum sorunu olsa bile uygulamayi kirmaz.
    try {
      await sql.unsafe(`
        CREATE TABLE IF NOT EXISTS balance_log (
          id bigserial PRIMARY KEY,
          user_id bigint NOT NULL,
          old_balance numeric,
          new_balance numeric,
          delta numeric,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_balance_log_user ON balance_log(user_id, created_at DESC);
        CREATE OR REPLACE FUNCTION log_balance_change() RETURNS trigger AS $logbal$
        BEGIN
          IF NEW.balance IS DISTINCT FROM OLD.balance THEN
            INSERT INTO balance_log(user_id, old_balance, new_balance, delta)
            VALUES (NEW.id, OLD.balance, NEW.balance, NEW.balance - OLD.balance);
          END IF;
          RETURN NEW;
        END;
        $logbal$ LANGUAGE plpgsql;
        DROP TRIGGER IF EXISTS trg_balance_log ON users;
        CREATE TRIGGER trg_balance_log AFTER UPDATE OF balance ON users
          FOR EACH ROW EXECUTE FUNCTION log_balance_change();
      `);
    } catch (e) {
      console.error('[db] balance_log trigger kurulamadi (devam ediliyor):', e.message);
    }
    // Ilk yari skoru (sonradan doldurulabilir). NULL => devre skoru henuz islenmedi.
    await sql`ALTER TABLE matches ADD COLUMN IF NOT EXISTS ht_home integer`;
    await sql`ALTER TABLE matches ADD COLUMN IF NOT EXISTS ht_away integer`;
    // Otomatik sonuclandirma icin: son otomatik yenileme zamani (soguma/kilit).
    await sql`CREATE TABLE IF NOT EXISTS app_state (id int PRIMARY KEY, last_auto_settle timestamptz)`;
    await sql`INSERT INTO app_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`;
    // Liderlik takibi: mevcut lider ve ne zamandan beri lider oldugu.
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS leader_id bigint`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS leader_since timestamptz`;
    // Her oyuncunun TOPLAM liderlik suresi (milisaniye; gecmis tum donemler dahil).
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS leader_ms bigint NOT NULL DEFAULT 0`;
    // Sonunculuk takibi (liderligin aynasi): mevcut sonuncu + ne zamandan beri + TOPLAM sure.
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS last_id bigint`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS last_since timestamptz`;
    await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_ms bigint NOT NULL DEFAULT 0`;
    // Maca ait "Saha Raporu" (AI ile sunucuda uretilip yazilir).
    await sql`ALTER TABLE matches ADD COLUMN IF NOT EXISTS report jsonb`;
    await sql`ALTER TABLE matches ADD COLUMN IF NOT EXISTS report_at timestamptz`;
    // AI rapor uretimi icin kilit (ayni anda cift uretimi engeller).
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS report_lock timestamptz`;
    // Canli skor icin PAYLASIMLI onbellek (kisi bazli degil): 10 sn TTL + kilit.
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS live_scores jsonb`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS live_scores_at timestamptz`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS live_lock timestamptz`;
    // BAKİYE MODELİ: bahis, kupon oynanırken bakiyeden DÜŞÜLÜR (klasik model); "kuponda" tutarı ayrıca gösterilir.
    // Güvenlik: Eğer kısa süre önce "bahis düşmeyen" sürüm deploy edilip bekleyen bahisler bakiyeye
    // EKLENDİYSE (stake_migrated=true), eski modele dönerken o bahisleri tek seferlik TEKRAR düş.
    // Hiç o sürüm deploy edilmediyse stake_migrated=false kalır ve bu blok hiçbir şey yapmaz.
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS stake_migrated boolean NOT NULL DEFAULT false`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS stake_reverted boolean NOT NULL DEFAULT false`;
    await sql.begin(async (tx) => {
      const [st] = await tx`SELECT stake_migrated, stake_reverted FROM app_state WHERE id=1 FOR UPDATE`;
      if (st && st.stake_migrated === true && st.stake_reverted !== true) {
        await tx`UPDATE users u SET balance = GREATEST(balance
          - COALESCE((SELECT SUM(stake) FROM coupons c WHERE c.user_id=u.id AND c.status='pending'), 0), 0)
          WHERE status='approved'`;
        await tx`UPDATE app_state SET stake_reverted=true WHERE id=1`;
      }
    });
    await backfillLostBadge();
    // SEZONLAR: sezon numarasi + bitis tarihi (admin sifirlarken belirler) ve sampiyonlar arsivi.
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS season_no int NOT NULL DEFAULT 1`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS season_end timestamptz`;
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS season_started timestamptz`;
    // TEK SEFERLIK DUZELTME: 2. sezon eski START_BALANCE=1000 ayariyla baslatildiysa herkesin bakiyesine
    // aradaki farki (12.500 - 1.000) ekler. Kuponlar ve sonradan olan kazanc/kayiplar korunur.
    // Sezon henuz sifirlanmadiysa (season_no=1) bir sey yapmaz; sonraki sifirlama zaten 12.500 verir.
    await sql`ALTER TABLE app_state ADD COLUMN IF NOT EXISTS start_fix_done boolean NOT NULL DEFAULT false`;
    await sql.begin(async (tx) => {
      const [st] = await tx`SELECT season_no, start_fix_done FROM app_state WHERE id=1 FOR UPDATE`;
      if (!st || st.start_fix_done) return;
      const oldStart = Number(process.env.START_BALANCE || 12500);
      const add = 12500 - oldStart;
      if (Number(st.season_no) >= 2 && add > 0) {
        await tx`UPDATE users SET balance = balance + ${add} WHERE status IN ('approved','pending') AND COALESCE(is_bot,false)=false`;
        await tx`UPDATE users SET eliminated = false WHERE eliminated = true AND balance >= 50`;
      }
      await tx`UPDATE app_state SET start_fix_done=true WHERE id=1`;
    });
    await sql`CREATE TABLE IF NOT EXISTS seasons (
      id bigserial PRIMARY KEY,
      season_no int NOT NULL,
      ended_at timestamptz NOT NULL DEFAULT now(),
      champion_id bigint,
      champion_name text,
      champion_balance numeric,
      standings jsonb
    )`;
  })().catch((e) => {
    schemaReady = null;
    throw e;
  });
  return schemaReady;
}

// Gecerli sezonun bitis ani: once veritabani (admin sezon sifirlarken girer), yoksa TOURNAMENT_END.
const DEFAULT_END = process.env.TOURNAMENT_END || '2027-01-01T00:00:00+03:00';
async function getSeason() {
  try {
    const [st] = await sql`SELECT season_no, season_end FROM app_state WHERE id=1`;
    return { no: Number((st && st.season_no) || 1), end: st && st.season_end ? new Date(st.season_end).toISOString() : new Date(DEFAULT_END).toISOString() };
  } catch (_) {
    return { no: 1, end: new Date(DEFAULT_END).toISOString() };
  }
}

module.exports = { sql, ensureAdmin, ensureSchema, getSeason, DEFAULT_END };
