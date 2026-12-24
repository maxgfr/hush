import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { type Chat, type ChatItem, MAX_ITEMS } from "../../app/chat";
import { ContactChat } from "../../app/contacts";
import { Conversation } from "../../app/conversation";
import type { PeerConn } from "../../app/peer";
import { RoomConversation } from "../../app/room";
import { contactsManager, go, manualOpen, view } from "../../app/state";
import { vaultState } from "../../app/store";
import { type DropEntry, entriesFromDrop, entriesFromFiles, MAX_FILES } from "../../drop/entries";
import { toHex } from "../../lib/bytes";
import { FileCard } from "../components/FileCard";
import { FileGroup, gatherFiles } from "../components/FileGroup";
import { Icon } from "../components/Icons";
import { ManualPanel } from "../components/ManualPanel";
import { useMenu } from "../components/Menu";
import { Knocks, RoomWaiting, ShareRoom } from "../components/Room";
import { ShareLink } from "../components/ShareLink";
import { Verify } from "../components/Verify";
import { TTL_SECONDS, t, ttlLabel } from "../i18n";
import { t as tFiles } from "../i18n-drop";
import { t as tRoom } from "../i18n-room";

const time = (ts: number) =>
  new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function Waiting(props: { chat: Chat }): JSX.Element {
  const { chat } = props;
  const conv = chat instanceof Conversation ? chat : null;
  const connecting = chat.status.value === "connecting";
  return (
    <div class="waiting">
      {conv && conv.role === "creator" && (
        <ShareLink
          url={conv.url(location.href)}
          expiresMs={conv.expiresMs}
          group={conv.group}
          passphrase={conv.fragment.endsWith(".p")}
        />
      )}
      <p class="status-line" role="status" data-testid="status">
        <span class="spinner" aria-hidden="true" />
        {connecting
          ? t("connecting")
          : conv?.role === "joiner"
            ? t("waitingCreator")
            : t("waitingPeer")}
      </p>
      {conv?.role === "joiner" && conv.fragment.endsWith(".p") && !connecting && (
        <p class="hint center">{t("waitingPassHint")}</p>
      )}
      {conv && <ManualPanel />}
    </div>
  );
}

function PeerBadge(props: { peer: PeerConn }): JSX.Element {
  const s = props.peer.state.value;
  const verified = props.peer.verifiedByMe.value && props.peer.verifiedByPeer.value;
  return (
    <span class={`peer-badge ${s}`} data-testid="peer-state" data-state={s}>
      <span class="dot" aria-hidden="true" />
      {s === "direct" ? t("direct") : s === "relay" ? t("relay") : t("connectingShort")}
      {verified && (
        <span class="verified">
          <Icon name="shield" size={14} />
          {t("verified")}
        </span>
      )}
    </span>
  );
}

function Message(props: { chat: Chat; item: ChatItem }): JSX.Element {
  const { item } = props;
  if (item.from === undefined) {
    return (
      <li class="notice" role="status">
        {item.text}
      </li>
    );
  }
  const mine = item.from === null;
  return (
    <li class={mine ? "msg mine" : "msg"} data-testid="message">
      {props.chat.group && !mine && <span class="author">{item.author || t("someone")}</span>}
      <div class="bubble">
        {item.file ? (
          <FileCard chat={props.chat} file={item.file} />
        ) : (
          <p class="text" dir="auto">
            {item.text}
          </p>
        )}
        <span class="when">
          {item.expiresAt && <Icon name="timer" size={12} />}
          {time(item.ts)}
        </span>
      </div>
    </li>
  );
}

