/** A tab-local route, not an invitation. No chat contents, session keys or
 * passphrases are stored. The invitation/resume capability lives only in
 * sessionStorage, so refreshing the tab can make a fresh authenticated link.
 */
export interface ConversationRoute {
  id: string;
  fragment: string;
  role: "creator" | "joiner";
  group: boolean;
  connected: boolean;
  ttl: number;
  resume?: string;
}

const KEY = "hush.conversation.v1";
const ROUTE = /^chat\.([0-9a-f-]{36})$/;

export function routeId(hash = location.hash): string | undefined {
  return ROUTE.exec(hash.replace(/^#/, ""))?.[1];
}

export function readRoute(): ConversationRoute | null {
  const id = routeId();
  if (!id) return null;
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as ConversationRoute | null;
    if (
      v?.id === id &&
      typeof v.fragment === "string" &&
      (v.role === "creator" || v.role === "joiner") &&
      typeof v.group === "boolean" &&
      typeof v.connected === "boolean" &&
      Number.isFinite(v.ttl) &&
      (v.resume === undefined || typeof v.resume === "string")
    )
      return v;
  } catch {
    // Storage can be blocked. The chat can still be used until the tab reloads.
  }
  return null;
}

export function persistRoute(route: ConversationRoute): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(route));
    history.replaceState(null, "", `${location.pathname}${location.search}#chat.${route.id}`);
  } catch {
    // Do not interrupt the live conversation when storage is unavailable.
  }
}

export function clearRoute(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage may be blocked.
  }
  if (routeId()) history.replaceState(null, "", location.pathname + location.search);
}
