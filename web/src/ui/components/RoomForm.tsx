/** Opening a room under an id one chooses (loaded with the third kind of conversation). */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { RoomEntry } from "../../app/room";
import { openRoom } from "../../app/room-flow";
import { settings } from "../../app/settings";
import { openLink, view } from "../../app/state";
import { hush, normalizePassphrase } from "../../core/wasm";
import { TTL_SECONDS, ttlLabel } from "../i18n";
import { t } from "../i18n-room";
import { Icon } from "./Icons";

const MAX_ID = 32;
/** No letter or digit that is easily taken for another when it is read aloud or copied. */
const UNIQUE = "abcdefghjkmnpqrstuvwxyz23456789";

function fragmentOf(id: string, passphrase: boolean): string | null {
  try {
    return hush().roomFragment(id, passphrase);
  } catch {
    return null;
  }
}

/** The id followed by `-` and 6 random characters, cut to fit. */
export function uniqueId(id: string): string {
  // 31 characters: the last bytes, 248 to 255, would make the first ones likelier.
  const random: string[] = [];
  while (random.length < 6)
    for (const b of crypto.getRandomValues(new Uint8Array(8)))
      if (b < 248 && random.length < 6) random.push(UNIQUE.charAt(b % UNIQUE.length));
  const base = id
    .trim()
    .toLowerCase()
    .slice(0, MAX_ID - 7)
    .replace(/-+$/, "");
  return `${base || "room"}-${random.join("")}`;
}

export function RoomForm(): JSX.Element {
  const [id, setId] = useState(() => (view.value.name === "new" && view.value.room) || "");
  const [entry, setEntry] = useState<RoomEntry>("approval");
  const [pass, setPass] = useState("");
  const [ttl, setTtl] = useState(settings.value.ttl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"id" | "pass" | null>(null);
  /** Someone is already in a room of this id, entered that way. */
  const [open, setOpen] = useState<{ id: string; entry: RoomEntry } | null>(null);
  const idInput = useRef<HTMLInputElement>(null);
  const passInput = useRef<HTMLInputElement>(null);
  const gone = useRef(false);
  useEffect(
    () => () => {
      gone.current = true;
    },
    [],
  );

  const changeId = (value: string) => {
    setId(value);
    setOpen(null);
    if (error === "id") setError(null);
  };

  const submit = (e: Event) => {
    e.preventDefault();
    if (busy) return;
    const withPass = entry === "passphrase";
    const fragment = fragmentOf(id, withPass);
    if (!fragment) {
      setError("id");
      idInput.current?.focus();
      return;
    }
    if (withPass && !hush().roomCheckPassphrase(normalizePassphrase(pass))) {
      setError("pass");
      passInput.current?.focus();
      return;
    }
    const room = id.trim().toLowerCase();
    setError(null);
    setOpen(null);
    setBusy(true);
    void openRoom({ id: room, ttl, ...(withPass ? { passphrase: pass } : {}) }, () => gone.current)
      .then((found) => {
        if (found && !gone.current) setOpen({ id: room, entry: found });
      })
      .finally(() => setBusy(false));
  };

  return (
    <form class="stack" onSubmit={submit} noValidate>
      <p class="hint">{t("kindRoomHint")}</p>
      <div class="field">
        <label for="room-id">{t("roomId")}</label>
        <input
          id="room-id"
          ref={idInput}
          type="text"
          value={id}
          disabled={busy}
          autocomplete="off"
          autocapitalize="none"
          spellcheck={false}
          placeholder="max-team"
          aria-invalid={error === "id"}
          aria-describedby="room-id-hint"
          onInput={(e) => changeId((e.target as HTMLInputElement).value)}
        />
        {error === "id" ? (
          <small id="room-id-hint" class="error" role="alert">
            {t("roomIdBad")}
          </small>
        ) : (
          <small id="room-id-hint" class="hint">
            {t("roomIdHint")}
          </small>
        )}
        <div class="row">
          <button
            type="button"
            class="btn btn-small"
            disabled={busy}
            title={t("makeUniqueHint")}
            onClick={() => changeId(uniqueId(id))}
          >
            {t("makeUnique")}
          </button>
        </div>
      </div>

      <fieldset class="field">
        <legend>{t("howToEnter")}</legend>
        {(["approval", "passphrase"] as const).map((k) => (
          <label class="check" key={k}>
            <input
              type="radio"
              name="entry"
              checked={entry === k}
              disabled={busy}
              onChange={() => setEntry(k)}
            />
            <span>
              {t(k === "approval" ? "byApproval" : "byPassphrase")}
              <small class="hint">
                {t(k === "approval" ? "byApprovalHint" : "byPassphraseHint")}
              </small>
            </span>
          </label>
        ))}
      </fieldset>

      {entry === "passphrase" && (
        <label class="field">
          <span>{t("roomPassphrase")}</span>
          <input
            ref={passInput}
            type="password"
            autocomplete="new-password"
            value={pass}
            disabled={busy}
            aria-invalid={error === "pass"}
            onInput={(e) => {
              setPass((e.target as HTMLInputElement).value);
              if (error === "pass") setError(null);
            }}
          />
          {error === "pass" ? (
            <small class="error" role="alert">
              {t("roomPassphraseShort")}
            </small>
          ) : (
            <small class="hint">{t("roomPassphraseHint")}</small>
          )}
        </label>
      )}

      <label class="field">
        <span>{t("messageTimer")}</span>
        <select
          value={ttl}
          disabled={busy}
          onChange={(e) => setTtl(Number((e.target as HTMLSelectElement).value))}
        >
          {TTL_SECONDS.map((s) => (
            <option key={s} value={s}>
              {ttlLabel(s)}
            </option>
          ))}
        </select>
      </label>

      {open && (
        <div class="callout warn stack" role="alert">
          <p>
            <strong>{t("alreadyOpen", { id: open.id })}</strong> {t("alreadyOpenHint")}
          </p>
          <div class="row">
            <button
              type="button"
              class="btn btn-small btn-primary"
              onClick={() => openLink(fragmentOf(open.id, open.entry === "passphrase") ?? "")}
            >
              {t("joinRoom")}
            </button>
            <button
              type="button"
              class="btn btn-small"
              onClick={() => {
                setOpen(null);
                idInput.current?.focus();
                idInput.current?.select();
              }}
            >
              {t("otherId")}
            </button>
          </div>
        </div>
      )}

      <button type="submit" class="btn btn-primary btn-large" disabled={busy} aria-busy={busy}>
        {busy ? (
          <>
            <span class="spinner" aria-hidden="true" />
            {t("checkingId")}
          </>
        ) : (
          <>
            <Icon name="door" />
            {t("openRoom")}
          </>
        )}
      </button>
    </form>
  );
}
