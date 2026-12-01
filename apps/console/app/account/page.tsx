import { UserRound } from 'lucide-react';
import { AccountView } from '@/components/account/account-view';
import { ModuleHeader } from '@/components/module-page';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'My account' };

export default async function Account({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  return (
    <>
      <ModuleHeader layer="Account" title="My account" Icon={UserRound} subtitle="Your profile, roles, password and signed-in sessions." />
      <AccountView justReset={first(sp.reset) === '1'} />
    </>
  );
}
