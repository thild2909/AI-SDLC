import { History, Rocket, RotateCcw, Server, ShieldCheck } from 'lucide-react';
import { CapabilityGrid, ModuleHeader, NotConnected, RelatedLinks } from '@/components/module-page';

export const metadata = { title: 'Deployments' };

export default function Deployments() {
  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Deployments" Icon={Rocket}
        subtitle="Releases and environments. A release is the last step of the lifecycle: a human approves, the harness deploys, and memory is updated." />
      <NotConnected><strong>Coming soon.</strong> No release/environment API on the platform yet. Work items in the <em>releasing</em> state are listed under Work Items.</NotConnected>
      <CapabilityGrid title="Planned capabilities" items={[
        { title: 'Release history', detail: 'Every release with the work items, evidence and approvals it contains.', Icon: History },
        { title: 'Environments', detail: 'Dev, staging, production — what version runs where.', Icon: Server },
        { title: 'Release approval', detail: 'Human sign-off with risk summary before production.', Icon: ShieldCheck },
        { title: 'Rollback', detail: 'One-click rollback with the recorded rollback plan.', Icon: RotateCcw },
      ]} />
      <RelatedLinks links={[
        { href: '/work?status=releasing', label: 'Releasing work items', detail: 'Lifecycle state: releasing' },
        { href: '/work?status=rolled_back', label: 'Rolled back', detail: 'Work items that were rolled back' },
      ]} />
    </>
  );
}
