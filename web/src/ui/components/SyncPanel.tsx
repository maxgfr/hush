import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { sync } from "../../app/keep-switch";
import { lang } from "../i18n";
import { PANEL, t } from "../i18n-keep";

/** The contacts on a storage of the user's own: localkeep and its panel load once asked for. */
export function SyncPanel(): JSX.Element {
  const [shown, setShown] = useState(sync.isSetUp());
  const [failed, setFailed] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  const language = lang.value;
  useEffect(() => {
    if (!shown) return;
    let gone = false;
    let unmount = () => {};
    (async () => {
      const { getKeep, mountPanel } = await sync.load();
      const keep = await getKeep();
      if (gone || !place.current) return;
      // Files are BackupPanel's: the CLI and the phones read those.
      unmount = mountPanel(place.current, keep, {
        lang: language,
        heading: 3,
        files: false,
        messages: PANEL[language],
      });
    })().catch(() => {
      if (gone) return;
      setFailed(true);
      setShown(false);
    });
    return () => {
      gone = true;
      unmount();
    };
  }, [shown, language]);
  return (
    <section class="card stack" data-testid="sync">
      <h2>{t("keepTitle")}</h2>
      <p class="hint">{t("keepHint")}</p>
      <p class="hint">{t("keepWarning")}</p>
      {failed && (
        <p class="error" role="alert">
          {t("keepFailed")}
        </p>
      )}
      {shown ? (
        <div class="keep" ref={place} />
      ) : (
        <button
          type="button"
          class="btn"
          onClick={() => {
            setFailed(false);
            setShown(true);
          }}
        >
          {t("keepOpen")}
        </button>
      )}
    </section>
  );
}
