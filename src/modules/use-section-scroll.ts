/** Scrolls a section of a module settings page into view when the page is opened with `section`. */
import { useEffect } from "react";
import type { PageParams } from "./types";

export function useSectionScroll(params: PageParams | null, sectionIds: readonly string[]): void {
  const section = params?.section;
  useEffect(() => {
    if (typeof section !== "string" || !sectionIds.includes(section)) return;
    const el = document.getElementById(section);
    // jsdom has no scrollIntoView.
    if (el !== null && typeof el.scrollIntoView === "function") el.scrollIntoView();
    // sectionIds is a module constant per page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, params]);
}