function ContactOffers(props: { chat: Chat }): JSX.Element | null {
  const book = contactsManager();
  const offers = book.offers.value.filter((o) => o.chat === props.chat);
  if (!offers.length) return null;
  return (
    <>
      {offers.map((o) => (
        <div class="callout row-between" key={o.info.id}>
          <span>{t("contactAsked", { name: o.info.name || o.peer.name.value || t("them") })}</span>
          <span class="row">
            <button
              type="button"
              class="btn btn-small btn-primary"
              onClick={() =>
                vaultState.value === "unlocked"
                  ? void book.acceptOffer(o)
                  : go({ name: "contacts" })
              }
            >
              {t("saveContact")}
            </button>
            <button
              type="button"
              class="btn btn-small btn-ghost"
              onClick={() => book.dismissOffer(o)}
              aria-label={t("close")}
            >
              <Icon name="x" size={16} />
            </button>
          </span>
        </div>
      ))}
    </>
  );
}

/** Folders keep their structure: each file is offered under its relative path. */
async function sendEntries(chat: Chat, entries: DropEntry[]): Promise<void> {
  for (const e of entries)
    await chat.sendFile(e.file, e.path.includes("/") ? e.path : undefined).catch(() => {});
}

const canPickFolders = "webkitdirectory" in HTMLInputElement.prototype;

function Composer(props: { chat: Chat; onFiles: (entries: DropEntry[]) => void }): JSX.Element {
  const [text, setText] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const menu = useMenu();
  const pick = (folder: boolean) => {
    menu.setOpen(false);
    file.current?.toggleAttribute("webkitdirectory", folder);
    file.current?.click();
  };
  const send = () => {
    if (!text.trim()) return;
    void props.chat.sendText(text);
    setText("");
  };
  return (
    <form
      class="composer"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <input
        ref={file}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const input = e.target as HTMLInputElement;
          props.onFiles(entriesFromFiles(input.files ?? []));
          input.value = "";
        }}
      />
      <div class="attach">
        <button
          type="button"
          class="btn btn-ghost btn-icon"
          ref={menu.button}
          onClick={() => (canPickFolders ? menu.setOpen(!menu.open) : pick(false))}
          aria-label={t("attach")}
          {...(canPickFolders ? { "aria-haspopup": "menu", "aria-expanded": menu.open } : {})}
        >
          <Icon name="attach" />
        </button>
        {menu.open && (
          <div class="menu card" role="menu" ref={menu.box}>
            {[false, true].map((folder) => (
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                key={folder}
                onClick={() => pick(folder)}
              >
                <Icon name={folder ? "folder" : "file"} />
                {tFiles(folder ? "pickFolder" : "pickFiles")}
              </button>
            ))}
          </div>
        )}
      </div>
      <textarea
        rows={1}
        dir="auto"
        value={text}
        onPaste={(e) => {
          const files = Array.from(e.clipboardData?.files ?? []);
          if (files.length === 0) return;
          e.preventDefault();
          for (const f of files) props.chat.sendFile(f).catch(() => {}); // the item says it failed
        }}
        placeholder={t("messagePlaceholder")}
        aria-label={t("messagePlaceholder")}
        data-testid="composer"
        onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <button
        type="submit"
        class="btn btn-primary btn-icon"
        disabled={!text.trim()}
        aria-label={t("send")}
      >
        <Icon name="send" />
      </button>
    </form>
  );
}

