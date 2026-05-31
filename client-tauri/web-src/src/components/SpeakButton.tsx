import { useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2, Pause, Volume2 } from "lucide-react";
import { useSettings } from "@yqgl/shared";
import { clientFetch } from "@/lib/tauri";

let currentAudio: HTMLAudioElement | null = null;  // module-level: only one plays at a time
let currentAudioUrl: string | null = null;
// Monotonic generation: two SpeakButtons racing their TTS fetches would each
// assign currentAudio after their await resolved, leaving overlapping voices.
// After the fetch we bail if a newer speak() superseded us.
let playGeneration = 0;
const DEFAULT_TTS_TIMEOUT_MS = 60_000;

function ttsTimeoutMs(): number {
  const value = typeof window === "undefined" ? undefined : Number((window as any).__YQGL_TTS_TIMEOUT_MS__);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_TTS_TIMEOUT_MS;
}

function stopCurrent() {
  if (currentAudio) {
    currentAudio.pause();
    currentAudio.currentTime = 0;
    currentAudio = null;
  }
  if (currentAudioUrl) {
    URL.revokeObjectURL(currentAudioUrl);
    currentAudioUrl = null;
  }
}

/**
 * Speak `text` via the server TTS (/api/voice/tts, through clientFetch).
 * Set `autoTriggerKey` to auto-play when it changes AND settings.ttsAutoplay
 * is on (default off, so no surprise audio).
 */
export function SpeakButton({
  text,
  autoTriggerKey,
}: {
  text: string;
  autoTriggerKey?: string;
}) {
  const { settings } = useSettings();
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lastTriggerRef = useRef<string | undefined>(undefined);
  const myAudioRef = useRef<HTMLAudioElement | null>(null);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const localTokenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const speak = async () => {
    if (!text.trim() || !aliveRef.current || busyRef.current) return;
    const localToken = ++localTokenRef.current;
    busyRef.current = true;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ttsTimeoutMs());
    setErr(null);
    setBusy(true);
    const myGen = ++playGeneration;
    stopCurrent();
    setPlaying(false);
    const isCurrent = () => aliveRef.current && localTokenRef.current === localToken && myGen === playGeneration;
    try {
      const r = await clientFetch("/api/voice/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice: settings.ttsVoice }),
        signal: controller.signal,
      });
      if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
      const blob = await r.blob();
      if (!isCurrent()) return;
      const url = URL.createObjectURL(blob);
      stopCurrent();
      const a = new Audio(url);
      currentAudio = a;
      currentAudioUrl = url;
      myAudioRef.current = a;
      a.onended = () => {
        const owned = aliveRef.current && localTokenRef.current === localToken && myAudioRef.current === a;
        URL.revokeObjectURL(url);
        if (currentAudio === a) currentAudio = null;
        if (currentAudioUrl === url) currentAudioUrl = null;
        if (myAudioRef.current === a) myAudioRef.current = null;
        if (owned) setPlaying(false);
      };
      a.onpause = () => {
        if (aliveRef.current && localTokenRef.current === localToken && myAudioRef.current === a) setPlaying(false);
      };
      a.onplay = () => {
        if (aliveRef.current && localTokenRef.current === localToken && myAudioRef.current === a) setPlaying(true);
      };
      await a.play();
    } catch (e: any) {
      if (e?.name === "AbortError" && !timedOut) return;
      if (isCurrent()) {
        setErr(timedOut ? "朗读服务响应超时，请稍后重试。" : String(e));
      }
    } finally {
      window.clearTimeout(timeout);
      if (abortRef.current === controller) abortRef.current = null;
      if (aliveRef.current && localTokenRef.current === localToken) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      localTokenRef.current++;
      busyRef.current = false;
      lastTriggerRef.current = undefined;
      setBusy(false);
      setPlaying(false);
      if (myAudioRef.current && currentAudio === myAudioRef.current) stopCurrent();
    };
  }, []);

  useEffect(() => {
    if (!settings.ttsAutoplay) return;
    if (autoTriggerKey === undefined) return;
    if (lastTriggerRef.current === autoTriggerKey) return;
    lastTriggerRef.current = autoTriggerKey;
    speak();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTriggerKey, settings.ttsAutoplay]);

  const icon = busy
    ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
    : playing
      ? <Pause className="h-3.5 w-3.5" aria-hidden="true" />
      : <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />;

  return (
    <span className="inline-flex items-center gap-1">
      <button
        type="button"
        className="grid h-8 w-8 place-items-center rounded-sm glass-quiet text-ink-soft hover:bg-accent-soft hover:text-ink transition disabled:opacity-50"
        title={`朗读（${settings.ttsVoice}）`}
        aria-label={playing ? "停止朗读" : "朗读"}
        disabled={busy}
        onClick={playing ? stopCurrent : speak}
      >
        {icon}
      </button>
      {err && <AlertCircle className="h-3.5 w-3.5 text-error" aria-label={err} />}
    </span>
  );
}
