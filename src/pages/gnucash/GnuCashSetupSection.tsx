import { useCallback, useState } from "react";
import type { Repositories } from "../../core";
import { Card, ConfirmDialog, TabPanel, Tabs } from "../../components";
import { HelpLink } from "../../help";
import { LinkTab } from "./LinkTab";
import { MappingTab } from "./MappingTab";
import { PushTab } from "./PushTab";
import { BOOK_CHANGE_WARNING, TABS, isTabBlocked, tabBlockingReason } from "./model";
import { useLinkBook } from "./use-link-book";
import { useMapping } from "./use-mapping";
import { usePush } from "./use-push";

export interface GnuCashSetupSectionProps {
  repos: Repositories;
  pickBookPath?: () => Promise<string | null>;
}

type SetupTab = "link" | "mapping" | "push";

const ID_PREFIX = "gnucash-setup";
const ALL_SETUP_TABS = TABS.filter(
  (tab) => tab.id === "link" || tab.id === "mapping" || tab.id === "push",
);

/** Mapping loads payees for the import review; the setup section has no review to hand them to. */
function ignorePayees(): void {}

/**
 * One-time GnuCash setup shown in Settings: link a book and map accounts. Importing from the
 * book happens on the Import page (`GnuCashImportPanel`).
 */
export function GnuCashSetupSection({ repos, pickBookPath }: GnuCashSetupSectionProps) {
  const [tab, setTab] = useState<SetupTab>("link");
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const link = useLinkBook(pickBookPath);
  const { bookPath, probe, probing } = link;
  const mapping = useMapping({
    repos,
    bookPath,
    probeOk: probe?.status === "ok",
    setGnucashAccounts: link.setGnucashAccounts,
    setPayees: ignorePayees,
  });

  const { linkBook, clearLinkNotice } = link;
  const refreshAfterPush = useCallback(async () => {
    if (bookPath === null) return;
    await linkBook(bookPath);
    clearLinkNotice();
  }, [bookPath, linkBook, clearLinkNotice]);
  const push = usePush({ repos, bookPath, onPushed: refreshAfterPush });

  /** Push is offered once a book is linked. */
  const setupTabs =
    bookPath === null ? ALL_SETUP_TABS.filter((t) => t.id !== "push") : ALL_SETUP_TABS;
  const blocked = isTabBlocked(tab, bookPath, probe, probing);
  const blockingReason = tabBlockingReason(bookPath, probe, probing);

  /** The one way to change tab: leaving Link book clears the message it showed. */
  function switchTab(nextTab: SetupTab) {
    if (nextTab !== tab && tab === "link") link.clearLinkNotice();
    setTab(nextTab);
    if (nextTab === "mapping" && !isTabBlocked(nextTab, bookPath, probe, probing)) {
      void mapping.loadMappingData();
    }
  }

  /** A different book than the linked one is linked only after the user confirms. */
  async function handleChooseBook() {
    const chosenPath = await link.pickBook();
    if (chosenPath === null) return;
    if (bookPath !== null && chosenPath !== bookPath) {
      setPendingPath(chosenPath);
      return;
    }
    await link.linkBook(chosenPath);
  }

  function handleConfirmBookChange() {
    const chosenPath = pendingPath;
    setPendingPath(null);
    if (chosenPath !== null) void link.linkBook(chosenPath);
  }

  function handleRelink() {
    switchTab("link");
    void handleChooseBook();
  }

  return (
    <div className="gnucash-setup">
      <Card title="GnuCash book" actions={<HelpLink topic="import-gnucash" />}>
        <p className="gnucash-note">
          Link your GnuCash book and map its accounts. Import from it on the Import page.
        </p>
      </Card>
      <Tabs
        aria-label="GnuCash setup"
        idPrefix={ID_PREFIX}
        tabs={setupTabs}
        selectedId={tab}
        onSelect={(id) => switchTab(id as SetupTab)}
      />
      <TabPanel idPrefix={ID_PREFIX} id="link" selected={tab === "link"}>
        <LinkTab link={link} onChoose={() => void handleChooseBook()} />
      </TabPanel>
      <TabPanel idPrefix={ID_PREFIX} id="mapping" selected={tab === "mapping"}>
        <MappingTab
          mapping={mapping}
          gnucashAccounts={link.gnucashAccounts}
          blocked={blocked}
          blockingReason={blockingReason}
          onRelink={handleRelink}
        />
      </TabPanel>
      <TabPanel idPrefix={ID_PREFIX} id="push" selected={tab === "push"}>
        <PushTab
          push={push}
          bookLinked={bookPath !== null}
          isXml={probe?.status === "xml"}
          probe={probe}
          bookOk={probe?.status === "ok" && !probing}
        />
      </TabPanel>
      <ConfirmDialog
        open={pendingPath !== null}
        title="Use a different GnuCash book?"
        message={BOOK_CHANGE_WARNING}
        confirmLabel="Use this book"
        cancelLabel="Cancel"
        onConfirm={handleConfirmBookChange}
        onCancel={() => setPendingPath(null)}
      />
    </div>
  );
}
