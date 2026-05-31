import { useEffect, useRef, useState } from "react";
import { HelpCircle } from "lucide-react";
import { Button, Card, Input, Switch, toast, useFirstRun, useTheme, type ThemeMode } from "@yqgl/shared";
import { invoke, resetClientTokenCache, useEvent } from "@/lib/tauri";
import { AdminPanel } from "@/components/AdminPanel";

type Cfg = any;

export function Settings() {
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { mode, setMode } = useTheme();
  const { reset: resetTour } = useFirstRun();
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const pendingPatchRef = useRef<Record<string, any> | null>(null);
  const [serverDraft, setServerDraft] = useState({ ip: "", port: "8080" });
  const [profileDraft, setProfileDraft] = useState({ nickname: "", sync_root: "", drive_sync_root: "" });

  const applyConfig = (
    next: Cfg,
    options: { serverDraft?: boolean; profileDraft?: boolean } = {},
  ) => {
    const updateServerDraft = options.serverDraft ?? true;
    const updateProfileDraft = options.profileDraft ?? true;
    setCfg(next);
    if (updateServerDraft) {
      setServerDraft({
        ip: String(next?.server_ip ?? ""),
        port: String(next?.server_port ?? "8080"),
      });
    }
    if (updateProfileDraft) {
      setProfileDraft({
        nickname: String(next?.nickname ?? ""),
        sync_root: String(next?.sync_root ?? ""),
        drive_sync_root: String(next?.drive_sync_root ?? ""),
      });
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    invoke<Cfg>("get_config")
      .then((next) => {
        if (!mountedRef.current) return;
        applyConfig(next);
      })
      .catch((e) => { if (mountedRef.current) setLoadErr(String(e)); });
    return () => { mountedRef.current = false; };
  }, []);

  useEvent<{ status?: string; availability_text?: string | null }>("availability-change", (payload) => {
    if (!payload?.status) return;
    setCfg((prev: Cfg | null) => prev ? {
      ...prev,
      availability_status: payload.status,
      availability_text: payload.availability_text ?? null,
    } : prev);
  });

  if (loadErr) {
    return (
      <div className="flex-1 p-6">
        <h1 className="text-h2 text-ink mb-3">设置</h1>
        <div className="glass p-4 text-error">设置加载失败：{loadErr}</div>
      </div>
    );
  }
  if (!cfg) {
    return <div className="flex-1 p-6">加载中…</div>;
  }

  const patchTouchesEndpoint = (patch: Record<string, any>) =>
    patch.server_ip != null || patch.server_port != null || patch.server_url != null
    || patch.server_scheme != null || patch.client_token != null;
  const patchTouchesProfile = (patch: Record<string, any>) =>
    patch.nickname != null || patch.sync_root != null || patch.drive_sync_root != null;

  const drainSaveQueue = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    if (mountedRef.current) setBusy(true);
    try {
      while (pendingPatchRef.current) {
        const patch = pendingPatchRef.current;
        pendingPatchRef.current = null;
        try {
          const next = await invoke<Cfg>("set_config", { patch });
          if (patchTouchesEndpoint(patch)) {
            // If the user changed server endpoint, invalidate the cached base
            // URL in clientFetch — otherwise every direct-API page keeps
            // calling the OLD address until the app restarts.
            resetClientTokenCache();
          }
          if (mountedRef.current && !pendingPatchRef.current) {
            applyConfig(next, { serverDraft: patchTouchesEndpoint(patch), profileDraft: patchTouchesProfile(patch) });
            toast({ title: "已保存", tone: "success" });
          }
        } catch (e: any) {
          if (mountedRef.current) {
            toast({ title: "保存失败", description: String(e), tone: "error" });
            if (!pendingPatchRef.current) {
              invoke<Cfg>("get_config")
                .then((next) => {
                  if (mountedRef.current && !pendingPatchRef.current) applyConfig(next);
                })
                .catch(() => {});
            }
          }
        }
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const save = (patch: Record<string, any>) => {
    pendingPatchRef.current = { ...(pendingPatchRef.current ?? {}), ...patch };
    if (mountedRef.current) setCfg((prev: Cfg | null) => prev ? { ...prev, ...patch } : prev);
    void drainSaveQueue();
  };

  const saveAvailability = async (status: "free" | "busy" | "custom") => {
    const previousAvailability = {
      status: cfg.availability_status,
      text: cfg.availability_text ?? null,
    };
    const availabilityText = status === "custom" ? (cfg.availability_text ?? null) : null;
    if (mountedRef.current) {
      setBusy(true);
      setCfg((prev: Cfg | null) => prev ? {
        ...prev,
        availability_status: status,
        availability_text: availabilityText,
      } : prev);
    }
    try {
      const next = await invoke<Cfg>("set_availability_status", { status, availabilityText });
      if (mountedRef.current) {
        applyConfig(next, { serverDraft: false, profileDraft: false });
        toast({ title: "接单状态已更新", tone: "success" });
      }
    } catch (e: any) {
      if (mountedRef.current) {
        toast({ title: "接单状态更新失败", description: String(e), tone: "error" });
        invoke<Cfg>("get_config")
          .then((next) => { if (mountedRef.current) applyConfig(next); })
          .catch(() => {
            if (mountedRef.current) {
              setCfg((prev: Cfg | null) => prev ? {
                ...prev,
                availability_status: previousAvailability.status,
                availability_text: previousAvailability.text,
              } : prev);
            }
          });
      }
    } finally {
      if (mountedRef.current && !savingRef.current) setBusy(false);
    }
  };

  const saveNickname = () => {
    const current = String(cfg.nickname ?? "");
    const next = profileDraft.nickname.trim();
    if (!next) {
      toast({ title: "昵称不能为空", tone: "error" });
      setProfileDraft((prev) => ({ ...prev, nickname: current }));
      return;
    }
    if (next !== profileDraft.nickname) {
      setProfileDraft((prev) => ({ ...prev, nickname: next }));
    }
    if (next !== current) save({ nickname: next });
  };

  const saveRootField = (key: "sync_root" | "drive_sync_root", label: string) => {
    const current = String(cfg[key] ?? "");
    const next = String(profileDraft[key] ?? "").trim();
    if (!next) {
      toast({ title: `${label}不能为空`, tone: "error" });
      setProfileDraft((prev) => ({ ...prev, [key]: current }));
      return;
    }
    if (next !== profileDraft[key]) {
      setProfileDraft((prev) => ({ ...prev, [key]: next }));
    }
    if (next !== current) save({ [key]: next });
  };

  const reconnectServer = async () => {
    if (busy) return;
    const serverIp = serverDraft.ip.trim();
    const portNum = Number(serverDraft.port.trim());
    if (!serverIp) {
      toast({ title: "服务器 IP 不能为空", tone: "error" });
      return;
    }
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      toast({ title: "端口必须是 1-65535 的整数", tone: "error" });
      return;
    }
    if (mountedRef.current) setBusy(true);
    try {
      let next = await invoke<Cfg>("set_config", {
        patch: {
          server_ip: serverIp,
          server_port: portNum,
          server_url: "",
          cookie_token: "",
          client_token: "",
        },
      });
      resetClientTokenCache();

      if (next.nickname) {
        await invoke("identify", { nickname: next.nickname });
        await invoke("register_device", { deviceName: window.navigator.platform || "tauri" });
        await invoke("set_config", { patch: { cookie_token: "session" } });
        resetClientTokenCache();
        next = await invoke<Cfg>("get_config");
      }

      if (mountedRef.current) {
        applyConfig(next);
        toast({
          title: next.client_token ? "服务端已切换并重新连接" : "服务端已保存，请完成登录",
          tone: next.client_token ? "success" : "info",
        });
      }
    } catch (e: any) {
      resetClientTokenCache();
      invoke<Cfg>("get_config")
        .then((next) => {
          if (!mountedRef.current) return;
          applyConfig(next);
        })
        .catch(() => {});
      if (mountedRef.current) {
        toast({ title: "重新连接失败，请重新登录", description: String(e), tone: "error" });
        window.setTimeout(() => {
          if (mountedRef.current) window.location.reload();
        }, 600);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const serverPortNumber = Number(serverDraft.port.trim());
  const serverDraftValid = Boolean(serverDraft.ip.trim())
    && Number.isInteger(serverPortNumber)
    && serverPortNumber >= 1
    && serverPortNumber <= 65535;
  const serverDraftChanged = serverDraft.ip.trim() !== String(cfg.server_ip ?? "")
    || serverPortNumber !== Number(cfg.server_port);

  return (
    <div className="flex-1 p-6 overflow-auto space-y-5 max-w-3xl">
      <h1 className="text-h2 text-ink">设置</h1>

      <Card>
        <h2 className="text-h4 text-ink mb-3">个人</h2>
        <label className="block">
          <span className="text-caption text-ink-muted">昵称</span>
          <Input
            value={profileDraft.nickname}
            onChange={(e) => setProfileDraft((prev) => ({ ...prev, nickname: e.target.value }))}
            onBlur={saveNickname}
          />
        </label>
      </Card>

      <Card>
        <h2 className="text-h4 text-ink mb-3">接单状态</h2>
        <div className="flex gap-2">
          {(["free", "busy", "custom"] as const).map((s) => (
            <button
              key={s}
              type="button"
              disabled={busy}
              onClick={() => { void saveAvailability(s); }}
              className={`h-9 px-3 rounded-sm text-body-sm border transition ${
                cfg.availability_status === s ? "bg-accent text-white border-accent" : "border-line text-ink-soft hover:border-accent/40"
              }`}
            >
              {s === "free" ? "空闲" : s === "busy" ? "忙碌" : "自定义"}
            </button>
          ))}
        </div>
      </Card>

      <Card>
        <h2 className="text-h4 text-ink mb-3">外观</h2>
        <div className="flex gap-2">
          {(["auto", "light", "dark"] as ThemeMode[]).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`h-9 px-3 rounded-sm text-body-sm border transition ${
                mode === m ? "bg-accent text-white border-accent" : "border-line text-ink-soft hover:border-accent/40"
              }`}
            >
              {m === "auto" ? "跟随系统" : m === "light" ? "亮色" : "暗色"}
            </button>
          ))}
        </div>
      </Card>

      <Card>
        <h2 className="text-h4 text-ink mb-3">同步</h2>
        <div className="space-y-3">
          <label className="block">
            <span className="text-caption text-ink-muted">需求工作目录</span>
            <Input
              value={profileDraft.sync_root}
              onChange={(e) => setProfileDraft((prev) => ({ ...prev, sync_root: e.target.value }))}
              onBlur={() => saveRootField("sync_root", "需求工作目录")}
            />
          </label>
          <label className="block">
            <span className="text-caption text-ink-muted">项目网盘目录</span>
            <Input
              value={profileDraft.drive_sync_root}
              onChange={(e) => setProfileDraft((prev) => ({ ...prev, drive_sync_root: e.target.value }))}
              onBlur={() => saveRootField("drive_sync_root", "项目网盘目录")}
            />
          </label>
          <div>
            <span className="text-caption text-ink-muted">网盘同步模式</span>
            <div className="flex gap-2 mt-1">
              {(["off", "download"] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => save({ drive_sync_mode: m, drive_sync_enabled: m !== "off" })}
                  className={`h-9 px-3 rounded-sm text-body-sm border transition ${
                    cfg.drive_sync_mode === m ? "bg-accent text-white border-accent" : "border-line text-ink-soft hover:border-accent/40"
                  }`}
                >
                  {m === "off" ? "关" : "仅下载"}
                </button>
              ))}
            </div>
            <p className="mt-2 text-caption text-ink-muted">双向同步还在保险箱里打磨，当前版本先提供安全的单向下载。</p>
          </div>
          <Switch
            checked={Boolean(cfg.drive_sync_paused)}
            disabled={busy}
            onChange={(e) => save({ drive_sync_paused: e.currentTarget.checked })}
            label="暂时停止同步"
          />
        </div>
      </Card>

      <Card>
        <h2 className="text-h4 text-ink mb-3">服务器</h2>
        <div className="grid grid-cols-[1fr_140px] gap-2">
          <Input
            value={serverDraft.ip}
            disabled={busy}
            onChange={(e) => setServerDraft((prev) => ({ ...prev, ip: e.target.value }))}
            prefixSlot="IP"
            data-testid="settings-server-ip"
          />
          <Input
            value={serverDraft.port}
            disabled={busy}
            onChange={(e) => setServerDraft((prev) => ({ ...prev, port: e.target.value }))}
            prefixSlot=":"
            data-testid="settings-server-port"
          />
        </div>
        <div className="mt-2 text-caption text-ink-faint">
          当前：{cfg.server_url || `${cfg.server_scheme}://${cfg.server_ip}:${cfg.server_port}`}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            loading={busy}
            disabled={busy || !serverDraftValid || !serverDraftChanged}
            onClick={() => { void reconnectServer(); }}
            data-testid="settings-server-reconnect"
          >
            保存并重新连接
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={busy}
            disabled={busy}
            onClick={async () => {
              try {
                const r = await invoke<{ ok: boolean; status: number }>("test_server");
                toast({ title: r.ok ? "连得通" : "连不上", tone: r.ok ? "success" : "error" });
              } catch (e: any) {
                toast({ title: "失败", description: String(e), tone: "error" });
              }
            }}
          >
            测试连接
          </Button>
        </div>
      </Card>

      <Card>
        <h2 className="text-h4 text-ink mb-3">帮助</h2>
        <Button
          variant="secondary"
          leftIcon={<HelpCircle className="h-4 w-4" />}
          onClick={() => {
            resetTour();
            // The App-level WelcomeTour is gated on `!tourSeen`, so
            // clearing the flag causes it to re-open on the next render.
            // Tell the user explicitly in case they're not on the Hub.
            toast({ title: "已重新打开引导，回主页就能看到", tone: "info" });
          }}
        >
          再看一遍新手引导
        </Button>
        <p className="mt-2 text-caption text-ink-faint">
          忘了某个概念怎么用？随时回头看一眼。
        </p>
      </Card>

      <Card>
        <h2 className="text-h4 text-ink mb-3">关于</h2>
        <div className="text-body-sm text-ink-soft space-y-1">
          <div>版本：0.2.0 · Aurora Glass</div>
          <div>配置文件：%APPDATA%\\yqgl\\config.json</div>
        </div>
      </Card>

      {/* AdminPanel returns null for non-admins, so this is invisible to most. */}
      <AdminPanel />
    </div>
  );
}
