import type { Metadata } from "next";
import { notFound } from "next/navigation";
import DemoStage from "@/components/chat-demo/DemoStage";
import { chatDemoEnabled } from "@/lib/chat-demo/gate";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Chat events: stage", robots: { index: false } };

export default function ChatDemoStagePage() {
  if (!chatDemoEnabled()) notFound();
  return <DemoStage />;
}
