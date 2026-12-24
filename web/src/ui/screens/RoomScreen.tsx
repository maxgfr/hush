import type { JSX } from "preact";
import { findRoom } from "../../app/room-flow";
import { go, openLink, view } from "../../app/state";
import { hush } from "../../core/wasm";
import { Icon } from "../components/Icons";
import { t } from "../i18n-room";

/** On the way into a room: looking for it, or nobody is there. */
export function RoomScreen(): JSX.Element {
  const v = view.value;
  if (v.name !== "room") return <main class="page center" />;
  return (
    <main class="page narrow">
      <header class="topbar">
        <button
          type="button"
          class="btn btn-ghost btn-icon"
          onClick={() => go(v.step === "entering" ? { name: "home" } : { name: "join" })}
          aria-label={t("back")}
        >
          <Icon name="arrowLeft" />
        </button>
        <h1 class="title">{t("joinWithLink")}</h1>
        <span />
      </header>
      <div class="card stack">
        {v.step === "nobody" ? (
          <>
            <div class="icon-title" role="alert">
              <Icon name="door" size={28} />
              <h2>{t("nobody", { id: v.id })}</h2>
            </div>
            <p class="hint">{t("nobodyHint")}</p>
            <p class="hint">{t("askAnywayHint")}</p>
            <div class="row">
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => openLink(hush().roomFragment(v.id, false))}
              >
                {t("askAnyway")}
              </button>
              <button type="button" class="btn" onClick={() => void findRoom(v.id)}>
                {t("tryAgain")}
              </button>
              <button type="button" class="btn" onClick={() => go({ name: "new", room: v.id })}>
                {t("openRoom")}
              </button>
            </div>
          </>
        ) : (
          <p class="status-line" role="status">
            <span class="spinner" aria-hidden="true" />
            {t(v.step, { id: v.id })}
          </p>
        )}
      </div>
    </main>
  );
}
