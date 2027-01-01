import type { Metadata, Viewport } from 'next';
import { IBM_Plex_Sans, Barlow_Condensed, IBM_Plex_Mono } from 'next/font/google';
import './globals.css';

const ibmPlexSans = IBM_Plex_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-ibm-plex-sans',
  display: 'swap',
});

const barlowCondensed = Barlow_Condensed({
  subsets: ['latin'],
  weight: ['600', '700', '800'],
  variable: '--font-barlow-condensed',
  display: 'swap',
});

const ibmPlexMono = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-ibm-plex-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'BOX BOX // Formula 1 Pit-Wall Simulator',
  description:
    'Energy-constrained quasi-static vehicle dynamics simulator with measured OpenF1 qualifying telemetry, 2025 vs 2026 technical regulations, and combinatorial pit stop optimizer.',
  keywords: ['Formula 1', 'Lap Time Simulation', 'OpenF1', 'Pirelli Tyre Model', 'Race Strategy Optimizer', 'BOX BOX'],
};

export const viewport: Viewport = {
  themeColor: '#050507',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`dark ${ibmPlexSans.variable} ${barlowCondensed.variable} ${ibmPlexMono.variable}`}>
      <body className="min-h-screen bg-[#050507] text-[#F8FAFC] antialiased selection:bg-[#FF2800]/30 selection:text-white font-sans">
        {children}
      </body>
    </html>
  );
}
