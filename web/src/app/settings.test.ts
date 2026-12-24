import { beforeEach, describe, expect, mock, test } from "bun:test";

// The sealed store (IndexedDB + WebCrypto) as a map; `secretsWork` switches it off.
const sealed = new Map<string, string>();
let secretsWork = true;
mock.module("./secrets", () => ({
  writeSecret: async (name: string, value: string) => {
    if (!value) {
      sealed.delete(name);
      return true;
    }
    if (!secretsWork) return false;
    sealed.set(name, value);
    return true;
  },
  readSecret: async (name: string) => (secretsWork ? (sealed.get(name) ?? null) : null),
}));

const KEY = "hush.settings.v1";
const store = new Map<string, string>();
let full = false;
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (full) throw new DOMException("quota", "QuotaExceededError");
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;

const turn = { url: "turn:relay.example:3478", username: "me", credential: "s3cret" };
const mod = await import("./settings");
// Saved in clear by an earlier version, as the module read it at load. (Set here: another test
// file may have loaded the module first, without storage.)
store.set(KEY, JSON.stringify({ name: "Ana", turn }));
mod.settings.value = { ...mod.DEFAULT_SETTINGS, name: "Ana", turn };

beforeEach(() => {
  full = false;
  secretsWork = true;
});

describe("settings on a shared origin", () => {
  test("a browser that refuses storage opens the app with the defaults", async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
    try {
      // A second copy of the module, loaded as a page would.
      const fresh = "./settings?refused";
      const copy = (await import(fresh)) as typeof mod;
      expect(copy.settings.value).toEqual(copy.DEFAULT_SETTINGS);
      expect(copy.saveSettings({ name: "Ana" })).toBe(false);
      expect(copy.settings.value.name).toBe("Ana");
    } finally {
      Object.defineProperty(globalThis, "localStorage", before as PropertyDescriptor);
    }
  });

  test("a TURN credential saved in clear moves to the sealed store", async () => {
    expect(mod.settings.value.turn?.credential).toBe("s3cret");
    await mod.loadTurnCredential();
    expect(sealed.get("turn-credential")).toBe("s3cret");
    expect(store.get(KEY)).not.toContain("s3cret");
    expect(JSON.parse(store.get(KEY) ?? "{}").name).toBe("Ana");
    expect(mod.iceServers().at(-1)).toEqual({
      urls: turn.url,
      username: "me",
      credential: "s3cret",
    });
  });

  test("the credential comes back from the sealed store after a reload", async () => {
    mod.settings.value = { ...mod.settings.value, turn: { ...turn, credential: "" } };
    await mod.loadTurnCredential();
    expect(mod.settings.value.turn?.credential).toBe("s3cret");
  });

  test("saving never writes the credential to localStorage", async () => {
    expect(await mod.saveTurn({ ...turn, credential: "other" })).toBe(true);
    expect(store.get(KEY)).not.toContain("other");
    expect(sealed.get("turn-credential")).toBe("other");
  });

  test("a full storage is reported, and the change lasts for the page", async () => {
    full = true;
    expect(mod.saveSettings({ name: "Bea" })).toBe(false);
    expect(mod.settings.value.name).toBe("Bea");
    expect(JSON.parse(store.get(KEY) ?? "{}").name).toBe("Ana");
    full = false;
    secretsWork = false;
    expect(await mod.saveTurn(turn)).toBe(false);
  });
});

describe("two tabs of hush", () => {
  test("a change made in one is not undone by the next change in the other", async () => {
    store.set(KEY, JSON.stringify(mod.DEFAULT_SETTINGS));
    const other = "./settings?other";
    const there = (await import(other)) as typeof mod;
    const here = new EventTarget();
    mod.settings.value = { ...mod.DEFAULT_SETTINGS, turn: { ...turn, credential: "in use" } };
    mod.saveSettings({});
    there.settings.value = mod.readSettings(store.get(KEY) ?? null);
    mod.followOtherTabs(here);

    there.saveSettings({ relayOnly: true });
    here.dispatchEvent(Object.assign(new Event("storage"), { key: KEY }));
    expect(mod.settings.value.relayOnly).toBe(true);
    expect(mod.settings.value.turn?.credential).toBe("in use");
    mod.saveSettings({ name: "Ana" });
    expect(mod.readSettings(store.get(KEY) ?? null)).toMatchObject({
      name: "Ana",
      relayOnly: true,
    });
  });

  /** Two tabs with the same TURN login; `tell` hands `mod` the storage events a browser would. */
  async function sameLogin(name: string) {
    const there = (await import(`./settings?${name}`)) as typeof mod;
    const here = new EventTarget();
    mod.followOtherTabs(here);
    await mod.saveTurn({ ...turn, credential: "old" });
    there.settings.value = mod.settings.value;
    let seen = new Map(store);
    const tell = async () => {
      const keys = [...store.keys()].filter((k) => store.get(k) !== seen.get(k));
      seen = new Map(store);
      for (const key of keys) here.dispatchEvent(Object.assign(new Event("storage"), { key }));
      await Bun.sleep(1);
    };
    return { there, tell };
  }

  test("a new password for the same TURN login reaches the other", async () => {
    const { there, tell } = await sameLogin("password");
    expect(await there.saveTurn({ ...turn, credential: "n3w-pass" })).toBe(true);
    await tell();
    expect(mod.iceServers().at(-1)?.credential).toBe("n3w-pass");
    expect([...store.values()].join()).not.toContain("n3w-pass");

    expect(await there.saveTurn({ ...turn, credential: "" })).toBe(true);
    await tell();
    expect(mod.iceServers().at(-1)?.credential).toBe("");
  });

  test("a password that could not be sealed stays in the tab it was typed in", async () => {
    const { there, tell } = await sameLogin("unsealed");
    secretsWork = false;
    expect(await there.saveTurn({ ...turn, credential: "n3w-pass" })).toBe(false);
    await tell();
    expect(mod.settings.value.turn?.credential).toBe("old");
    expect([...store.values()].join()).not.toContain("n3w-pass");
  });

  test("a tab with the older password does not seal it over the new one", async () => {
    const { there, tell } = await sameLogin("older");
    // Sealed by the other tab, which did not tell yet, or could not.
    sealed.set("turn-credential", "n3w-pass");
    there.saveSettings({ ttl: 60 });
    await tell();
    expect(mod.settings.value.ttl).toBe(60);
    expect(sealed.get("turn-credential")).toBe("n3w-pass");
  });
});

describe("stored settings another page may have written", () => {
  test("a value of the wrong type falls back to its default, the others stay", () => {
    const raw = { name: "Ana", relays: "wss://x", trackers: null, stun: [1], ttl: "30", turn: {} };
    expect(mod.readSettings(JSON.stringify({ ...raw, nostr: false, unknown: 1 }))).toEqual({
      ...mod.DEFAULT_SETTINGS,
      name: "Ana",
      nostr: false,
    });
    for (const broken of [null, "", "null", "[]", "7", "{"])
      expect(mod.readSettings(broken)).toEqual(mod.DEFAULT_SETTINGS);
  });

  test("every valid preference comes back as it was saved", () => {
    const all = { ...mod.DEFAULT_SETTINGS, name: "Ana", relays: [], ttl: 30, turn, torrent: false };
    expect(mod.readSettings(JSON.stringify(all))).toEqual(all);
  });
});
