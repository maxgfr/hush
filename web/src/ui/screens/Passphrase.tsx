import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { go, joinLink, openDrop } from "../../app/state";
import { linkInfo } from "../../core/wasm";
import { Icon } from "../components/Icons";
import { type Key, t } from "../i18n";

export function Passphrase(props: {
  fragment: string;
  error?: string;
  drop?: boolean;
}): JSX.Element {
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const { room } = linkInfo(props.fragment);
  const submit = (e: Event) => {
    e.preventDefault();
    if (!pass) return;
    setBusy(true);
    setTimeout(
      () => (props.drop ? void openDrop(props.fragment, pass) : joinLink(props.fragment, pass)),
      30,
    );
  };
  return (
    <main class="page narrow">
      <header class="topbar">
        <button
          type="button"
          class="btn btn-ghost btn-icon"
          onClick={() => go({ name: "home" })}
          aria-label={t("back")}
        >
          <Icon name="arrowLeft" />
        </button>
        <h1 class="title">{t("joinWithLink")}</h1>
        <span />
      </header>
      <form class="card stack" onSubmit={submit}>
        <div class="icon-title">
          <Icon name="lock" size={28} />
          <h2>{room ? t("protectedRoom", { id: room }) : t("protectedLink")}</h2>
        </div>
        <p class="hint">{t(room ? "protectedRoomHint" : "protectedLinkHint")}</p>
        <label class="field">
          <span>{t("passphrase").replace(/ \(.*\)$/, "")}</span>
          <input
            type="password"
            autocomplete="off"
            value={pass}
            onInput={(e) => setPass((e.target as HTMLInputElement).value)}
          />
        </label>
        {props.error && (
          <p class="error" role="alert">
            {t(props.error as Key)}
          </p>
        )}
        <button
          type="submit"
          class="btn btn-primary btn-large"
          disabled={!pass || busy}
          aria-busy={busy}
        >
          {busy ? t("deriving") : t("join")}
        </button>
      </form>
    </main>
  );
}
