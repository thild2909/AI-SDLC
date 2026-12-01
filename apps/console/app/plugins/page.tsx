import { PluginsView } from '@/components/plugins/plugins-view';
import { first, type SearchParams } from '@/lib/params';
import type { PluginTab } from '@/lib/plugins';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Plugins' };

export default async function Plugins({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const t = first((await searchParams).tab);
  const tab: PluginTab = t === 'connectors' || t === 'skills' || t === 'marketplaces' ? t : 'all';
  return <PluginsView initialTab={tab} />;
}
