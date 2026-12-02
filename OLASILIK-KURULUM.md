# Oranlardan olasılık paketi

Maç kartlarındaki 1 / X / 2 oranlarının altına **yüzde olasılık** ve ince bir **olasılık barı** ekler.

```
Oran 2.05  ->  %45
Oran 3.96  ->  %24
Oran 3.03  ->  %31      (toplam her zaman tam %100)
```

## Pakette ne var

| Dosya | Ne işe yarar |
|---|---|
| `src/lib/olasilik.ts` | Hesaplama fonksiyonu (framework'den bağımsız) |
| `src/components/OranSatiri.tsx` | React bileşeni (butonlar + bar + not) |
| `src/components/oran-satiri.css` | Stiller (renkler en üstteki 5 değişkenden değişir) |
| `olasilik-ornek/saf-html-ornek.html` | React yoksa kullanılacak saf JS/HTML sürümü, tarayıcıda çift tıklayıp açabilirsin |

## Kurulum (React / Next.js)

1. `src/` klasöründeki iki alt klasörü projenin `src/` klasörüne kopyala (varsa `app/` yapısına göre yolları uyarla).
2. Mevcut oran butonlarının olduğu yerde bileşeni kullan:

```tsx
import OranSatiri from "@/components/OranSatiri";

<OranSatiri
  ev={odds.home}
  beraberlik={odds.draw}
  deplasman={odds.away}
/>
```

Mevcut butonların tıklama mantığı varsa (kupona ekleme gibi), `onSec` ve `secili` prop'larını kullan:

```tsx
<OranSatiri
  ev={2.52} beraberlik={3.61} deplasman={2.52}
  secili={kupondakiSecim}
  onSec={(s) => kupona_ekle(mac.id, s)}
/>
```

3. Eğer projede `@/` yolu tanımlı değilse, `OranSatiri.tsx` içindeki import yolunu (`../lib/olasilik`) kendi yapına göre düzelt.

## Sadece hesabı kullanmak istersen

```ts
import { olasiliklar, marj } from "@/lib/olasilik";

olasiliklar([2.05, 3.96, 3.03]); // [45, 24, 31]
olasiliklar([1.85, 1.95]);       // [51, 49]  (Alt/Üst, KG Var/Yok gibi 2 seçenekli piyasalar)
marj([2.05, 3.96, 3.03]);        // 7.0  (bahis şirketinin marjı, %)
```

## Notlar

- Yüzdeler "piyasanın tahminidir", gerçek sonuç olasılığı değildir. Bu yüzden altta küçük bir not var, istersen `not=""` vererek gizleyebilirsin.
- Yüzde yazısı 12px, mobilde okunur ve dokunma hedefini bozmaz. Bunu küçültmemeni öneririm.
- Tüm oranlar ekranındaki Alt/Üst ve KG gibi iki seçenekli piyasalarda da aynı fonksiyon çalışır.
- Telefon ana ekran logosu için ayrı bir dosya gerekir (`apple-touch-icon.png`), bu pakette yok.
