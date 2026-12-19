/** Short text on how much of a stored document could be read. */
export function pagesReadText(doc: { page_count: number | null; pages_unread: number }): string {
  if (doc.pages_unread > 0 && doc.page_count === null) return "Text not read";
  if (doc.pages_unread > 0) {
    return `${doc.pages_unread} ${doc.pages_unread === 1 ? "page" : "pages"} not read`;
  }
  if (doc.page_count === null) return "No pages to read";
  return `${doc.page_count} ${doc.page_count === 1 ? "page" : "pages"} read`;
}
