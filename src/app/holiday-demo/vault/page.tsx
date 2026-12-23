import fs from "node:fs";
import type { Metadata } from "next";
import DemoVault from "@/components/holiday-demo/DemoVault";
import path from "@/lib/runtime-path";
import { requireHolidayDemo } from "../enabled";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "ClawBox demo: Vault", robots: { index: false } };

/** The Vault's own page (vault/src/ui), which on a box its service sends, over a pretend vault: what the Vault window of the demo shows. */
export default function HolidayDemoVaultPage() {
  requireHolidayDemo();
  const read = (name: string) => fs.readFileSync(/* turbopackIgnore: true */ path.join(process.cwd(), "vault", "src", "ui", name), "utf-8");
  const html = read("index.html");
  const body = html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>")).replace(/<script[\s\S]*?<\/script>/g, "").replaceAll('src="favicon.png"', 'src="/vault-app.png"');
  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: read("app.css") }} />
      <div style={{ display: "contents" }} dangerouslySetInnerHTML={{ __html: body }} suppressHydrationWarning />
      <DemoVault />
    </>
  );
}
