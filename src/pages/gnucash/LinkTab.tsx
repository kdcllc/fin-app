import { Button, Card, EmptyState, InlineAlert, Spinner, StatusBar, Toast } from "../../components";
import type { StatusBarItem } from "../../components";
import { XML_LINKED_NOTE, probeBlockingMessage } from "./model";
import type { LinkBookState } from "./use-link-book";

export function LinkTab({ link, onChoose }: { link: LinkBookState; onChoose: () => void }) {
  const { bookState, bookPath, probe, accountCount, linkLoading, linkError, linkNotice, probing } =
    link;
  const { clearLinkNotice, clearLinkError } = link;

  const facts: StatusBarItem[] = [];
  if (bookPath !== null && probe?.status === "ok") {
    facts.push(
      { id: "path", label: "Path", value: bookPath },
      { id: "schema", label: "Schema version", value: String(probe.schemaVersion) },
      { id: "accounts", label: "Accounts", value: accountCount ?? "—" },
    );
    if (bookState?.lastImportAt !== null && bookState?.lastImportAt !== undefined) {
      facts.push({ id: "last-import", label: "Last import", value: bookState.lastImportAt });
    }
  }

  return (
    <div className="gnucash-stack">
      <Card
        title="Book"
        actions={
          <Button variant="primary" disabled={linkLoading || probing} onClick={onChoose}>
            {linkLoading ? "Working…" : "Choose / re-link book"}
          </Button>
        }
      >
        <div className="gnucash-stack">
          <p className="gnucash-note">
            Link a GnuCash book. Mapping and import need a sqlite3 book; XML books can use Full
            import.
          </p>
          {bookState === null && linkLoading ? <Spinner label="Loading linked book…" /> : null}
          {linkError !== null && (
            <InlineAlert tone="error" onDismiss={clearLinkError}>
              {linkError}
            </InlineAlert>
          )}
          <Toast message={linkNotice} onDismiss={clearLinkNotice} />
          {probing && <Spinner label="Probing linked book…" />}
          {bookState !== null && bookPath === null && linkError === null && (
            <EmptyState
              title="No GnuCash book linked"
              description="Use Choose / re-link book above to pick a sqlite3 or XML book."
            />
          )}
        </div>
      </Card>

      {facts.length > 0 && (
        <Card title="Linked book">
          <StatusBar items={facts} className="gnucash-facts" />
        </Card>
      )}
      {bookPath !== null && probe !== null && probe.status === "xml" && (
        <Card title="Linked book">
          <div className="gnucash-stack">
            <StatusBar items={[{ id: "path", label: "Path", value: bookPath }]} />
            <InlineAlert tone="info">{XML_LINKED_NOTE}</InlineAlert>
          </div>
        </Card>
      )}
      {bookPath !== null && probe !== null && probe.status !== "ok" && probe.status !== "xml" && (
        <InlineAlert tone="error">{probeBlockingMessage(probe)}</InlineAlert>
      )}
    </div>
  );
}
