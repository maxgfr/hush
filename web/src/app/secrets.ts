/**
 * Small secrets kept outside the vault (today: the TURN server's credential),
 * in llm-connect's sealedStore: PQBox under a random IndexedDB key,
 * both in IndexedDB (`hush-sealed`, apart from the vault's database so erasing
 * the vault keeps them), a fresh IV on every write and the name bound to the
 * record. The point is the key the browser will not hand out, which the core
 * (pqbox) cannot provide: a dump of the origin's storage only yields opaque
 * bytes. A script of another `maxgfr.github.io` site could still ask the
 * browser to decrypt, which is why the UI asks for a login made for this relay
 * only. This is the one place the web app encrypts outside the core.
 *
 * Every access is guarded: without IndexedDB or WebCrypto, nothing is kept.
 */
import { sealedStore } from "llm-connect/sealed-store";

const sealed = sealedStore({ dbName: "hush-sealed" });

/** Stores `value` under `name` (empty: forgets it). False if it could not be kept. */
export async function writeSecret(name: string, value: string): Promise<boolean> {
  if (!value) {
    // Nothing to keep: a sealed copy left behind (no storage) is never read without a TURN server.
    await sealed.delete(name);
    return true;
  }
  return sealed.set(name, value);
}

/** The secret stored under `name`, or null (none, unreadable, or no storage). */
export async function readSecret(name: string): Promise<string | null> {
  return sealed.get(name);
}
