import type { Metadata, Viewport } from "next";
import "./globals.css";
import SmoothScroll from "@/components/SmoothScroll";
import Nav from "@/components/Nav";

export const metadata: Metadata = {
  title: "たこやき · Takoyaki",
  description:
    "Takoyaki turns GitHub activity into real-time Discord pings, contribution stats, streak heatmaps, and leaderboards.",
  manifest: "/manifest.webmanifest",
};

export const viewport: Viewport = {
  themeColor: "#981b18",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          // Only the characters Japan Ramen lacks: たこやき © ·
          href="https://fonts.googleapis.com/css2?family=Dela+Gothic+One&display=swap&text=%E3%81%9F%E3%81%93%E3%82%84%E3%81%8D%C2%A9%C2%B7"
          rel="stylesheet"
        />
      </head>
      <body>
        <a className="skip-link" href="#main">Skip to content</a>
        <div className="ambient-bg" aria-hidden="true" />
        <SmoothScroll />
        <Nav />
        {children}
      </body>
    </html>
  );
}
