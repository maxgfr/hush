import type { JSX } from "preact";
import { useRef, useState } from "preact/hooks";
import { exportBackup, importBackup } from "../../app/backup";
import { contactsManager } from "../../app/state";
import { type Key, t } from "../i18n";
import { Icon } from "./Icons";

const PROBLEMS: Record<string, Key> = {
  Decrypt: "backupBad",
  version: "backupVersion",
  damaged: "backupDamaged",
};
const problem = (e: unknown) => t(PROBLEMS[e instanceof Error ? e.message : ""] ?? "storageFull");

export function BackupPanel(): JSX.Element {
  const [pass, setPass] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const run = (fn: () => Promise<void>, failed: (e: unknown) => string) => {
    setBusy(true);
    setMsg(null);
    setTimeout(() => {
      void fn()
        .catch((e) => setMsg({ ok: false, text: failed(e) }))
        .finally(() => setBusy(false));
    }, 30);
  };

  // Reading the vault is all that can fail here.
  const doExport = () =>
    run(
      async () => {
        const blob = await exportBackup(pass);
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `hush-backup-${new Date().toISOString().slice(0, 10)}.hush`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      },
      () => t("vaultDamaged"),
    );

  const doImport = (file: File) =>
    run(async () => {
      const done = await importBackup(new Uint8Array(await file.arrayBuffer()), pass);
      contactsManager().watch();
      const text = t("backupDone", { n: done.contacts });
      setMsg({ ok: true, text: done.otherIdentity ? `${text} ${t("backupOtherId")}` : text });
    }, problem);

  return (
    <section class="card stack">
      <h2>{t("backup")}</h2>
      <p class="hint">{t("backupIntro")}</p>
      <label class="field">
        <span>{t("backupPassword")}</span>
        <input
          type="password"
          autocomplete="new-password"
          value={pass}
          onInput={(e) => setPass((e.target as HTMLInputElement).value)}
        />
      </label>
      <input
        ref={input}
        type="file"
        hidden
        accept=".hush,application/octet-stream"
        onChange={(e) => {
          const f = (e.target as HTMLInputElement).files?.[0];
          if (f) doImport(f);
          (e.target as HTMLInputElement).value = "";
        }}
      />
      <div class="row">
        <button type="button" class="btn" disabled={!pass || busy} onClick={doExport}>
          <Icon name="download" />
          {t("backupExport")}
        </button>
        <button
          type="button"
          class="btn"
          disabled={!pass || busy}
          onClick={() => input.current?.click()}
        >
          <Icon name="share" />
          {t("backupImport")}
        </button>
      </div>
      {msg && (
        <p class={msg.ok ? "ok" : "error"} role={msg.ok ? "status" : "alert"}>
          {msg.text}
        </p>
      )}
    </section>
  );
}
