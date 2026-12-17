/** A quiet button that opens a help topic in a dialog. */
import { useState } from "react";
import { CircleHelp } from "lucide-react";
import { Button } from "../components";
import { helpTopic } from "./topics";
import { HelpTopicDialog } from "./HelpTopicDialog";
import type { HelpTopicId } from "./types";

export interface HelpLinkProps {
  topic: HelpTopicId;
  label?: string;
  onOpenPage?: (pageId: string) => void;
  isPageAvailable?: (pageId: string) => boolean;
}

export function HelpLink({ topic, label, onOpenPage, isPageAvailable }: HelpLinkProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="help-link"
        icon={<CircleHelp size={16} aria-hidden={true} />}
        aria-label={label === undefined ? `Help: ${helpTopic(topic).title}` : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {label ?? "Help"}
      </Button>
      {open ? (
        <HelpTopicDialog
          topic={topic}
          onClose={() => setOpen(false)}
          onOpenPage={onOpenPage}
          isPageAvailable={isPageAvailable}
        />
      ) : null}
    </>
  );
}
