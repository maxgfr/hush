/** Offline signaling: show our latest handshake code as QR codes, scan or paste theirs. */
import type { JSX } from "preact";
import { useRef, useState } from "preact/hooks";
import { manualCodes, manualOpen, rendezvous } from "../../app/state";
import { PartCollector, splitManual } from "../../signal/manual";
import { t } from "../i18n";
import { QrCode } from "./QrCode";
import { QrScanner } from "./QrScanner";

export function ManualPanel(): JSX.Element {
  const [scan, setScan] = useState(false);
  const [paste, setPaste] = useState("");
  const [error, setError] = useState(false);
  const [progress, setProgress] = useState<{ have: number; total: number } | null>(null);
  const collector = useRef(new PartCollector());
  const code = manualCodes.value.at(-1);
  const parts = code ? splitManual(code) : [];
  const ingest = (text: string) => {
    const ok = rendezvous().ingestManual(text);
    setError(!ok);
    if (ok) setPaste("");
  };
  /** Takes a scanned or pasted text; true while parts of a long code are still missing. */
  const take = (text: string): boolean => {
    const part = collector.current.add(text);
    if (!part) {
      ingest(text);
      return false;
    }
    if ("code" in part) {
      setProgress(null);
      ingest(part.code);
      return false;
    }
    setProgress(part);
    setError(false);
    setPaste("");
    return true;
  };
  if (!manualOpen.value) {
    return (
      <button
        type="button"
        class="btn btn-ghost btn-small manual-toggle"
        onClick={() => (manualOpen.value = true)}
      >
        {t("offline")}
      </button>
    );
  }
  return (
    <section class="manual card stack" aria-label={t("offline")}>
      <p class="hint">{t("offlineHint")}</p>
      <h3>{t("yourCode")}</h3>
      {code ? (
        <>
          {parts.length > 1 && <p class="hint">{t("codeParts")}</p>}
          {parts.map((part, i) => {
            const label =
              parts.length > 1 ? t("codePart", { i: i + 1, n: parts.length }) : t("yourCode");
            return (
              <figure class="qr-wrap" key={part}>
                <QrCode value={part} label={label} size={260} />
                {parts.length > 1 && <figcaption>{label}</figcaption>}
              </figure>
            );
          })}
          <textarea class="code" readOnly rows={3} value={code} data-testid="manual-code" />
        </>
      ) : (
        <p class="faint">{t("noCodeYet")}</p>
      )}
      {progress && (
        <p class="hint" role="status">
          {t("partsScanned", { have: progress.have, n: progress.total })}
        </p>
      )}
      {scan ? (
        <QrScanner
          onResult={(text) => {
            const more = take(text);
            if (!more) setScan(false);
            return more;
          }}
          onCancel={() => setScan(false)}
        />
      ) : (
        <>
          <label class="field">
            <span>{t("pasteCode")}</span>
            <textarea
              rows={3}
              value={paste}
              spellcheck={false}
              data-testid="manual-input"
              onInput={(e) => setPaste((e.target as HTMLTextAreaElement).value)}
            />
          </label>
          {error && <p class="error">{t("invalidCode")}</p>}
          <div class="row">
            <button
              type="button"
              class="btn btn-primary"
              disabled={!paste.trim()}
              onClick={() => take(paste)}
            >
              {t("join")}
            </button>
            <button type="button" class="btn" onClick={() => setScan(true)}>
              {t("scanCode")}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
