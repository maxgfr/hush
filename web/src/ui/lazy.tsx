import type { ComponentType, JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { loadCode } from "../app/load";
import { t } from "./i18n";

/** Code loaded on first use did not come (offline, or a new version replaced it). */
export function LoadFailed(props: { retry: () => void }): JSX.Element {
  return (
    <div class="card stack" role="alert">
      <p>{t("loadFailed")}</p>
      <div class="row">
        <button type="button" class="btn btn-primary" onClick={props.retry}>
          {t("tryAgain")}
        </button>
      </div>
    </div>
  );
}

/** What is off the main path (contacts, settings, rooms) loads on first use. */
export function lazy<T>(
  load: () => Promise<T>,
  pick: (code: T) => ComponentType,
  inPage = false,
): () => JSX.Element {
  let loaded: ComponentType | null = null;
  return function Lazy(): JSX.Element {
    const [C, setC] = useState<ComponentType | null>(() => loaded);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (C || failed) return;
      loadCode(load).then(
        (code) => {
          const c = pick(code);
          loaded = c;
          setC(() => c);
        },
        () => setFailed(true),
      );
    }, [C, failed]);
    if (C) return <C />;
    const content = failed ? <LoadFailed retry={() => setFailed(false)} /> : null;
    if (inPage) return <div aria-busy={!failed}>{content}</div>;
    return (
      <main class="page narrow center" aria-busy={!failed}>
        {content}
      </main>
    );
  };
}
