import Link from 'next/link';
import { Empty, PageHeader } from '@/components/ui';

export default function NotFound() {
  return (
    <>
      <PageHeader title="Not found" />
      <Empty>This page does not exist. <Link href="/">Back to the dashboard</Link></Empty>
    </>
  );
}
