/** Placeholder for pages whose functionality arrives in later milestones. */
import { EmptyState } from "../components";

interface PlaceholderPageProps {
  title: string;
  blurb: string;
}

export function PlaceholderPage({ title, blurb }: PlaceholderPageProps) {
  return (
    <section className="page">
      <h1>{title}</h1>
      <EmptyState title={blurb} description="Coming in a later milestone." />
    </section>
  );
}
