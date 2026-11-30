import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./shell.css";
import "./account.css";
import "./event-loading.css";
import "./search-motion.css";
import "./sheet.css";
import "./catalog-filters.css";
import "./checkout.css";

export const metadata: Metadata = {
  title: "EPS",
  referrer: "no-referrer",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="ro">
      <body>{children}</body>
    </html>
  );
}
