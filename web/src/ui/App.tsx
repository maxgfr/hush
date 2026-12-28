import type { JSX } from "preact";
import { bootError, go, ready, view } from "../app/state";
import { Icon, Logo } from "./components/Icons";
import { t } from "./i18n";
import { LoadFailed, lazy } from "./lazy";
import { applyUpdate, updateReady } from "./pwa";
import { Ended } from "./screens/Ended";
import { Home } from "./screens/Home";
import { Join } from "./screens/Join";
import { NewConversation } from "./screens/NewConversation";
import { Passphrase } from "./screens/Passphrase";

const ChatScreen = lazy(
  () => import("./screens/ChatScreen"),
  (m) => m.CurrentChatScreen,
);
const ContactsScreen = lazy(
  () => import("./screens/ContactsScreen"),
  (m) => m.ContactsScreen,
);
const IdentityScreen = lazy(
  () => import("./screens/IdentityScreen"),
  (m) => m.IdentityScreen,
);
const SettingsScreen = lazy(
  () => import("./screens/SettingsScreen"),
  (m) => m.SettingsScreen,
);
const RoomScreen = lazy(
  () => import("./screens/RoomScreen"),
  (m) => m.RoomScreen,
);
const DropScreen = lazy(
  () => import("./screens/DropScreen"),
  (m) => m.DropScreen,
);
const DropReceiveScreen = lazy(
  () => import("./screens/DropReceiveScreen"),
  (m) => m.DropReceiveScreen,
);

function Screen(): JSX.Element {
  const v = view.value;
  switch (v.name) {
    case "home":
      return <Home />;
    case "new":
      return <NewConversation />;
    case "join":
      return <Join {...(v.error ? { error: v.error } : {})} />;
    case "passphrase":
      return (
        <Passphrase
          fragment={v.fragment}
          {...(v.error ? { error: v.error } : {})}
          {...(v.drop ? { drop: true } : {})}
        />
      );
    case "room":
      return <RoomScreen />;
    case "drop":
      return <DropScreen />;
    case "dropReceive":
      return <DropReceiveScreen />;
    case "failed":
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
          </header>
          <LoadFailed retry={v.retry} />
        </main>
      );
    case "chat":
      return <ChatScreen />;
    case "ended":
      return <Ended status={v.status} />;
    case "contacts":
      return <ContactsScreen />;
    case "identity":
      return <IdentityScreen />;
    case "settings":
      return <SettingsScreen />;
  }
}

export function App(): JSX.Element {
  if (bootError.value) {
    return (
      <main class="page center">
        <Logo size={48} />
        <p class="error">{bootError.value}</p>
      </main>
    );
  }
  // Home shows before the core is loaded, unless the address holds something to open.
  if (!ready.value && (view.value.name !== "home" || location.hash)) {
    return (
      <main class="page center" aria-busy="true">
        <Logo size={48} />
      </main>
    );
  }
  return (
    <>
      {updateReady.value && (
        <div class="banner" role="status">
          <span>{t("update")}</span>
          <button type="button" class="btn btn-small" onClick={applyUpdate}>
            {t("reload")}
          </button>
        </div>
      )}
      <Screen />
    </>
  );
}
