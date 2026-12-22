import type { ButtonHTMLAttributes, ReactNode } from 'react';

export function Button({ quiet, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { quiet?: boolean }) {
  const look = quiet ? 'border border-stone-300 bg-white' : 'bg-stone-900 text-white';
  return <button type="button" {...props} className={`rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${look}`} />;
}

export const Card = ({ children }: { children: ReactNode }) => (
  <section className="mb-4 rounded-lg border border-stone-200 bg-white p-4">{children}</section>
);

/** What just happened, announced to screen readers too. */
export const Notice = ({ text }: { text: string }) =>
  text ? <p role="status" className="mb-4 rounded-md bg-amber-100 px-3 py-2 text-sm">{text}</p> : null;

export const Field = ({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) => (
  <div className="mb-3 text-sm">
    <label className="block">
      <span className="mb-1 block font-medium">{label}</span>
      {children}
    </label>
    {hint && <p className="mt-1 text-stone-500">{hint}</p>}
    {error && <p className="mt-1 text-red-700">{error}</p>}
  </div>
);

export const input = 'w-full rounded-md border border-stone-300 bg-white px-2 py-1.5';
