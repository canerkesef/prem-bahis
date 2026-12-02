/**
 * Bahis oranlarından olasılık (yüzde) hesaplar.
 *
 * Mantık:
 *  1) Her oranın tersi alınır (1 / oran) -> ham olasılık
 *  2) Ham olasılıkların toplamı %100'ü aşar (bahis şirketinin marjı)
 *  3) Toplama bölünerek normalize edilir -> toplam tam %100
 *  4) Tam sayıya yuvarlanırken "en büyük kalan" yöntemi kullanılır,
 *     böylece yüzdelerin toplamı her zaman tam 100 olur.
 *
 * 2 seçenekli (Alt/Üst, KG Var/Yok) ve 3 seçenekli (1-X-2) piyasalarda çalışır.
 */
export function olasiliklar(oranlar: number[]): number[] {
  const gecerli = oranlar.every((o) => Number.isFinite(o) && o > 1);
  if (!gecerli || oranlar.length < 2) return oranlar.map(() => 0);

  const ham = oranlar.map((o) => 1 / o);
  const toplam = ham.reduce((a, b) => a + b, 0);
  const yuzde = ham.map((h) => (h / toplam) * 100);

  const taban = yuzde.map(Math.floor);
  let eksik = 100 - taban.reduce((a, b) => a + b, 0);

  const siralama = yuzde
    .map((y, i) => ({ i, kalan: y - Math.floor(y) }))
    .sort((a, b) => b.kalan - a.kalan);

  for (let k = 0; k < siralama.length && eksik > 0; k++, eksik--) {
    taban[siralama[k].i] += 1;
  }
  return taban;
}

/** Bahis şirketi marjı (overround), yüzde olarak. Örn: 7.0 */
export function marj(oranlar: number[]): number {
  const toplam = oranlar.reduce((a, o) => a + 1 / o, 0);
  return Math.round((toplam - 1) * 1000) / 10;
}
