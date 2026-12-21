import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "x402 API — pay-per-call AI endpoints",
  description:
    "35 x402 pay-per-call API endpoints. USDC per call on Base, Arbitrum One, Polygon or Avalanche. No API key, no signup — HTTP 402 payment per call.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0 }}>{children}</body>
    </html>
  );
}
