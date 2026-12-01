import { Boxes, Database, GitCompare, Network, Share2, Workflow } from 'lucide-react';
import { CapabilityGrid, ModuleHeader, NotConnected, RelatedLinks } from '@/components/module-page';

export const metadata = { title: 'Architecture' };

export default function Architecture() {
  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Architecture & Diagrams" Icon={Network}
        subtitle="Where the Architect Agent creates and edits system designs — versioned, diffable, and linked to the real source code." />
      <NotConnected><strong>Coming soon.</strong> The platform has no architecture/diagram API yet. Today, plans (task DAGs) are visible on each work item.</NotConnected>
      <CapabilityGrid title="Planned capabilities" items={[
        { title: 'System & C4 diagrams', detail: 'Context, container and component views generated from specs and code.', Icon: Boxes },
        { title: 'Sequence & data-flow diagrams', detail: 'UML sequence and DFD for critical flows (Mermaid / React Flow).', Icon: Workflow },
        { title: 'ERD & API architecture', detail: 'Entities, relations and API contracts linked to proto/SQL schemas.', Icon: Database },
        { title: 'Before / after comparison', detail: 'Diff architecture versions when a work item changes the design.', Icon: GitCompare },
        { title: 'Code linkage', detail: 'Every component links to its repository paths and owners.', Icon: Share2 },
        { title: 'Technical decisions (ADR)', detail: 'Decisions recorded with context, options and consequences.', Icon: Network },
      ]} />
      <RelatedLinks links={[
        { href: '/work', label: 'Work item plans', detail: 'Plan DAG per work item, with node status' },
        { href: '/memory', label: 'Decision memory', detail: 'Knowledge & memory admin' },
      ]} />
    </>
  );
}
