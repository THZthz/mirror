import { type FormEvent, useState } from "react";
import { useMirrorStore } from "../store/useMirrorStore";

export function LoginView() {
  const [password, setPassword] = useState("");
  const setStatus = useMirrorStore((s) => s.setStatus);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!password.trim()) return;
    // Phase 1 TODO: POST /api/login and upgrade to binary WSS session
    setStatus("connected");
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm space-y-5 rounded-2xl border border-neutral-800 bg-neutral-900/90 p-6 shadow-2xl"
      >
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-white">Mirror</h1>
          <p className="text-sm text-neutral-400">
            Apple Silicon macOS Remote Desktop
          </p>
        </div>

        <label className="block space-y-2">
          <span className="text-xs font-medium uppercase tracking-wider text-neutral-400">
            Access Password
          </span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter host password"
            autoFocus
            className="w-full rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-white outline-none focus:border-sky-500"
          />
        </label>

        <button
          type="submit"
          className="w-full rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-neutral-950 transition hover:bg-sky-400"
        >
          Connect
        </button>
      </form>
    </main>
  );
}
