'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { api } from '../lib/api';

const PAGES = [['/', 'Approvals'], ['/activity', 'Activity'], ['/ledger', 'Ledger'], ['/mandates', 'Mandates'], ['/passkeys', 'Passkeys']] as const;

export function Nav() {
  const path = usePathname();
  const router = useRouter();
  if (path === '/sign-in') return null;
  const signOut = async () => {
    await api('/v1/signout', { method: 'POST' }).catch(() => {});
    router.replace('/sign-in');
  };
  return (
    <header className="border-b border-stone-200 bg-white">
      <nav className="mx-auto flex max-w-3xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
        <span className="font-semibold">VouchCard</span>
        {PAGES.map(([href, label]) => (
          <Link key={href} href={href} className={path === href ? 'font-medium underline underline-offset-4' : 'text-stone-600'}>
            {label}
          </Link>
        ))}
        <button type="button" onClick={signOut} className="ml-auto text-stone-600">Sign out</button>
      </nav>
    </header>
  );
}
