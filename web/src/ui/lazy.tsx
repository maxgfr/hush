import type { ComponentType, JSX } from "preact";
import { useEffect, useState } from "preact/hooks";

/** What is off the main path (contacts, settings, rooms) loads on first use. */
export function lazy(
  load: () => Promise<ComponentType>,
  loading: () => JSX.Element = () => <main class="page center" aria-busy="true" />,
): () => JSX.Element {
  let loaded: ComponentType | null = null;
  return function Lazy(): JSX.Element {
    const [C, setC] = useState<ComponentType | null>(() => loaded);
    useEffect(() => {
      if (!C)
        void load().then((c) => {
          loaded = c;
          setC(() => c);
        });
    }, [C]);
    return C ? <C /> : loading();
  };
}
