import { ProfileView } from '@/components/account/profile-view';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Profile' };

export default function Profile() {
  return <ProfileView />;
}
