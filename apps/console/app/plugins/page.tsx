import { PluginsView } from '@/components/plugins/plugins-view';
import { first, type SearchParams } from '@/lib/params';
import { CATEGORY_BY_ID, type CategoryId } from '@/lib/plugin-directory';
import type { PluginTab } from '@/lib/plugins';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Plugins' };

export default async function Plugins({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const t = first(sp.tab);
  const c = first(sp.category);
  const tab: PluginTab = t === 'connectors' || t === 'skills' || t === 'marketplaces' ? t : 'all';
  const category = c && CATEGORY_BY_ID.has(c as CategoryId) ? c as CategoryId : null;
  return <PluginsView initialTab={tab} initialCategory={category} />;
}
