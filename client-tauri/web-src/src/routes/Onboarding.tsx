import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CheckCircle2, Check, FolderOpen, ServerCog, Sparkles, UserRound, XCircle } from "lucide-react";
import { Button, Card, Input, Stepper, toast } from "@yqgl/shared";
import { invoke, resetClientTokenCache } from "@/lib/tauri";

const STEPS = [
  { key: "server", label: "服务地址" },
  { key: "me", label: "我是谁" },
  { key: "fs", label: "文件放哪" },
  { key: "done", label: "完成" },
];

function endpointKey(ip: string, port: string) {
  return `${ip.trim()}:${port.trim()}`;
}

function driveRootFor(syncRoot: string): string {
  const trimmed = syncRoot.replace(/[\\/]+$/, "");
  return trimmed.includes("\\") ? `${trimmed}\\项目网盘` : `${trimmed}/项目网盘`;
}

type OnboardingProps = {
  onComplete?: () => Promise<void> | void;
};

export function Onboarding({ onComplete }: OnboardingProps) {
  const nav = useNavigate();
  const [step, setStep] = useState(0);
  // Leave IP blank — the prod LAN address changes; a stale hardcoded
  // default sent users to a dead server. The Input's placeholder gives
  // an example; the get_config useEffect below pre-fills if available.
  const [ip, setIp] = useState("");
  const [port, setPort] = useState("8080");
  const [serverOk, setServerOk] = useState<boolean | null>(null);
  const [testedEndpoint, setTestedEndpoint] = useState<string | null>(null);
  const [nickname, setNickname] = useState("");
  const [adminSecret, setAdminSecret] = useState("");
  const [syncRoot, setSyncRoot] = useState("D:\\工作需求");
  const [driveMode, setDriveMode] = useState<"off" | "download">("download");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const stepRef = useRef(0);
  const stepActionTokenRef = useRef(0);
  const endpointTokenRef = useRef(0);

  const currentEndpoint = endpointKey(ip, port);
  const serverVerified = serverOk === true && testedEndpoint === currentEndpoint;

  const moveToStep = (nextStep: number) => {
    stepActionTokenRef.current++;
    stepRef.current = nextStep;
    setStep(nextStep);
  };

  const invalidateEndpoint = () => {
    endpointTokenRef.current++;
    setServerOk(null);
    setTestedEndpoint(null);
  };

  const isCurrentStepAction = (token: number, expectedStep: number) =>
    mountedRef.current && stepActionTokenRef.current === token && stepRef.current === expectedStep;

  // Pre-fill fields from any pre-existing config so the user doesn't have to retype.
  useEffect(() => {
    mountedRef.current = true;
    invoke<any>("get_config").then((cfg) => {
      if (!mountedRef.current) return;
      if (cfg?.server_ip) setIp(cfg.server_ip);
      if (cfg?.server_port) setPort(String(cfg.server_port));
      if (cfg?.nickname) setNickname(cfg.nickname);
      if (cfg?.sync_root) setSyncRoot(cfg.sync_root);
      if (cfg?.drive_sync_mode === "off" || cfg?.drive_sync_mode === "download") {
        setDriveMode(cfg.drive_sync_mode);
      }
    }).catch(() => { /* ignore — fresh install */ });
    return () => {
      mountedRef.current = false;
      busyRef.current = false;
    };
  }, []);

  const testServer = async () => {
    if (busyRef.current) return;
    const serverIp = ip.trim();
    const serverPort = port.trim();
    const testedKey = endpointKey(serverIp, serverPort);
    const portNum = Number(serverPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      toast({ title: "端口必须是 1–65535 的整数", tone: "error" });
      return;
    }
    const token = ++endpointTokenRef.current;
    busyRef.current = true;
    setBusy(true);
    try {
      await invoke("set_config", { patch: { server_ip: serverIp, server_port: portNum } });
      // Invalidate clientFetch's cached baseUrl so any subsequent
      // direct-API call (and the test_server below uses the live config
      // via the Rust side, but future steps don't) sees the new server.
      resetClientTokenCache();
      const r = await invoke<{ ok: boolean; status: number }>("test_server");
      if (!mountedRef.current || endpointTokenRef.current !== token) return;
      setServerOk(r.ok);
      setTestedEndpoint(r.ok ? testedKey : null);
      if (r.ok) toast({ title: `已连接 ${serverIp}:${serverPort}`, tone: "success" });
      else toast({ title: `连接失败 (HTTP ${r.status})`, tone: "error" });
    } catch (e: any) {
      if (mountedRef.current && endpointTokenRef.current === token) {
        setServerOk(false);
        setTestedEndpoint(null);
        toast({ title: "连接失败", description: String(e), tone: "error" });
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const identifyAndRegister = async () => {
    if (busyRef.current) return;
    const token = ++stepActionTokenRef.current;
    stepRef.current = 1;
    busyRef.current = true;
    setBusy(true);
    try {
      const id = await invoke<{ id: string; nickname: string }>("identify", { nickname: nickname.trim(), adminSecret: adminSecret.trim() || null });
      await invoke("set_config", { patch: { nickname: id.nickname, cookie_token: "session" } });
      await invoke("register_device", { deviceName: window.navigator.platform });
      // register_device writes a fresh client_token via Rust set_config;
      // invalidate the cache so subsequent clientFetch calls pick it up
      // instead of using a stale (empty) cached token.
      resetClientTokenCache();
      if (!isCurrentStepAction(token, 1)) return;
      setNickname(id.nickname);
      toast({ title: `欢迎，${id.nickname}`, tone: "success" });
      moveToStep(2);
    } catch (e: any) {
      if (isCurrentStepAction(token, 1)) toast({ title: "登录失败", description: String(e), tone: "error" });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const finalize = async () => {
    if (busyRef.current) return;
    const nextSyncRoot = syncRoot.trim();
    if (!nextSyncRoot) {
      toast({ title: "请先填写本地工作目录", tone: "error" });
      return;
    }
    const token = ++stepActionTokenRef.current;
    stepRef.current = 2;
    busyRef.current = true;
    setBusy(true);
    try {
      await invoke("set_config", { patch: {
        sync_root: nextSyncRoot,
        drive_sync_root: driveRootFor(nextSyncRoot),
        drive_sync_mode: driveMode,
        drive_sync_enabled: driveMode !== "off",
      }});
      if (isCurrentStepAction(token, 2)) {
        setSyncRoot(nextSyncRoot);
        moveToStep(3);
      }
    } catch (e: any) {
      // Previous code silently advanced to "全部就绪" even if set_config
      // failed — user landed on Hub with broken config and every IPC 401'd.
      if (isCurrentStepAction(token, 2)) toast({ title: "保存失败", description: String(e), tone: "error" });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const openMainWindow = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      resetClientTokenCache();
      if (onComplete) await onComplete();
      else nav("/", { replace: true });
    } catch (e: any) {
      if (mountedRef.current) toast({ title: "打开主窗口失败", description: String(e), tone: "error" });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <div className="client-onboarding-shell flex-1 min-h-0 grid place-items-center p-6 pt-12">
      <Card variant="glass-strong" padding="lg" className="w-full max-w-2xl">
        <div className="text-center mb-6">
          <div className="inline-flex h-12 w-12 items-center justify-center rounded-pill bg-gradient-to-br from-[#6B5BFF] to-[#FF6E8E] text-white shadow-e2 mb-3">
            <Sparkles className="h-6 w-6" />
          </div>
          <h1 className="text-h1 text-ink">欢迎来到需求管理大师</h1>
          <p className="text-body-sm text-ink-muted mt-1">4 步把客户端连上服务器，开始接单。</p>
        </div>

        <Stepper steps={STEPS} current={step} />

        <div className="mt-6 min-h-[280px]">
          {step === 0 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-ink"><ServerCog className="h-4 w-4" /> 服务地址</div>
              <div className="grid grid-cols-[1fr_140px] gap-2">
                <Input prefixSlot="IP" placeholder="例 192.168.5.53" value={ip} disabled={busy} onChange={(e) => { setIp(e.target.value); invalidateEndpoint(); }} />
                <Input prefixSlot=":" value={port} disabled={busy} onChange={(e) => { setPort(e.target.value); invalidateEndpoint(); }} />
              </div>
              <Button onClick={testServer} loading={busy} variant="secondary" disabled={!ip.trim() || !port.trim() || busy}>测试连接</Button>
              {serverOk === true && (
                <div className="text-success text-body-sm inline-flex items-center gap-1.5">
                  <Check className="h-4 w-4" /> 服务器可达
                </div>
              )}
              {serverOk === false && (
                <div className="text-error text-body-sm inline-flex items-center gap-1.5">
                  <XCircle className="h-4 w-4" /> 连不上，检查 IP/端口/防火墙
                </div>
              )}
              <div className="pt-3 flex justify-end">
                <Button disabled={!serverVerified || busy} onClick={() => moveToStep(1)}>下一步</Button>
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-ink"><UserRound className="h-4 w-4" /> 我是谁</div>
              <Input placeholder="昵称（用作团队识别）" value={nickname} disabled={busy} onChange={(e) => setNickname(e.target.value)} />
              <Input
                type="password"
                placeholder="管理员口令（仅管理员账号在新设备登录时需要，可留空）"
                value={adminSecret}
                disabled={busy}
                onChange={(e) => setAdminSecret(e.target.value)}
              />
              <div className="text-caption text-ink-faint">
                第一次使用会创建账号；如果昵称已被占用，请用已有设备登录或联系管理员处理。
              </div>
              <div className="pt-3 flex justify-between">
                <Button variant="secondary" disabled={busy} onClick={() => moveToStep(0)}>上一步</Button>
                <Button disabled={!nickname.trim()} loading={busy} onClick={identifyAndRegister}>下一步</Button>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-ink"><FolderOpen className="h-4 w-4" /> 文件放哪</div>
              <label className="block">
                <span className="text-caption text-ink-muted">本地工作目录</span>
                <Input value={syncRoot} disabled={busy} onChange={(e) => setSyncRoot(e.target.value)} />
              </label>
              <div>
                <span className="text-caption text-ink-muted">项目网盘同步</span>
                <div className="flex gap-2 mt-1">
                  {(["off", "download"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      disabled={busy}
                      onClick={() => setDriveMode(m)}
                      className={`h-9 px-3 rounded-sm text-body-sm border transition disabled:pointer-events-none disabled:opacity-50 ${
                        driveMode === m ? "bg-accent text-white border-accent" : "border-line text-ink-soft hover:border-accent/40"
                      }`}
                    >
                      {m === "off" ? "关" : "仅下载"}
                    </button>
                  ))}
                </div>
                <div className="mt-2 text-caption text-ink-faint">
                  双向同步还在保护性内测；当前版本只开放安全的单向下载。
                </div>
              </div>
              <div className="pt-3 flex justify-between">
                <Button variant="secondary" disabled={busy} onClick={() => moveToStep(1)}>上一步</Button>
                <Button loading={busy} disabled={!syncRoot.trim() || busy} onClick={finalize}>下一步</Button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3 text-center py-4">
              <CheckCircle2 className="mx-auto h-12 w-12 text-success" />
              <h2 className="text-h3 text-ink">全部就绪</h2>
              <ul className="inline-block text-left text-body-sm text-ink-soft space-y-1">
                <li className="flex items-center gap-2"><Check className="h-4 w-4 text-success" /> 已连接 {ip}:{port}</li>
                <li className="flex items-center gap-2"><Check className="h-4 w-4 text-success" /> 已注册设备</li>
                <li className="flex items-center gap-2"><Check className="h-4 w-4 text-success" /> 工作目录：{syncRoot}</li>
                <li className="flex items-center gap-2"><Check className="h-4 w-4 text-success" /> 网盘同步：{driveMode === "off" ? "关" : driveMode === "download" ? "仅下载" : "双向"}</li>
              </ul>
              <div className="pt-4">
                <Button variant="accent" loading={busy} onClick={openMainWindow}>打开主窗口 →</Button>
              </div>
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
