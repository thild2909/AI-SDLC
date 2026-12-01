import { FileDiff, GitPullRequest, Link2, MessageSquareCode, ShieldCheck, Sparkles } from 'lucide-react';
import { CapabilityGrid, ModuleHeader, NotConnected, RelatedLinks } from '@/components/module-page';

export const metadata = { title: 'Code & Reviews' };

export default function Reviews() {
  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Code & Reviews" Icon={GitPullRequest}
        subtitle="Code changes, pull requests and reviews — each linked back to the requirement it implements: Requirement → Implementation → PR → Tests → Evidence → Approval." />
      <NotConnected><strong>Coming soon.</strong> No pull-request/diff API on the platform yet. Approval packages (diff reference, evidence, rollback plan) are reviewed in the inbox today.</NotConnected>
      <CapabilityGrid title="Planned capabilities" items={[
        { title: 'Diff viewer', detail: 'Side-by-side diff (Monaco) with AI and human comments.', Icon: FileDiff },
        { title: 'AI review suggestions', detail: 'Code Review Agent findings with one-click apply or reject.', Icon: Sparkles },
        { title: 'Review threads', detail: 'Inline discussion between humans and agents.', Icon: MessageSquareCode },
        { title: 'Requirement traceability', detail: 'Each PR shows the acceptance criteria and evidence it covers.', Icon: Link2 },
        { title: 'Security evidence', detail: 'Security Agent scan results attached to the change.', Icon: ShieldCheck },
      ]} />
      <RelatedLinks links={[
        { href: '/inbox?kind=approval', label: 'Approval packages', detail: 'Diff ref, evidence, rollback plan, 2-person rule' },
        { href: '/evidence', label: 'Traceability', detail: 'AC × proof-level matrix per task' },
      ]} />
    </>
  );
}
