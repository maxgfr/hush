import { beforeAll, expect, test } from "bun:test";
import { MemoryBus } from "../../test/memory-transport";
import { hush, Kind, loadCore } from "../core/wasm";
import { DEFAULT_SIGNAL_CONFIG } from "../signal/mux";
import { Rendezvous } from "./rendezvous";

beforeAll(async () => {
  await loadCore();
});

test("changing the relays moves whoever is listening to the new ones", async () => {
  const buses = { "wss://old": new MemoryBus(), "wss://new": new MemoryBus() };
  const on = (relay: keyof typeof buses) => ({
    ...DEFAULT_SIGNAL_CONFIG,
    nostr: { enabled: true, relays: [relay as string] },
  });
  const options = (relay: keyof typeof buses): ConstructorParameters<typeof Rendezvous>[0] => ({
    config: on(relay),
    factory: (name, cfg, ...rest) =>
      buses[cfg.nostr.relays[0] as keyof typeof buses].factory()(name, cfg, ...rest),
  });
  const alice = new Rendezvous(options("wss://old"));
  const bob = new Rendezvous(options("wss://new"));
  const link = hush().linkNew(false, 10, false, Date.now());
  const channel = () => new (hush().LinkSecrets)(link, undefined).channel();
  const heard: string[] = [];
  alice.listen(channel(), (env) => heard.push(new TextDecoder().decode(env.body)));
  const theirs = channel();
  const say = async (text: string) => {
    bob.send(theirs, Kind.HERE, new TextEncoder().encode(text));
    await new Promise((r) => setTimeout(r, 30));
  };
  await say("before");
  alice.reconfigure(on("wss://new"));
  expect(buses["wss://old"].members.size).toBe(0);
  await say("after");
  expect(heard).toEqual(["after"]);
  alice.close();
  bob.close();
});
