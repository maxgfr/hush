/**
 * Offline signaling: a button until asked for, then the codes panel, loaded on first use (it is
 * off the main path and keeps the QR scanner and the code parts out of the initial script).
 */
import type { ComponentType, JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { manualOpen } from "../../app/state";
import { t } from "../i18n";

let loaded: ComponentType | null = null;

export function ManualPanel(): JSX.Element {
  const [Codes, setCodes] = useState<ComponentType | null>(() => loaded);
  const open = manualOpen.value;
  useEffect(() => {
    if (open && !Codes)
      void import("./ManualCodes").then((m) => {
        loaded = m.ManualCodes;
        setCodes(() => m.ManualCodes);
      });
  }, [open, Codes]);
  if (!open) {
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
  return Codes ? <Codes /> : <section class="manual card" aria-busy="true" />;
}
