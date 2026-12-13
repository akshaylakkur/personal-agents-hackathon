import "./globals.css";
import type { Metadata, Viewport } from "next";

export const metadata: Metadata = { title: "Groundwork", description: "A job-hunting agent that can't lie for you or act past your rules." };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#101b26" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=Instrument+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
      </head>
      <body>{children}</body>
    </html>
  );
}
