import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Briefcase | Legal intelligence",
  description: "AI-assisted legal research and case management.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
