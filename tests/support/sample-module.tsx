/**
 * A fictional second module ("Clubs") for the cross-module flow tests. It fills every slot of the
 * module contract (page, card, settings section, register action, assistant) and has no
 * relation to Business or to any real organization.
 */
import { Users } from "lucide-react";
import { ToolbarButton } from "../../src/components";
import type { AgentTool } from "../../src/core";
import type {
  AppModule,
  ModuleActionCardProps,
  ModulePageProps,
  ModuleSlotProps,
  RegisterActionProps,
} from "../../src/modules/types";

export const CLUBS_TOOL_PREFIX = "clubs_";
export const CLUBS_TOOL_NAME = "clubs_list_members";
export const CLUBS_PROMPT = "CLUBS-PROMPT: you can list club members.";
export const CLUBS_HINT = "Ask about club members, for example “Who joined the chess club?”.";

/** Switches a test flips to change what the sample module reports. */
export interface ClubsControl {
  /** What the install probe (`hasData`) answers. */
  active: boolean;
  /** When true, the install probe rejects instead. */
  failing: boolean;
  /** Number of install probe calls made so far. */
  checks: number;
}

export interface ClubsOptions {
  /**
   * When set, the dashboard card shows a link that opens this invoice in the invoices page. Read
   * each time the card renders, so a test can set it after the invoice exists.
   */
  invoiceId?: number | null;
}

function ClubsRosterPage({ params }: ModulePageProps) {
  const club = typeof params?.club === "string" ? params.club : null;
  return (
    <section className="page">
      <h1>Clubs roster</h1>
      <p>{club === null ? "No club selected" : `Club: ${club}`}</p>
    </section>
  );
}

function makeClubsCard(options: ClubsOptions) {
  return function ClubsCard({ onOpenPage }: ModuleSlotProps) {
    const invoiceId = options.invoiceId ?? null;
    return (
      <section aria-label="Clubs overview">
        <h2>Clubs overview</h2>
        <button type="button" onClick={() => onOpenPage?.("clubs-roster", { club: "Chess" })}>
          Open Chess club roster
        </button>
        {invoiceId !== null && (
          <button type="button" onClick={() => onOpenPage?.("invoices", { invoiceId })}>
            Open club dues invoice
          </button>
        )}
      </section>
    );
  };
}

function ClubsSettings() {
  return <p>Clubs settings body</p>;
}

function TagClubAction({ transactionId }: RegisterActionProps) {
  return <ToolbarButton label="Tag club" disabled={transactionId === null} onClick={() => {}} />;
}

function ClubsActionCard({ call }: ModuleActionCardProps) {
  return <div>Clubs action {call.name}</div>;
}

function clubsTools(): AgentTool[] {
  return [
    {
      spec: {
        name: CLUBS_TOOL_NAME,
        description: "List the members of a club.",
        parameters: { type: "object", properties: {} },
      },
      run: async () => ({
        ok: true,
        data: { members: [] },
        truncated: false,
        nextCursor: null,
        provenance: { transactionIds: [], splitIds: [], provenanceTruncated: false, query: {} },
      }),
    },
  ];
}

/** Builds the sample module plus the control object that drives its activity check. */
export function createClubsModule(options: ClubsOptions = {}): {
  module: AppModule;
  control: ClubsControl;
} {
  const control: ClubsControl = { active: true, failing: false, checks: 0 };
  const module: AppModule = {
    id: "clubs",
    navGroup: { label: "Clubs", after: "Insights" },
    pages: [{ id: "clubs-roster", label: "Clubs roster", icon: Users, component: ClubsRosterPage }],
    install: {
      name: "Clubs",
      description: "A sample module.",
      hasData: async () => {
        control.checks += 1;
        if (control.failing) throw new Error("clubs check failed");
        return control.active;
      },
    },
    dashboardCards: [{ id: "clubs-overview", component: makeClubsCard(options) }],
    settingsSections: [{ id: "settings-clubs", label: "Clubs", component: ClubsSettings }],
    registerActions: [{ id: "tag-club", component: TagClubAction }],
    assistant: {
      toolPrefix: CLUBS_TOOL_PREFIX,
      prompt: CLUBS_PROMPT,
      exampleHint: CLUBS_HINT,
      createTools: clubsTools,
      isAvailable: async () => true,
      isAction: () => false,
      historyLine: () => null,
      ActionCard: ClubsActionCard,
    },
  };
  return { module, control };
}
