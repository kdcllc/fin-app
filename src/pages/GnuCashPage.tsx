import { useState } from "react";
import type { Database, Repositories } from "../core";
import { PageHeader, TabPanel, Tabs } from "../components";
import { HelpLink } from "../help";
import { FullImportTab } from "./gnucash/FullImportTab";
import { ImportTab } from "./gnucash/ImportTab";
import { LinkTab } from "./gnucash/LinkTab";
import { MappingTab } from "./gnucash/MappingTab";
import { TABS, isTabBlocked, tabBlockingReason, type GnuCashTab } from "./gnucash/model";
import { useFullImport } from "./gnucash/use-full-import";
import { useGnuCashImport } from "./gnucash/use-import";
import { useLinkBook } from "./gnucash/use-link-book";
import { useMapping } from "./gnucash/use-mapping";

export interface GnuCashPageProps {
  db: Database;
  repos: Repositories;
  pickBookPath?: () => Promise<string | null>;
}

const ID_PREFIX = "gnucash";

export function GnuCashPage({ db, repos, pickBookPath }: GnuCashPageProps) {
  const [tab, setTab] = useState<GnuCashTab>("link");
  const link = useLinkBook(pickBookPath);
  const { bookPath, probe, probing } = link;
  const imp = useGnuCashImport({
    db,
    repos,
    bookPath,
    bookState: link.bookState,
    setBookState: link.setBookState,
  });
  const mapping = useMapping({
    repos,
    bookPath,
    probeOk: probe?.status === "ok",
    setGnucashAccounts: link.setGnucashAccounts,
    setPayees: imp.setPayees,
  });
  const full = useFullImport(repos, bookPath);

  const blocked = isTabBlocked(tab, bookPath, probe, probing);
  const blockingReason = tabBlockingReason(bookPath, probe, probing);

  /** The one way to change tab: leaving a tab clears the message it showed. */
  function switchTab(nextTab: GnuCashTab) {
    if (nextTab !== tab) {
      if (tab === "link") link.clearLinkNotice();
      else if (tab === "import") imp.clearImportStatus();
      else if (tab === "full-import") full.clearFullResult();
    }
    setTab(nextTab);
    if (nextTab === "mapping" && !isTabBlocked(nextTab, bookPath, probe, probing)) {
      void mapping.loadMappingData();
    }
  }

  async function handleChooseBook() {
    if (await link.chooseBook()) full.resetFullImport();
  }

  function handleRelink() {
    switchTab("link");
    void handleChooseBook();
  }

  return (
    <section className="page gnucash-page">
      <PageHeader
        title="GnuCash"
        subtitle="Link your GnuCash book, map accounts, and import."
        actions={<HelpLink topic="import-gnucash" />}
      />
      <Tabs
        aria-label="GnuCash sections"
        idPrefix={ID_PREFIX}
        tabs={TABS}
        selectedId={tab}
        onSelect={(id) => switchTab(id as GnuCashTab)}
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
      <TabPanel idPrefix={ID_PREFIX} id="import" selected={tab === "import"}>
        <ImportTab
          imp={imp}
          gnucashAccounts={link.gnucashAccounts}
          blocked={blocked}
          blockingReason={blockingReason}
          onRelink={handleRelink}
        />
      </TabPanel>
      <TabPanel idPrefix={ID_PREFIX} id="full-import" selected={tab === "full-import"}>
        <FullImportTab full={full} bookPath={bookPath} onOpenLink={() => switchTab("link")} />
      </TabPanel>
    </section>
  );
}
