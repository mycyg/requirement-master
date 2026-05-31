import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Loader2, Mic, Square } from "lucide-react";
import { clientFetch } from "@/lib/tauri";

const DEFAULT_ASR_TIMEOUT_MS = 60_000;

function asrTimeoutMs(): number {
  const value = typeof window === "undefined" ? undefined : Number((window as any).__YQGL_ASR_TIMEOUT_MS__);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_ASR_TIMEOUT_MS;
}

/**
 * Press-and-hold to record; on release POSTs the blob to /api/voice/transcribe
 * (via clientFetch so the Tauri webview reaches the backend with auth) and
 * calls onText(text). WebView2 supports getUserMedia/MediaRecorder; the OS
 * shows a one-time mic permission prompt.
 *
 * recordGenRef is a monotonic press generation: getUserMedia can take seconds
 * (permission prompt), and a rapid press→release→press would otherwise leave
 * the first press's resolving stream as an unstoppable hot mic. Each start()
 * claims a generation; stop()/unmount bump it; a stale resolving start() closes
 * its own stream and bails.
 */
export function VoiceButton({ onText }: { onText: (text: string) => void }) {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const startBusyRef = useRef(false);
  const recordGenRef = useRef(0);
  const aliveRef = useRef(true);
  const transcribeGenRef = useRef(0);
  const transcribeAbortRef = useRef<AbortController | null>(null);

  const start = async () => {
    if (!aliveRef.current) return;
    if (startBusyRef.current || busy || recording || mediaRef.current || streamRef.current) return;
    startBusyRef.current = true;
    setErr(null);
    const myGen = ++recordGenRef.current;
    let stream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("当前环境不支持录音");
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (myGen !== recordGenRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const activeStream = stream;
      const preferredMime = "audio/webm;codecs=opus";
      const canUsePreferredMime =
        typeof MediaRecorder !== "undefined" &&
        typeof MediaRecorder.isTypeSupported === "function" &&
        MediaRecorder.isTypeSupported(preferredMime);
      const options = canUsePreferredMime
        ? { mimeType: preferredMime }
        : undefined;
      const mr = new MediaRecorder(activeStream, options);
      const transcribeGen = ++transcribeGenRef.current;
      chunksRef.current = [];
      mr.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      mr.onstop = async () => {
        startBusyRef.current = false;
        activeStream.getTracks().forEach((t) => t.stop());
        if (streamRef.current === activeStream) streamRef.current = null;
        const isCurrentTranscribe = () => aliveRef.current && transcribeGenRef.current === transcribeGen;
        if (!isCurrentTranscribe()) return;
        const blob = new Blob(chunksRef.current, { type: "audio/webm" });
        const controller = new AbortController();
        transcribeAbortRef.current?.abort();
        transcribeAbortRef.current = controller;
        let timedOut = false;
        const timeout = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, asrTimeoutMs());
        setBusy(true);
        try {
          const fd = new FormData();
          fd.append("audio", blob, "voice.webm");
          const r = await clientFetch("/api/voice/transcribe", { method: "POST", body: fd, signal: controller.signal });
          if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
          const data = await r.json() as { text: string };
          if (isCurrentTranscribe() && data.text) onText(data.text);
        } catch (e: any) {
          if (e?.name === "AbortError" && !timedOut) return;
          if (isCurrentTranscribe()) setErr(timedOut ? "语音服务响应超时，请稍后重试。" : String(e));
        } finally {
          window.clearTimeout(timeout);
          if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null;
          if (isCurrentTranscribe()) setBusy(false);
        }
      };
      mr.start();
      mediaRef.current = mr;
      setRecording(true);
    } catch (e: any) {
      if (streamRef.current === stream) streamRef.current = null;
      stream?.getTracks().forEach((t) => t.stop());
      if (aliveRef.current && myGen === recordGenRef.current) setErr(String(e));
    } finally {
      if (!mediaRef.current) startBusyRef.current = false;
    }
  };

  const stop = () => {
    recordGenRef.current++;
    startBusyRef.current = false;
    if (mediaRef.current) {
      mediaRef.current.stop();
      mediaRef.current = null;
    } else if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setRecording(false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.repeat || busy || recording) return;
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    void start();
  };

  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    stop();
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      recordGenRef.current++;
      transcribeGenRef.current++;
      startBusyRef.current = false;
      transcribeAbortRef.current?.abort();
      transcribeAbortRef.current = null;
      try { mediaRef.current?.stop(); } catch { /* ignore */ }
      mediaRef.current = null;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, []);

  return (
    <div className="inline-flex min-w-0 flex-wrap items-center gap-2">
      <button
        type="button"
        className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-sm text-body-sm transition touch-none ${
          recording ? "bg-error text-white" : "glass-quiet text-ink-soft hover:bg-accent-soft hover:text-ink"
        } ${busy ? "opacity-50" : ""}`}
        disabled={busy}
        aria-pressed={recording}
        title={busy ? "语音转写中" : recording ? "松开停止录音" : "按住或按住空格说话"}
        onPointerDown={start}
        onPointerUp={stop}
        onPointerCancel={stop}
        onPointerLeave={stop}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : recording ? (
          <Square className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Mic className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        {busy ? "转写中…" : recording ? "松手停止" : "按住说话"}
      </button>
      {err && <span className="max-w-[220px] truncate text-caption text-error" title={err}>{err}</span>}
    </div>
  );
}
