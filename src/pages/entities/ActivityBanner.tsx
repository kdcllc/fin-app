import { InlineAlert, Spinner } from "../../components";

/** Activity status above the list rows: a quiet spinner while it refreshes, or its error. */
export function ActivityBanner({ loading, error }: { loading: boolean; error: string | null }) {
  if (error !== null) return <InlineAlert tone="error">{error}</InlineAlert>;
  return loading ? <Spinner label="Loading activity…" /> : null;
}
