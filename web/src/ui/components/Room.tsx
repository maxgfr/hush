/** What a conversation in a room shows more than another: who asks to enter, and the way in. */
import type { JSX } from "preact";
import type { RoomConversation } from "../../app/room";
import { myName } from "../../app/state";
import { t } from "../i18n-room";
import { ShareLink } from "./ShareLink";

export function ShareRoom(props: { room: RoomConversation }): JSX.Element {
  const { room } = props;
  return (
    <ShareLink
      url={room.url(location.href)}
      expiresMs={room.expiresMs}
      group
      passphrase={room.entry === "passphrase"}
      room={room.id}
    />
  );
}

export function RoomWaiting(props: { room: RoomConversation }): JSX.Element {
  const { room } = props;
  const connecting = room.status.value === "connecting";
  const member = room.isMember();
  const approval = room.entry === "approval";
  const name = myName();
  return (
    <div class="waiting">
      {member && <ShareRoom room={room} />}
      <p class="status-line" role="status" data-testid="status">
        <span class="spinner" aria-hidden="true" />
        {t(
          connecting
            ? "connecting"
            : member
              ? "alone"
              : approval
                ? "waitingApproval"
                : "waitingRoom",
        )}
      </p>
      {!member && !connecting && (
        <p class="hint center">
          {!approval
            ? t("waitingPassHint")
            : `${name ? t("knockAs", { name }) : t("knockAsNobody")} ${t("waitingApprovalHint")}`}
        </p>
      )}
    </div>
  );
}

/** Stays on screen above the messages: someone waits for the answer. */
export function Knocks(props: { room: RoomConversation }): JSX.Element | null {
  const { room } = props;
  const knocks = room.knocks.value;
  if (!knocks.length) return null;
  return (
    <ul class="knocks" aria-label={t("knocks")}>
      {knocks.map((k) => (
        <li key={k.digest} class="card" data-testid="knock">
          <p role="alert" id={`knock-${k.digest}`} dir="auto">
            {k.name ? t("knock", { name: k.name }) : t("knockNameless")}
            {k.sameName && ` ${t("knockSameName")}`}
          </p>
          <div class="row">
            <button
              type="button"
              class="btn btn-small btn-primary"
              aria-describedby={`knock-${k.digest}`}
              onClick={() => room.accept(k.digest)}
            >
              {t("accept")}
            </button>
            <button
              type="button"
              class="btn btn-small"
              aria-describedby={`knock-${k.digest}`}
              onClick={() => room.refuse(k.digest)}
            >
              {t("decline")}
            </button>
          </div>
        </li>
      ))}
      {room.crowded.value && (
        <li class="hint center" role="status" data-testid="crowded">
          {t("knocksCrowded")}
        </li>
      )}
    </ul>
  );
}
