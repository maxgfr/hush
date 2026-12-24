import type { RefObject } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

/**
 * A menu opened by a button: the focus goes to its first item, the arrows move it, and Escape (the
 * focus goes back to the button) or a press elsewhere closes it.
 */
export function useMenu(): {
  open: boolean;
  setOpen(open: boolean): void;
  button: RefObject<HTMLButtonElement | null>;
  box: RefObject<HTMLDivElement | null>;
} {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const items = () => Array.from(box.current?.querySelectorAll("button") ?? []);
    items()[0]?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
        return;
      }
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      const all = items();
      const at = all.indexOf(document.activeElement as HTMLButtonElement);
      if (!step || at < 0) return;
      e.preventDefault();
      all[(at + step + all.length) % all.length]?.focus();
    };
    const press = (e: Event) => {
      const on = e.target as Node;
      if (!box.current?.contains(on) && !button.current?.contains(on)) setOpen(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("pointerdown", press);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("pointerdown", press);
    };
  }, [open]);
  return { open, setOpen, button, box };
}
