import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { Toaster } from '@/components/ui/toast';
import './globals.css';

export const metadata: Metadata = { title: { default: 'Kairos', template: '%s · Kairos' }, description: 'Spot exchange' };
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#0b0e11' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen">
        {children}
        <Toaster />
      </body>
    </html>
  );
}
