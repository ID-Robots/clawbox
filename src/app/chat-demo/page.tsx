import type { Metadata } from "next";
import { notFound } from "next/navigation";
import ChatDemo from "@/components/chat-demo/ChatDemo";
import { chatDemoEnabled } from "@/lib/chat-demo/gate";

// The switch is the running server's, not the build's.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Chat events", robots: { index: false } };

export default function ChatDemoPage() {
  if (!chatDemoEnabled()) notFound();
  return <ChatDemo />;
}