export function ChatScreen(props: { chat: Chat }): JSX.Element {
  const { chat } = props;
  const list = useRef<HTMLOListElement>(null);
  const body = useRef<HTMLDivElement>(null);
  /** The end of the conversation is in view: new messages keep it there. */
  const atEnd = useRef(true);
  const { open: menu, setOpen: setMenu, button: menuButton, box: menuBox } = useMenu();
  const [inviting, setInviting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const peers = chat.peers.value.filter((p) => p.state.value !== "closed");
  const items = chat.items.value;
  const conv = chat instanceof Conversation ? chat : null;
  const room = chat instanceof RoomConversation ? chat : null;
  const contact = chat instanceof ContactChat ? chat.contact : null;

  const open = peers.length > 0;
  const last = items.at(-1);
  // Someone at the door counts too: they wait for an answer.
  const unread = chat.unread.value;
  const waiting = unread + (room?.knocks.value.length ?? 0);

  useEffect(() => {
    // Alone, the way in is what matters, not the files shared below it.
    if (last && room?.isShared(last.id) && !open) return;
    // Someone reading further up is not pulled down, except by a message of their own.
    if (atEnd.current || last?.from === null)
      list.current?.lastElementChild?.scrollIntoView({ block: "end" });
  }, [last?.id]);

  useEffect(() => {
    const seen = () => {
      if (!document.hidden) chat.unread.value = 0;
    };
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [unread]);

  // Messages waiting in a background tab show in its title (their number only).
  useEffect(() => {
    document.title = waiting > 0 && document.hidden ? `(${waiting}) hush` : "hush";
    return () => {
      document.title = "hush";
    };
  }, [waiting]);

  const title = chat.group
    ? t("members", { n: peers.length + 1 })
    : contact?.name || peers[0]?.name.value || t("them");

  const end = () => {
    const ask = room?.sharing
      ? tRoom("leaveSharing")
      : peers.length === 0
        ? null
        : room
          ? tRoom("leaveRoom")
          : t("endConfirm");
    if (!ask || confirm(ask)) chat.end();
  };

  /** Someone at the door of a room has nobody to give files to, nor any say in who enters. */
  const takesFiles = () => !chat.isFinished && (!room || room.isMember());

  const sendFiles = (entries: DropEntry[]) => {
    if (!entries.length || !takesFiles()) return;
    // Beyond that, the first ones would be forgotten before anyone takes them.
    const max = room ? MAX_FILES : MAX_ITEMS;
    // Nobody is there yet: the files wait for whoever enters, like those a room is opened with.
    const wait = room && !room.peers.value.some((p) => p.state.value !== "closed");
    if (wait && room.canShare(entries.length)) void room.share(entries, 0);
    else if (wait || entries.length > max) setNote(tFiles("tooManyFiles", { n: max }));
    else void sendEntries(chat, entries);
  };

  const save = async (peer: PeerConn) => {
    setMenu(false);
    if (!(peer.verifiedByMe.value && peer.verifiedByPeer.value)) {
      setNote(t("verifyFirst"));
      return;
    }
    if (vaultState.value !== "unlocked") {
      view.value = { name: "contacts" };
      return;
    }
    const r = await contactsManager().offerCard(chat, peer);
    if (r === "gone") return;
    setNote(
      r === "saved"
        ? t("contactSaved", { name: peer.name.value || t("them") })
        : t("contactWaiting", { name: peer.name.value || t("them") }),
    );
  };

  return (
    <main
      class={`chat${dragging ? " drag-over" : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types.includes("Files") || !takesFiles()) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.target === e.currentTarget) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (e.dataTransfer) void entriesFromDrop(e.dataTransfer).then(sendFiles);
      }}
    >
      <header class={room ? "chat-head in-room" : "chat-head"}>
        <button
          type="button"
          class="btn btn-ghost btn-icon"
          aria-label={t("back")}
          onClick={() =>
            contact || chat instanceof ContactChat ? go({ name: "contacts" }) : end()
          }
        >
          <Icon name={contact ? "arrowLeft" : "x"} />
        </button>
        <div class="chat-title">
          <h1>{room ? room.id : open || chat.group ? title : "hush"}</h1>
          <div class="chat-sub">
            {room && open && <span class="faint">{title}</span>}
            {open && !chat.group && peers[0] && <PeerBadge peer={peers[0]} />}
            <span class="faint e2e-note">{t("e2ePq")}</span>
          </div>
        </div>
        <div class="row">
          <label class="ttl" title={t("messageTimer")}>
            <Icon name="timer" size={18} />
            <select
              aria-label={t("messageTimer")}
              value={chat.ttl.value}
              onChange={(e) => chat.setTtl(Number((e.target as HTMLSelectElement).value))}
            >
              {TTL_SECONDS.map((s) => (
                <option key={s} value={s}>
                  {ttlLabel(s, true)}
                </option>
              ))}
            </select>
          </label>
          {(room ? room.isMember() : conv?.group || peers.length > 0) && (
            <button
              type="button"
              class="btn btn-ghost btn-icon"
              ref={menuButton}
              aria-label="Menu"
              aria-haspopup="menu"
              aria-expanded={menu}
              onClick={() => setMenu(!menu)}
            >
              <Icon name="settings" />
            </button>
          )}
          {!contact && (
            <button type="button" class="btn btn-danger btn-small" onClick={end} data-testid="end">
              {t("endConversation")}
            </button>
          )}
        </div>
      </header>

      {menu && (
        <div class="menu card" role="menu" ref={menuBox}>
          {conv?.group && (
            <>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                onClick={() => {
                  setInviting(!inviting);
                  setMenu(false);
                }}
              >
                <Icon name="link" />
                {t("invite")}
              </button>
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                onClick={() => {
                  chat.setLocked(!chat.locked.value);
                  setMenu(false);
                }}
              >
                <Icon name="lock" />
                {chat.locked.value ? t("unlock") : t("lock")}
              </button>
            </>
          )}
          {!contact &&
            peers.map((p) => (
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                key={toHex(p.tag)}
                onClick={() => void save(p)}
              >
                <Icon name="user" />
                {t("saveContact")}
                {chat.group ? ` · ${p.name.value || t("someone")}` : ""}
              </button>
            ))}
          {contact && (
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              onClick={() => {
                chat.end();
                view.value = { name: "contacts" };
              }}
            >
              <Icon name="leave" />
              {t("endConversation")}
            </button>
          )}
        </div>
      )}

      <div
        class="chat-body"
        ref={body}
        onScroll={() => {
          const b = body.current;
          if (b) atEnd.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80;
        }}
      >
        {room && <Knocks room={room} />}
        {!open && (room ? <RoomWaiting room={room} /> : <Waiting chat={chat} />)}
        {room && inviting && open && <ShareRoom room={room} />}
        {conv?.group && !room && inviting && open && (
          <ShareLink
            url={conv.url(location.href)}
            expiresMs={conv.expiresMs}
            group
            passphrase={conv.fragment.endsWith(".p")}
          />
        )}
        {open && !room && manualOpen.value && peers.some((p) => p.state.value === "connecting") && (
          // The other side may still need our last code (HS3) before its link can open.
          <ManualPanel />
        )}
        {chat.locked.value && <p class="notice">{t("locked")}</p>}
        {peers.map((p) => (
          <Verify key={toHex(p.tag)} chat={chat} peer={p} />
        ))}
        <ContactOffers chat={chat} />
        {note && (
          <p class="callout row-between" role="status">
            <span>{note}</span>
            <button
              type="button"
              class="btn btn-ghost btn-small"
              onClick={() => setNote(null)}
              aria-label={t("close")}
            >
              <Icon name="x" size={16} />
            </button>
          </p>
        )}
        {open && (
          <p class="notice">
            <Icon name="lock" size={14} />
            {t("newSessionStarted")}
          </p>
        )}
        <ol class="messages" ref={list} aria-live="polite">
          {(room ? gatherFiles(room, items) : items).map((i) =>
            Array.isArray(i) ? (
              <FileGroup key={i[0]?.id} chat={chat} items={i} />
            ) : (
              <Message key={i.id} chat={chat} item={i} />
            ),
          )}
        </ol>
      </div>
      {open && <Composer chat={chat} onFiles={sendFiles} />}
    </main>
  );
}

/** The chat UI is only loaded when a conversation is opened. */
export function CurrentChatScreen(): JSX.Element {
  const v = view.value;
  return v.name === "chat" ? <ChatScreen chat={v.chat} /> : <main class="page center" />;
}
