import { type FormEvent, useState } from "react";
import { useMirrorStore } from "../store/useMirrorStore";

export function LoginView() {
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const lastError = useMirrorStore((s) => s.lastError);
  const setStatus = useMirrorStore((s) => s.setStatus);
  const setLastError = useMirrorStore((s) => s.setLastError);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!password.trim() || submitting) return;

    setSubmitting(true);
    setLastError(null);
    setStatus("authenticating");

    try {
      const resp = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password }),
      });

      if (!resp.ok) {
        let message = "Authentication failed";
        try {
          const body = (await resp.json()) as { error?: string };
          if (body.error) message = body.error;
        } catch {
          // Use fallback message if body is not JSON.
        }
        setLastError(message);
        setStatus("disconnected");
        return;
      }

      setPassword("");
      setStatus("connecting");
    } catch {
      setLastError("Unable to reach Mirror host");
      setStatus("disconnected");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <form
        onSubmit={(e) => void handleSubmit(e)}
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
            disabled={submitting}
            className="w-full rounded-lg border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-white outline-none focus:border-sky-500 disabled:opacity-60"
          />
        </label>

        {lastError && (
          <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {lastError}
          </p>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-neutral-950 transition hover:bg-sky-400 disabled:opacity-60"
        >
          {submitting ? "Connecting..." : "Connect"}
        </button>
      </form>
    </main>
  );
}
