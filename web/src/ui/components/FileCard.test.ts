import { expect, test } from "bun:test";
import type { VNode } from "preact";
import type { Chat } from "../../app/chat";
import { type FileState, newFileItem } from "../../app/files";
import { t } from "../i18n";
import { FileCard } from "./FileCard";

const nodes = (node: unknown): VNode<Record<string, unknown>>[] => {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (typeof node !== "object" || node === null) return [];
  const vnode = node as VNode<Record<string, unknown>>;
  return [vnode, ...nodes(vnode.props.children)];
};

/** What a button or a link of the card says, without the icon. */
const words = (node: VNode<Record<string, unknown>>): string =>
  [node.props.children]
    .flat(9)
    .filter((c) => typeof c === "string")
    .join("");

test("the control that saves a file says so, before and after the transfer", () => {
  const meta = { id: "1", name: "notes.txt", size: 5, mime: "text/plain", sha256: "" };
  for (const [state, type, label] of [
    ["offered", "button", t("download")],
    ["done", "a", t("save")],
    ["sent", "a", t("save")],
  ] as [FileState, string, string][]) {
    const file = newFileItem(meta, null);
    file.state.value = state;
    file.url.value = "blob:notes";
    const card = FileCard({ chat: {} as Chat, file });
    expect(
      nodes(card)
        .filter((n) => n.type === type)
        .map(words),
      state,
    ).toEqual([label]);
  }
});
