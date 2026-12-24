/**
 * Opening a room under an id one chooses, to talk or to send files (loaded with the third kind of
 * conversation, and with the screen that sends files).
 */
import type { JSX, RefObject } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { RoomEntry } from "../../app/room";
import { openRoom } from "../../app/room-flow";
import { settings } from "../../app/settings";
import { openLink, view } from "../../app/state";
import { hush, normalizePassphrase } from "../../core/wasm";
import type { DropEntry } from "../../drop/entries";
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

/** What the person is filling in, and how opening the room goes. */
export interface RoomDraft {
  id: string;
  entry: RoomEntry;
  pass: string;
  busy: boolean;
  error: "id" | "pass" | null;
  /** Someone is already in a room of this id, entered that way. */
  taken: { id: string; entry: RoomEntry } | null;
  idInput: RefObject<HTMLInputElement | null>;
  passInput: RefObject<HTMLInputElement | null>;
  setId(id: string): void;
  setEntry(entry: RoomEntry): void;
  setPass(pass: string): void;
  /** Someone chooses another id than the taken one. */
  again(): void;
  /** Opens the room, unless a field is wrong (it gets the focus) or the id is taken. */
  open(opts: { ttl: number; takeFiles?: () => DropEntry[] }): void;
}

export function useRoomDraft(initial = ""): RoomDraft {
  const [id, setId] = useState(initial);
  const [entry, setEntry] = useState<RoomEntry>("approval");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"id" | "pass" | null>(null);
  const [taken, setTaken] = useState<RoomDraft["taken"]>(null);
  const idInput = useRef<HTMLInputElement>(null);
  const passInput = useRef<HTMLInputElement>(null);
  const gone = useRef(false);
  useEffect(
    () => () => {
      gone.current = true;
    },
    [],
  );
  return {
    id,
    entry,
    pass,
    busy,
    error,
    taken,
    idInput,
    passInput,
    setId(value) {
      setId(value);
      setTaken(null);
      if (error === "id") setError(null);
    },
    setEntry,
    setPass(value) {
      setPass(value);
      if (error === "pass") setError(null);
    },
    again() {
      setTaken(null);
      idInput.current?.focus();
      idInput.current?.select();
    },
    open(opts) {
      if (busy) return;
      const withPass = entry === "passphrase";
      if (!fragmentOf(id, withPass)) {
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
      setTaken(null);
      setBusy(true);
      void openRoom(
        { id: room, ...opts, ...(withPass ? { passphrase: pass } : {}) },
        () => gone.current,
      )
        .then((found) => {
          if (found && !gone.current) setTaken({ id: room, entry: found });
        })
        .finally(() => setBusy(false));
    },
  };
}

/** The id, and how the room is entered. */
export function RoomFields(props: { room: RoomDraft }): JSX.Element {
  const { room } = props;
  const { id, entry, pass, busy, error } = room;
  return (
    <>
      <div class="field">
        <label for="room-id">{t("roomId")}</label>
        <input
          id="room-id"
          ref={room.idInput}
          type="text"
          value={id}
          disabled={busy}
          autocomplete="off"
          autocapitalize="none"
          spellcheck={false}
          placeholder="max-team"
          aria-invalid={error === "id"}
          aria-describedby="room-id-hint"
          onInput={(e) => room.setId((e.target as HTMLInputElement).value)}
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
            onClick={() => room.setId(uniqueId(id))}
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
              onChange={() => room.setEntry(k)}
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
            ref={room.passInput}
            type="password"
            autocomplete="new-password"
            value={pass}
            disabled={busy}
            aria-invalid={error === "pass"}
            onInput={(e) => room.setPass((e.target as HTMLInputElement).value)}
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
    </>
  );
}

/** The id is taken by a room that is open now: join it, or choose another id. */
export function RoomTaken(props: { room: RoomDraft }): JSX.Element | null {
  const { room } = props;
  const { taken } = room;
  if (!taken) return null;
  return (
    <div class="callout warn stack" role="alert">
      <p>
        <strong>{t("alreadyOpen", { id: taken.id })}</strong> {t("alreadyOpenHint")}
      </p>
      <div class="row">
        <button
          type="button"
          class="btn btn-small btn-primary"
          onClick={() => openLink(fragmentOf(taken.id, taken.entry === "passphrase") ?? "")}
        >
          {t("joinRoom")}
        </button>
        <button type="button" class="btn btn-small" onClick={room.again}>
          {t("otherId")}
        </button>
      </div>
    </div>
  );
}

export function RoomSubmit(props: { room: RoomDraft; disabled?: boolean }): JSX.Element {
  const { busy } = props.room;
  return (
    <button
      type="submit"
      class="btn btn-primary btn-large"
      disabled={busy || props.disabled}
      aria-busy={busy}
    >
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
  );
}

export function RoomForm(): JSX.Element {
  const room = useRoomDraft((view.value.name === "new" && view.value.room) || "");
  const [ttl, setTtl] = useState(settings.value.ttl);
  return (
    <form
      class="stack"
      onSubmit={(e) => {
        e.preventDefault();
        room.open({ ttl });
      }}
      noValidate
    >
      <p class="hint">{t("kindRoomHint")}</p>
      <RoomFields room={room} />

      <label class="field">
        <span>{t("messageTimer")}</span>
        <select
          value={ttl}
          disabled={room.busy}
          onChange={(e) => setTtl(Number((e.target as HTMLSelectElement).value))}
        >
          {TTL_SECONDS.map((s) => (
            <option key={s} value={s}>
              {ttlLabel(s)}
            </option>
          ))}
        </select>
      </label>

      <RoomTaken room={room} />

      <RoomSubmit room={room} />
    </form>
  );
}
