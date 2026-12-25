/**
 * Test default: every sidebar group starts open, so shell tests can click any page link.
 * The real first-run default (Overview and Books open) is covered in tests/shell/sidebar-groups.test.tsx.
 */
import { beforeEach } from "vitest";
import { OPEN_GROUPS_STORAGE_KEY } from "../../src/shell/sidebar-state";

export const ALL_TEST_GROUPS = [
  "Overview",
  "Books",
  "Bills & insurance",
  "Business",
  "Investments",
  "Receipts",
  "Insights",
  "Privacy",
  "Data",
  "Clubs",
];

export function openAllSidebarGroups(): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  window.localStorage.setItem(OPEN_GROUPS_STORAGE_KEY, JSON.stringify(ALL_TEST_GROUPS));
}

beforeEach(() => {
  openAllSidebarGroups();
});
