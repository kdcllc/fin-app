/** An Ask citation token as a button that opens the cited statement page. */
import { useContext, useEffect, useState } from "react";
import type { StatementFile } from "../../core";
import { StatementFileViewer } from "./StatementFileViewer";
import { StatementCitationContext } from "./statement-citation-context";

/** A `[statement:<id>#p<n>]` token as a button that opens the cited page; unknown ids are text. */
export function StatementCitation({
  fileId,
  page,
  token,
}: {
  fileId: number;
  page: number;
  token: string;
}) {
  const lookup = useContext(StatementCitationContext);
  const [state, setState] = useState<{ id: number; file: StatementFile | null } | undefined>();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (lookup === null) return;
    let live = true;
    lookup.get(fileId).then(
      (file) => {
        if (live) setState({ id: fileId, file });
      },
      () => {
        if (live) setState({ id: fileId, file: null });
      },
    );
    return () => {
      live = false;
    };
  }, [lookup, fileId]);

  if (lookup === null || state === undefined || state.id !== fileId) return <>{token}</>;
  const file = state.file;
  if (file === null) return <span>(statement not found)</span>;
  return (
    <>
      <button
        type="button"
        className="chat-citation"
        aria-label={`Open ${file.originalName}, page ${page}`}
        onClick={() => setOpen(true)}
      >
        {`${file.originalName}, p. ${page}`}
      </button>
      {open ? (
        <StatementFileViewer
          path={file.archivedPath}
          page={page}
          pageCount={file.pageCount}
          title={file.originalName}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
