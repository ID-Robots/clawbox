import ShellMock from "@/components/desk-mockup/ShellMock";
import { requireDesktopMockups } from "../enabled";

export const dynamic = "force-dynamic";

export default function DesktopMockupShellPage() {
  requireDesktopMockups();
  return <ShellMock />;
}
