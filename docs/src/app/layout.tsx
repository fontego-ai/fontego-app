import type { Metadata } from "next";
import { DM_Mono, Fraunces, Inter } from "next/font/google";
import { Provider } from "@/components/provider";
import { DESCRIPTION, INDEXABLE, NAME, SITE } from "@/lib/site";
import "./global.css";

// The type of the web's identity (the "Taller" set): Fraunces for the name and the titles, Inter for the text, DM Mono
// for code. next/font downloads them at build time and serves them from this site, so no page calls Google.
const inter = Inter({ subsets: ["latin"], variable: "--font-text" });
const fraunces = Fraunces({ subsets: ["latin"], axes: ["SOFT", "WONK", "opsz"], variable: "--font-title" });
const mono = DM_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-code" });

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: { default: NAME, template: `%s · ${NAME}` },
  description: DESCRIPTION,
  icons: "/favicon.svg",
  robots: INDEXABLE ? undefined : { index: false, follow: false },
};

export default function Layout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} ${fraunces.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
