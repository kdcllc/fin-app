/** A help topic in a dialog; related topics open inside it. Safe to nest in another dialog. */
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { ArrowLeft } from "lucide-react";
import { Button, Dialog } from "../components";
import { helpTopic } from "./topics";
import { HelpTopicView } from "./HelpTopicView";
import type { HelpTopicId } from "./types";

export interface HelpTopicDialogProps {
  topic: HelpTopicId;
  onClose: () => void;
  onOpenPage?: (pageId: string) => void;
  isPageAvailable?: (pageId: string) => boolean;
}

/** React bubbles keydown and cancel through portals and ancestors; keep them out of a parent dialog. */
function stop(event: SyntheticEvent) {
  event.stopPropagation();
}

/** `cancel` is a dialog event that React still bubbles; the div type does not list it. */
const CANCEL_GUARD = { onCancel: stop } as Record<string, unknown>;

export function HelpTopicDialog({
  topic,
  onClose,
  onOpenPage,
  isPageAvailable,
}: HelpTopicDialogProps) {
  const [trail, setTrail] = useState<HelpTopicId[]>([topic]);
  const [seenTopic, setSeenTopic] = useState(topic);
  if (topic !== seenTopic) {
    setSeenTopic(topic);
    setTrail([topic]);
  }
  const currentId = trail[trail.length - 1];
  const current = helpTopic(currentId);
  const topicRef = useRef<HTMLDivElement>(null);
  const first = useRef(true);
  // Keyboard and screen-reader users land on the new topic after choosing a related one or going back.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    topicRef.current?.focus();
  }, [currentId]);
  return (
    <div onKeyDown={stop} {...CANCEL_GUARD}>
      <Dialog
        open
        title="Help"
        onClose={onClose}
        className="help-dialog"
        footer={
          <>
            {trail.length > 1 ? (
              <Button
                variant="ghost"
                icon={<ArrowLeft size={16} aria-hidden={true} />}
                onClick={() => setTrail((t) => t.slice(0, -1))}
              >
                Back
              </Button>
            ) : null}
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          </>
        }
      >
        <div ref={topicRef} className="help-dialog__topic" tabIndex={-1}>
          <HelpTopicView
            topic={current}
            headingLevel={3}
            onSelectTopic={(id) => setTrail((t) => [...t, id])}
            onOpenPage={
              onOpenPage
                ? (id) => {
                    onClose();
                    onOpenPage(id);
                  }
                : undefined
            }
            isPageAvailable={isPageAvailable}
          />
        </div>
      </Dialog>
    </div>
  );
}
