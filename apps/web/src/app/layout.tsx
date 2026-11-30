import type { Metadata } from "next";
import { Geist_Mono } from "next/font/google";
import "./globals.css";
import { Sidebar } from "@unturf/unfirehose-ui/layout/Sidebar";
import { ThemeProvider } from "@unturf/unfirehose-ui/ThemeProvider";
import { VaultShell } from "./VaultShell";
import { CommandPalette } from "@/components/CommandPalette";
import { VitalsReporter } from "@/components/VitalsReporter";
import { ScrollRestorer } from "@/components/ScrollRestorer";

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "unfirehose",
  description: "unfirehose nextjs logger",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className={`${geistMono.variable} antialiased h-screen flex flex-col lg:flex-row overflow-hidden`}>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-3 focus:py-1.5 focus:rounded focus:bg-[var(--color-surface)] focus:text-[var(--color-foreground)] focus:border focus:border-[var(--color-accent)]"
        >
          Skip to main content
        </a>
        <VaultShell>
          <ThemeProvider />
          <Sidebar />
          <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 min-h-0 overflow-auto p-4 sm:p-6 relative focus:outline-none">
            {children}
          </main>
          <CommandPalette />
        </VaultShell>
        <VitalsReporter />
        <ScrollRestorer />
      </body>
    </html>
  );
}
