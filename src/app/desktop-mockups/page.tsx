import Studio from "@/components/desk-mockup/Studio";
import { requireDesktopMockups } from "./enabled";

// Read per request: the flag is the server's, not the build's.
export const dynamic = "force-dynamic";

export default function DesktopMockupsPage() {
  requireDesktopMockups();
  return <Studio />;
}
