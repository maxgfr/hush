import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { contactLabel } from "../../app/contacts";
import { contactsManager, go, makeWay, myName, running, showChat } from "../../app/state";
import {
  type Contact,
  contacts,
  eraseVault,
  type HistoryEntry,
  identity,
  loadHistory,
  lockVault,
  removeContact,
  setHistory,
  vaultState,
} from "../../app/store";
import { BackupPanel } from "../components/BackupPanel";
import { Icon } from "../components/Icons";
import { VaultGate } from "../components/VaultGate";
import { t } from "../i18n";

/** The messages kept for a contact, readable whether they are online or not. */
function KeptMessages(props: { contact: Contact }): JSX.Element {
  const [list, setList] = useState<HistoryEntry[] | null>(null);
  if (!list) {
    return (
      <button
        type="button"
        class="btn btn-small"
        onClick={() =>
          void loadHistory(props.contact.key).then(setList, () => alert(t("vaultDamaged")))
        }
      >
        {t("historyShow")}
      </button>
    );
  }
  if (list.length === 0) return <p class="hint">{t("historyEmpty")}</p>;
  return (
    <ol class="messages kept">
      {list.map((e) => (
        <li key={`${e.mine}-${e.id}`} class={e.mine ? "msg mine" : "msg"}>
          <div class="bubble">
            <p class="text" dir="auto">
              {e.text}
            </p>
            <span class="when">
              {new Date(e.ts).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
            </span>
          </div>
        </li>
      ))}
    </ol>
  );
}

function ContactRow(props: { c: Contact }): JSX.Element {
  const [failed, setFailed] = useState(false);
  const book = contactsManager();
  const { c } = props;
  const chat = book.chats.value.get(c.key);
  const online = !!chat?.connected.value || book.online.value.has(c.key);
  const unread = chat?.unread.value ?? 0;
  const keep = (work: Promise<unknown>) =>
    void work.then(
      () => setFailed(false),
      () => setFailed(true),
    );
  return (
    <li class="contact">
      <button
        type="button"
        class="contact-main"
        onClick={() => {
          const live = book.chatWith(c.key);
          if (live && makeWay()) showChat(live);
        }}
        disabled={!chat?.connected.value}
      >
        <span class={online ? "dot on" : "dot"} aria-hidden="true" />
        <span class="contact-name">{contactLabel(c)}</span>
        <span class="faint">{online ? t("online") : t("offlineContact")}</span>
        {unread > 0 && <span class="count">{unread}</span>}
      </button>
      <details class="contact-more">
        <summary aria-label={`${t("settings")} · ${contactLabel(c)}`}>
          <Icon name="settings" size={16} />
        </summary>
        <div class="stack">
          <code class="id">{c.id}</code>
          <label class="check">
            <input
              type="checkbox"
              checked={c.history}
              onChange={(e) => {
                const box = e.target as HTMLInputElement;
                if (box.checked) return keep(setHistory(c.key, true));
                // Off also erases what was kept, as in the phone apps and the CLI.
                if (confirm(t("historyOffConfirm", { name: contactLabel(c) })))
                  keep(setHistory(c.key, false));
                else box.checked = true;
              }}
            />
            <span>
              {t("history")}
              <small class="hint">{t("historyHint")}</small>
            </span>
          </label>
          {c.history && <KeptMessages contact={c} />}
          <button
            type="button"
            class="btn btn-small btn-danger-ghost"
            onClick={() => {
              if (confirm(t("removeContactConfirm", { name: contactLabel(c) }))) {
                book.chats.value.get(c.key)?.end();
                keep(removeContact(c.key).then(() => book.watch()));
              }
            }}
          >
            <Icon name="trash" size={16} />
            {t("removeContact")}
          </button>
          {failed && (
            <p class="error" role="alert">
              {t("storageFull")}
            </p>
          )}
        </div>
      </details>
    </li>
  );
}

function AddById(): JSX.Element {
  const [id, setId] = useState("");
  const [state, setState] = useState<"idle" | "searching" | "requested" | "notfound" | "invalid">(
    "idle",
  );
  const submit = async (e: Event) => {
    e.preventDefault();
    try {
      const chat = await contactsManager().addById(id, (s) => setState(s));
      if (!chat) setState("notfound");
      else if (makeWay()) showChat(chat);
    } catch {
      setState("invalid");
    }
  };
  const busy = state === "searching" || state === "requested";
  return (
    <form class="card stack" onSubmit={submit}>
      <h2>{t("addById")}</h2>
      <p class="hint">{t("addByIdHint")}</p>
      <input
        type="text"
        value={id}
        spellcheck={false}
        autocomplete="off"
        placeholder={t("idPlaceholder")}
        aria-label={t("addById")}
        data-testid="add-id"
        onInput={(e) => setId((e.target as HTMLInputElement).value)}
      />
      {state === "searching" && (
        <p class="status-line">
          <span class="spinner" />
          {t("searching", { id: `${id.slice(0, 14)}…` })}
        </p>
      )}
      {state === "requested" && (
        <p class="status-line">
          <span class="spinner" />
          {t("requestSent")}
        </p>
      )}
      {(state === "notfound" || state === "invalid") && (
        <p class="error" role="alert">
          {state === "invalid" ? t("invalidId") : t("notFound")}
        </p>
      )}
      <button
        type="submit"
        class="btn btn-primary"
        disabled={busy || !id.trim() || !identity.value}
      >
        {t("connect")}
      </button>
    </form>
  );
}

function Requests(): JSX.Element | null {
  const list = contactsManager().requests.value;
  if (!list.length) return null;
  return (
    <section class="card stack">
      <h2>{t("requests")}</h2>
      {list.map((r) => (
        <div class="row-between" key={r.id}>
          <span>{t("wantsToConnect", { name: r.name || "?", id: `${r.id.slice(0, 14)}…` })}</span>
          <span class="row">
            <button
              type="button"
              class="btn btn-small btn-primary"
              onClick={() => {
                if (!makeWay()) return;
                void r.accept().then(() => {
                  const chat = contactsManager().strangers.value.at(-1);
                  if (chat) showChat(chat);
                });
              }}
            >
              {t("accept")}
            </button>
            <button type="button" class="btn btn-small btn-ghost" onClick={r.decline}>
              {t("decline")}
            </button>
          </span>
        </div>
      ))}
    </section>
  );
}

export function ContactsScreen(): JSX.Element {
  const [eraseFailed, setEraseFailed] = useState(false);
  const unlocked = vaultState.value === "unlocked";
  const list = [...contacts.value].sort((a, b) => contactLabel(a).localeCompare(contactLabel(b)));
  // Someone came to unlock the vault, from a conversation that goes on meanwhile.
  const chat = running();
  const leave = () => {
    const still = running();
    go(still ? { name: "chat", chat: still } : { name: "home" });
  };
  return (
    <main class="page narrow">
      <header class="topbar">
        <button type="button" class="btn btn-ghost btn-icon" onClick={leave} aria-label={t("back")}>
          <Icon name="arrowLeft" />
        </button>
        <h1 class="title">{t("contacts")}</h1>
        {unlocked ? (
          <button
            type="button"
            class="btn btn-ghost btn-small"
            onClick={() => {
              contactsManager().stop();
              lockVault();
            }}
          >
            <Icon name="lock" size={16} />
            {t("vaultLock")}
          </button>
        ) : (
          <span />
        )}
      </header>
      {chat && (
        <button type="button" class="btn" onClick={leave}>
          <Icon name="arrowLeft" size={18} />
          {t("backToConversation")}
        </button>
      )}
      {!unlocked ? (
        <VaultGate />
      ) : (
        <>
          <Requests />
          {list.length === 0 ? (
            <p class="card hint">{t("noContacts")}</p>
          ) : (
            <ul class="contacts card">
              {list.map((c) => (
                <ContactRow key={c.key} c={c} />
              ))}
            </ul>
          )}
          {identity.value ? <AddById /> : null}
          <BackupPanel />
          <button
            type="button"
            class="btn btn-danger-ghost btn-small"
            onClick={() => {
              if (confirm(t("vaultDeleteConfirm"))) {
                setEraseFailed(false);
                contactsManager().stop();
                eraseVault().catch(() => {
                  contactsManager().watch();
                  setEraseFailed(true);
                });
              }
            }}
          >
            <Icon name="trash" size={16} />
            {t("vaultDelete")}
          </button>
          {eraseFailed && (
            <p class="error" role="alert">
              {t("vaultDeleteFailed")}
            </p>
          )}
          <p class="faint center small">{myName() || ""}</p>
        </>
      )}
    </main>
  );
}
