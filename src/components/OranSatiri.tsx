import { olasiliklar } from "../lib/olasilik";
import "./oran-satiri.css";

type Props = {
  /** Ev sahibi galibiyet oranı (1) */
  ev: number;
  /** Beraberlik oranı (X) */
  beraberlik: number;
  /** Deplasman galibiyet oranı (2) */
  deplasman: number;
  /** Oran butonuna tıklanınca çalışır (opsiyonel) */
  onSec?: (secim: "1" | "X" | "2") => void;
  /** Seçili butonu vurgulamak için (opsiyonel) */
  secili?: "1" | "X" | "2" | null;
  /** Altta çıkan küçük not. Boş string verirsen gizlenir. */
  not?: string;
};

export default function OranSatiri({
  ev,
  beraberlik,
  deplasman,
  onSec,
  secili = null,
  not = "Oranlardan türetilen olasılık",
}: Props) {
  const [p1, px, p2] = olasiliklar([ev, beraberlik, deplasman]);
  const enYuksek = Math.max(p1, px, p2);

  const butonlar = [
    { key: "1" as const, oran: ev, yuzde: p1 },
    { key: "X" as const, oran: beraberlik, yuzde: px },
    { key: "2" as const, oran: deplasman, yuzde: p2 },
  ];

  return (
    <div className="oran-satiri">
      <div className="oran-satiri__butonlar">
        {butonlar.map((b) => (
          <button
            key={b.key}
            type="button"
            className={[
              "oran-btn",
              b.yuzde === enYuksek ? "oran-btn--favori" : "",
              secili === b.key ? "oran-btn--secili" : "",
            ].join(" ")}
            onClick={() => onSec?.(b.key)}
          >
            <span className="oran-btn__etiket">{b.key}</span>
            <span className="oran-btn__oran">{b.oran.toFixed(2)}</span>
            <span className="oran-btn__yuzde">%{b.yuzde}</span>
          </button>
        ))}
      </div>

      <div className="oran-bar" aria-hidden="true">
        <span className="oran-bar__1" style={{ width: `${p1}%` }} />
        <span className="oran-bar__x" style={{ width: `${px}%` }} />
        <span className="oran-bar__2" style={{ width: `${p2}%` }} />
      </div>

      {not && <div className="oran-satiri__not">{not}</div>}
    </div>
  );
}
