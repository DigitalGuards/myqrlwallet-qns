import { useSyncExternalStore } from "react";

/** The width at which the dedicated page has its second column (the same break as the styles). */
export const WIDE_HERO_QUERY = "(min-width: 801px)";

function subscribe(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => undefined;
  const query = window.matchMedia(WIDE_HERO_QUERY);
  query.addEventListener("change", onChange);
  return () => {
    query.removeEventListener("change", onChange);
  };
}

function snapshot(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(WIDE_HERO_QUERY).matches;
}

/** True on the dedicated site when the page shows its second column. */
export function useWideHero(dedicated: boolean): boolean {
  const wide = useSyncExternalStore(subscribe, snapshot, () => false);
  return dedicated && wide;
}
