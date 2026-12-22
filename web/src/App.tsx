import { useRef } from "react";
import { useMirrorStore } from "./store/useMirrorStore";
import { HudOverlay } from "./ui/HudOverlay";
import { LoginView } from "./ui/LoginView";
import { SettingsDialog } from "./ui/SettingsDialog";

export function App() {
  const status = useMirrorStore((s) => s.status);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  if (status === "disconnected") {
    return <LoginView />;
  }

  return (
    <div className="relative flex h-screen w-screen items-center justify-center overflow-hidden bg-black">
      <HudOverlay />
      <SettingsDialog />
      <canvas
        ref={canvasRef}
        className="max-h-full max-w-full object-contain"
      />
    </div>
  );
}
