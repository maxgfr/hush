/** Files offered together in a room: one bubble for all of them, saved in one go. */
import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { Chat, ChatItem } from "../../app/chat";
import type { FileItem } from "../../app/files";
import { pull } from "../../app/pull";
import type { RoomConversation } from "../../app/room";
import { openSink } from "../../drop/save";
import { fromHex } from "../../lib/bytes";
import { t } from "../i18n-drop";
import { FileCard, formatSize } from "./FileCard";
import { Icon } from "./Icons";

export type FileMessage = ChatItem & { file: FileItem };

/** Longer lists show this many files at a time, and those above `OPEN` files are folded. */
const PAGE = 200;
const OPEN = 5;

/**
 * Gathers the files each member offered in a row; system notices may come in between. Ours are
 * gathered when they are shared with whoever enters, even a single one.
 */
export function gatherFiles(
  room: RoomConversation,
  items: ChatItem[],
): (ChatItem | FileMessage[])[] {
  const out: (ChatItem | FileMessage[])[] = [];
  let run: FileMessage[] | null = null;
  for (const item of items) {
    if (item.from === undefined) {
      out.push(item);
      continue;
    }
    const file = item.file && (item.from || room.isShared(item.id)) ? (item as FileMessage) : null;
    if (file && run?.[0]?.from === file.from) {
      run?.push(file);
      continue;
    }
    run = file ? [file] : null;
    out.push(run ?? item);
  }
  return out.map((x) => (Array.isArray(x) && x.length === 1 && x[0]?.from ? x[0] : x));
}

/** The folder all the files are in, if there is one. */
function folderOf(files: FileItem[]): string | null {
  const tops = new Set(files.map((f) => (f.path?.includes("/") ? f.path.split("/")[0] : null)));
  return tops.size === 1 ? ([...tops][0] ?? null) : null;
}

function Offered(props: { chat: Chat; files: FileItem[] }): JSX.Element {
  const { chat, files } = props;
  const [progress, setProgress] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  /** How many files were saved: more may have been offered since. */
  const [saved, setSaved] = useState(0);
  const peer = files[0]?.owner;
  const state = peer?.state.value;
  const save = async () => {
    const infos = files.map((f) => ({
      path: f.path ?? f.name,
      size: f.size,
      mime: f.mime,
      sha256: fromHex(f.sha256),
    }));
    setFailed(false);
    let sink: Awaited<ReturnType<typeof openSink>>;
    try {
      sink = await openSink({ files: infos, total: files.reduce((n, f) => n + f.size, 0) });
    } catch {
      return; // no place was chosen
    }
    setProgress(0);
    try {
      await pull(chat, files, sink, {
        progress: (p) => setProgress(Math.round(p * 100)),
        gone: () => chat.isFinished || peer?.state.value !== "direct",
      });
      setSaved(files.length);
      for (const f of files) void chat.acknowledgeFile(f);
    } catch (e) {
      await sink.abort(String(e)).catch(() => {});
      setFailed(true);
    }
    setProgress(null);
  };
  const done = saved === files.length;
  return (
    <>
      {done && progress === null && (
        <p class="ok-line" role="status">
          <Icon name="check" size={18} />
          {t("savedVerified")}
        </p>
      )}
      {failed && (
        <small class="error" role="alert">
          {t(state === "direct" ? "downloadFailed" : "directNeeded")}
        </small>
      )}
      {progress !== null ? (
        <div class="progress">
          <progress value={progress} max={100} aria-label={t("downloadProgress")} />
          <small>{t("saving", { p: progress })}</small>
        </div>
      ) : state === "relay" ? (
        !failed && <small class="error">{t("directNeeded")}</small>
      ) : (
        <button
          type="button"
          class={done ? "btn btn-small" : "btn btn-primary"}
          disabled={state !== "direct"}
          onClick={() => void save()}
        >
          <Icon name="download" size={18} />
          {t(done ? "dropSaveAgain" : "downloadAll")}
        </button>
      )}
    </>
  );
}

function Shared(props: { files: FileItem[] }): JSX.Element {
  const unread = props.files.filter((f) => f.state.value === "failed").length;
  const ready = props.files.filter((f) => f.state.value === "sent");
  if (ready.length + unread < props.files.length)
    return (
      <small class="faint" role="status">
        {t("sharedPreparing")}
      </small>
    );
  return (
    <>
      {ready.length > 0 && <small>{t("sharedHint")}</small>}
      {unread > 0 && (
        <small class="error" role="alert">
          {t("sharedUnreadable", { n: unread })}
        </small>
      )}
      {ready.length > 0 && ready.every((f) => f.delivered.value) && (
        <small role="status">
          <Icon name="check" size={14} /> {t("sharedDelivered")}
        </small>
      )}
    </>
  );
}

export function FileGroup(props: { chat: Chat; items: FileMessage[] }): JSX.Element {
  const { chat, items } = props;
  const files = items.map((i) => i.file);
  const [first] = items;
  const mine = first?.from === null;
  const folder = folderOf(files);
  const [open, setOpen] = useState<boolean | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const shown = open ?? files.length <= OPEN;
  const size = formatSize(files.reduce((n, f) => n + f.size, 0));
  return (
    <li class={mine ? "msg mine" : "msg"} data-testid="file-group">
      {!mine && <span class="author">{first?.author || t("someone")}</span>}
      <div class="bubble file-group">
        <div class="file-row">
          <Icon name={folder ? "folder" : "file"} />
          <div class="file-meta">
            {folder && <span class="file-name">{folder}</span>}
            <span class={folder ? "faint" : "file-name"}>
              {t("filesSummary", { n: files.length, size })}
            </span>
          </div>
        </div>
        {mine ? <Shared files={files} /> : <Offered chat={chat} files={files} />}
        <button
          type="button"
          class="btn btn-ghost btn-small"
          aria-expanded={shown}
          onClick={() => setOpen(!shown)}
        >
          {t(shown ? "hideFiles" : "showFiles")}
        </button>
        {shown && (
          <ul class="file-list">
            {files.slice(0, limit).map((f) => (
              <li key={f.id}>
                <FileCard chat={chat} file={f} />
              </li>
            ))}
            {files.length > limit && (
              <li>
                <button
                  type="button"
                  class="btn btn-ghost btn-small"
                  onClick={() => setLimit(limit + PAGE)}
                >
                  {t("showMore", { n: files.length - limit })}
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
    </li>
  );
}
