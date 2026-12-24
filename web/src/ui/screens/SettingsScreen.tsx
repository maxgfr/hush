import type { JSX } from "preact";
import { useState } from "preact/hooks";
import {
  DEFAULT_SETTINGS,
  type Settings,
  saveSettings,
  saveTurn,
  settings,
} from "../../app/settings";
import { go, transports } from "../../app/state";
import { cleanHost } from "../../drop/blossom";
import { Icon } from "../components/Icons";
import { lang, setLang, TTL_SECONDS, t, ttlLabel } from "../i18n";

const lines = (s: string) =>
  s
    .split(/\s+/)
    .map((x) => x.trim())
    .filter(Boolean);

const FIELDS = ["relays", "trackers", "stun", "blossom"] as const;
type Field = (typeof FIELDS)[number];

/** The addresses of their kind in the text of a field. */
const READ: Record<Field, (text: string) => string[]> = {
  relays: (s) => lines(s).filter((u) => /^wss:\/\//.test(u)),
  trackers: (s) => lines(s).filter((u) => /^wss:\/\//.test(u)),
  stun: (s) => lines(s).filter((u) => /^stuns?:/.test(u)),
  blossom: (s) =>
    lines(s)
      .map(cleanHost)
      .filter((h): h is string => !!h)
      .slice(0, 8),
};

export function SettingsScreen(): JSX.Element {
  const s = settings.value;
  // What was typed and not saved yet; a field left alone shows what is saved, also by another tab.
  const [typed, setTyped] = useState<Partial<Record<Field, string>>>({});
  const [typedTurn, setTypedTurn] = useState<Settings["turn"]>(null);
  const turn = typedTurn ?? s.turn ?? { url: "", username: "", credential: "" };
  const text = (f: Field) => typed[f] ?? s[f].join("\n");
  const type = (f: Field) => (e: Event) => {
    const { value } = e.target as HTMLTextAreaElement;
    setTyped((t) => ({ ...t, [f]: value }));
  };
  const [saved, setSaved] = useState(false);
  // A preference that could not be stored (storage of the shared origin full, or blocked).
  const [unsaved, setUnsaved] = useState(false);
  const keep = (next: Parameters<typeof saveSettings>[0]) => setUnsaved(!saveSettings(next));

  const save = async (e: Event) => {
    e.preventDefault();
    // Only what was typed here: the rest may be older than what another tab saved.
    const kept: Partial<Settings> = {};
    for (const f of FIELDS) if (typed[f] !== undefined) kept[f] = READ[f](typed[f]);
    const stored = saveSettings(kept);
    // Show what is used: a line that is not an address of its kind is gone.
    setTyped({});
    const ok = (!typedTurn || (await saveTurn(turn.url ? turn : null))) && stored;
    setUnsaved(!ok);
    if (!ok) return;
    setTypedTurn((now) => (now === typedTurn ? null : now));
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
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
        <h1 class="title">{t("settings")}</h1>
        <span />
      </header>
      <section class="card stack">
        <label class="field">
          <span>{t("displayName")}</span>
          <input
            type="text"
            maxLength={64}
            value={s.name}
            onInput={(e) => keep({ name: (e.target as HTMLInputElement).value })}
          />
        </label>
        <label class="field">
          <span>{t("messageTimer")}</span>
          <select
            value={s.ttl}
            onChange={(e) => keep({ ttl: Number((e.target as HTMLSelectElement).value) })}
          >
            {TTL_SECONDS.map((x) => (
              <option key={x} value={x}>
                {ttlLabel(x)}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          <span>{t("language")}</span>
          <select
            value={lang.value}
            onChange={(e) => setLang((e.target as HTMLSelectElement).value as "fr" | "en")}
          >
            <option value="fr">Français</option>
            <option value="en">English</option>
          </select>
        </label>
      </section>

      <form class="card stack" onSubmit={save}>
        <h2>{t("network")}</h2>
        <p class="hint">{t("networkHint")}</p>
        <ul class="transport-status">
          {transports.value.map((x) => (
            <li key={x.name} class={x.state}>
              <span class="dot" aria-hidden="true" />
              {x.name} · {x.state}
            </li>
          ))}
        </ul>
        <label class="check">
          <input
            type="checkbox"
            checked={s.nostr}
            onChange={(e) => keep({ nostr: (e.target as HTMLInputElement).checked })}
          />
          <span>{t("relays")}</span>
        </label>
        <textarea
          rows={4}
          aria-label={t("relays")}
          value={text("relays")}
          spellcheck={false}
          onInput={type("relays")}
        />
        <label class="check">
          <input
            type="checkbox"
            checked={s.torrent}
            onChange={(e) => keep({ torrent: (e.target as HTMLInputElement).checked })}
          />
          <span>{t("trackers")}</span>
        </label>
        <textarea
          rows={2}
          aria-label={t("trackers")}
          value={text("trackers")}
          spellcheck={false}
          onInput={type("trackers")}
        />
        <label class="field">
          <span>{t("stun")}</span>
          <textarea rows={2} value={text("stun")} spellcheck={false} onInput={type("stun")} />
        </label>
        <fieldset class="field">
          <legend>{t("turn")}</legend>
          <input
            type="text"
            placeholder="turn:turn.example.org:3478"
            aria-label="TURN URL"
            value={turn.url}
            onInput={(e) => setTypedTurn({ ...turn, url: (e.target as HTMLInputElement).value })}
          />
          <input
            type="text"
            placeholder="username"
            aria-label="TURN username"
            autocomplete="off"
            value={turn.username}
            onInput={(e) =>
              setTypedTurn({ ...turn, username: (e.target as HTMLInputElement).value })
            }
          />
          <input
            type="password"
            placeholder="credential"
            aria-label="TURN credential"
            autocomplete="off"
            value={turn.credential}
            onInput={(e) =>
              setTypedTurn({ ...turn, credential: (e.target as HTMLInputElement).value })
            }
          />
          <small class="hint">{t("turnHint")}</small>
        </fieldset>
        <label class="check">
          <input
            type="checkbox"
            checked={s.relayOnly}
            onChange={(e) => keep({ relayOnly: (e.target as HTMLInputElement).checked })}
          />
          <span>{t("relayOnly")}</span>
        </label>
        <label class="check">
          <input
            type="checkbox"
            checked={s.blossomOn}
            onChange={(e) => keep({ blossomOn: (e.target as HTMLInputElement).checked })}
          />
          <span>{t("blobOn")}</span>
        </label>
        <label class="field">
          <span>{t("blobServers")}</span>
          <textarea
            rows={3}
            value={text("blossom")}
            spellcheck={false}
            data-testid="blossom-servers"
            onInput={type("blossom")}
          />
          <small class="hint">{t("blobServersHint")}</small>
        </label>
        {unsaved && (
          <p class="hint" role="alert" data-testid="settings-unsaved">
            {t("storageFull")}
          </p>
        )}
        <div class="row">
          <button type="submit" class="btn btn-primary">
            {saved ? t("saved") : t("save")}
          </button>
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => {
              setTyped(Object.fromEntries(FIELDS.map((f) => [f, DEFAULT_SETTINGS[f].join("\n")])));
            }}
          >
            {t("reset")}
          </button>
        </div>
      </form>
    </main>
  );
}
