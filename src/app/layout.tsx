import type { Metadata, Viewport } from "next";
import "./globals.css";
import "./chat.css";
import "@/components/desk/desk.css";
import "@/components/desk/styles/_current/style.css";
import "@/components/desk/styles/classic/style.css";
import "@/components/desk/styles/classic/colours.css";
import ThemeSync from "@/components/ThemeSync";
import { newLook, THEME_SCRIPT } from "@/lib/look";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  interactiveWidget: "resizes-visual",
  viewportFit: "cover",
  themeColor: "#0a0f1a",
};

export const metadata: Metadata = {
  title: "ClawBox",
  description: "Personal AI Assistant Device",
  manifest: "/manifest.json",
  // themeColor is the viewport export's (above): Next 16 ignores it here and
  // warned on every build ("Unsupported metadata themeColor"). TASK-2517.
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "48x48" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
    ],
    apple: [
      { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "ClawBox",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    // `lang` is the SERVER-RENDERED default only. The UI ships 10 locales and
    // the active one is a client-side choice (pref:ui_language, else
    // navigator.language), so I18nProvider rewrites this attribute after
    // hydration — see useSyncHtmlLang in src/lib/i18n.tsx. Rendering the real
    // locale here instead would make the root layout dynamic for every route,
    // /login and the captive portal included, and risk a hydration mismatch.
    //
    // The look is on from the first byte, in dark; the head's script turns the
    // page light before it is painted (src/lib/theme.ts), which is the change
    // React is told to leave alone.
    <html lang="en" className="scroll-smooth" suppressHydrationWarning {...(newLook && { "data-desk": "classic", "data-desk-theme": "dark", "data-desk-colours": "classic" })}>
      <head>{newLook && <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />}</head>
      <body className="font-body flex flex-col bg-stars bg-nebula relative" style={{ minHeight: '100dvh', height: '100dvh', overflow: 'hidden' }}>
        <ThemeSync />
        {children}
      </body>
    </html>
  );
}
