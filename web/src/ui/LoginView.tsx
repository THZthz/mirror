import { type FormEvent, useState } from "react";
import { AlertCircle, ArrowRight, Eye, EyeOff } from "lucide-react";
import { useMirrorStore } from "../store/useMirrorStore";

function MirrorMark() {
  return (
    <svg
      width="40"
      height="40"
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect width="40" height="40" rx="12" fill="#E8F0FE" />
      <rect x="8" y="10" width="16" height="12" rx="2.5" fill="#1A73E8" />
      <rect x="16" y="18" width="16" height="12" rx="2.5" fill="#34A853" />
      <rect x="16" y="18" width="8" height="4" rx="1" fill="#FBBC04" />
      <circle cx="29" cy="13" r="2.2" fill="#EA4335" />
    </svg>
  );
}

export interface LoginViewProps {
  totpRequired?: boolean;
}

export function LoginView({ totpRequired = false }: LoginViewProps) {
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const lastError = useMirrorStore((s) => s.lastError);
  const setStatus = useMirrorStore((s) => s.setStatus);
  const setLastError = useMirrorStore((s) => s.setLastError);
  const transportPreference = useMirrorStore((s) => s.transportPreference);
  const setTransportPreference = useMirrorStore((s) => s.setTransportPreference);
  const setWebrtcEnabled = useMirrorStore((s) => s.setWebrtcEnabled);

  const canSubmit = Boolean(password.trim()) && (!totpRequired || totpCode.length === 6);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit || submitting) return;

    setSubmitting(true);
    setLastError(null);
    setStatus("authenticating");

    try {
      const resp = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(totpRequired ? { password, totp_code: totpCode.trim() } : { password }),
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

      const session = await resp.json().catch(() => null);
      if (typeof session?.webrtcEnabled === "boolean") setWebrtcEnabled(session.webrtcEnabled);
      setPassword("");
      setTotpCode("");
      setStatus("connecting");
    } catch {
      setLastError("Unable to reach Mirror host");
      setStatus("disconnected");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#F0F4F9] px-4 py-8 text-[#1F1F1F]">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-[420px] rounded-[28px] border border-[#DDE3EA] bg-white p-8 sm:p-10"
      >
        <div className="flex flex-col items-start gap-4">
          <MirrorMark />
          <div className="space-y-1">
            <h1 className="text-[26px] leading-8 font-normal tracking-[-0.01em] text-[#1F1F1F]">
              Mirror
            </h1>
            <p className="text-sm text-[#444746]">
              Remote Session
            </p>
          </div>
        </div>

        <div className="mt-8 space-y-5">
          <div className="space-y-1.5">
            <label
              htmlFor="access-password"
              className="block text-xs font-medium tracking-[0.02em] text-[#444746]"
            >
              Access Password
            </label>
            <div className="relative flex items-center">
              <input
                id="access-password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter host password"
                autoFocus
                disabled={submitting}
                className="h-12 w-full rounded-xl border border-[#747775] bg-white pr-11 pl-4 text-sm text-[#1F1F1F] placeholder:text-[#747775] transition-colors outline-none hover:border-[#1F1F1F] focus:border-2 focus:border-[#0B57D0] focus:pl-[15px] disabled:border-[#E1E3E1] disabled:bg-[#F8F9FA] disabled:text-[#747775]"
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-2 inline-flex h-8 w-8 items-center justify-center rounded-full text-[#444746] transition-colors hover:bg-[#F0F4F9] hover:text-[#1F1F1F]"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>

          {totpRequired && (
            <div className="space-y-1.5">
              <label
                htmlFor="totp-code"
                className="block text-xs font-medium tracking-[0.02em] text-[#444746]"
              >
                Authenticator Code
              </label>
              <input
                id="totp-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/[^0-9]/g, ""))}
                placeholder="6-digit code"
                disabled={submitting}
                className="h-12 w-full rounded-xl border border-[#747775] bg-white px-4 text-sm tracking-[0.18em] text-[#1F1F1F] placeholder:tracking-normal placeholder:text-[#747775] transition-colors outline-none hover:border-[#1F1F1F] focus:border-2 focus:border-[#0B57D0] focus:px-[15px] disabled:border-[#E1E3E1] disabled:bg-[#F8F9FA] disabled:text-[#747775]"
              />
            </div>
          )}

          {lastError && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl bg-[#FCE8E6] px-3.5 py-2.5 text-[13px] text-[#B3261E]"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0"
                strokeWidth={2}
                aria-hidden="true"
              />
              <div>
                {lastError}
                {transportPreference === "webrtc" && (
                  <button
                    type="button"
                    className="mt-1 block font-medium underline"
                    onClick={() => setTransportPreference("auto")}
                  >
                    Switch from WebRTC to Auto
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center justify-end pt-2">
            <button
              type="submit"
              disabled={submitting || !canSubmit}
              className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-full bg-[#0B57D0] px-6 text-sm font-medium text-white transition-colors hover:bg-[#0842A0] active:bg-[#062E6F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0B57D0] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-[#E1E3E1] disabled:text-[#747775]"
            >
              <span>{submitting ? "Connecting..." : "Connect"}</span>
              {!submitting && (
                <ArrowRight className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </form>

      <p className="mt-5 text-xs text-[#5F6368]">
        Encrypted remote session
      </p>
    </main>
  );
}
