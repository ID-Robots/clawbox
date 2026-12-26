/** The App Launcher's sign: ClawBox's own claw, in the colour of the text around it. */
export default function LauncherIcon({ size, className }: { size: number; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size} className={className} aria-hidden="true"
      fill="currentColor" stroke="currentColor" strokeWidth={0.6} strokeLinejoin="round"
    >
      <path d="M13.4 1.1C6.6 1.2 1.9 5.9 2.1 12C2.3 16.2 5.4 19 9.6 19C12.6 19 15.4 17.9 17.5 16.1L11.6 12.6C8.8 9.4 9.4 4.4 13.4 1.1Z" />
      <path d="M19.2 3.8C18.9 7 17.2 9.7 14.2 11.6L18.9 14.4C20.5 12.6 21.4 10.4 21.3 8.2C21.2 6.5 20.4 5 19.2 3.8Z" />
      <path d="M12.6 20.7C15 20.3 17.1 19.3 18.8 17.8L22 21.1C19.9 22.8 17.2 23.4 14.4 23.2Z" />
    </svg>
  );
}
