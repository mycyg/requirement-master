import { expect, test, type Page } from "@playwright/test";

const CLIENT_BASE = "http://127.0.0.1:5174";

test.use({ baseURL: CLIENT_BASE, viewport: { width: 1280, height: 800 } });
test.skip(process.env.YQGL_CLIENT_E2E !== "1", "requires client-tauri dev server; run with YQGL_CLIENT_E2E=1");

type MockRequirement = Record<string, unknown>;

const now = new Date().toISOString();
const baseReq = {
  code: "CLI-001",
  project_id: "p1",
  project_slug: "client",
  priority: "normal",
  raw_description: "client state machine e2e",
  summary_md: "client state machine e2e",
  due_at: new Date(Date.now() + 86400000).toISOString(),
  source_meeting_id: null,
  source_requirement_id: null,
  claimed_at: null,
  done_at: null,
  delivered_at: null,
  delivery_doc_ready_at: null,
  accepted_at: null,
  sync_state: "pending",
  estimate_hours: null,
  estimate_confidence: null,
  planning_note: null,
  created_at: now,
  updated_at: now,
};

async function installClientMocks(page: Page, options: { onboarding?: boolean; clientToken?: string } = {}) {
  await page.addInitScript(({ baseReq, now, onboarding, clientToken }) => {
    if (onboarding || typeof clientToken === "string") {
      (window as any).__TAURI_INTERNALS__ = {};
    }
    window.localStorage.setItem("yqgl.welcomeShown:v1", "1");
    const events: Record<string, Array<(payload: unknown) => void>> = {};
    const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
    (window as any).__YQGL_CALLS__ = calls;
    (window as any).__YQGL_EMIT__ = (event: string, payload: unknown) => {
      for (const handler of events[event] || []) handler(payload);
    };
    (window as any).__YQGL_LISTENER_COUNT__ = (event: string) => (events[event] || []).length;
    (window as any).__YQGL_MOCK_LISTEN__ = async (event: string, handler: (payload: unknown) => void) => {
      events[event] = events[event] || [];
      events[event].push(handler);
      return () => {
        events[event] = (events[event] || []).filter((item) => item !== handler);
      };
    };
    const me = { id: "me", nickname: "小光", is_admin: window.localStorage.getItem("yqgl.testAdmin") === "1" };
    const requirements: Record<string, MockRequirement> = {
      "r-doing": {
        ...baseReq,
        id: "r-doing",
        title: "交付状态机验证",
        status: "doing",
        submitter_user_id: "owner",
        submitter_nickname: "老板",
        claimed_by_user_id: "me",
        claimed_by_nickname: "小光",
        assignees: [{ user_id: "me", nickname: "小光", role: "lead", assigned_at: now }],
      },
      "r-draft": {
        ...baseReq,
        id: "r-draft",
        code: "CLI-002",
        title: "规格附件监听验证",
        status: "draft",
        submitter_user_id: "me",
        submitter_nickname: "小光",
        claimed_by_user_id: null,
        claimed_by_nickname: null,
        assignees: [],
      },
      "r-ready": {
        ...baseReq,
        id: "r-ready",
        code: "CLI-003",
        title: "公共池键盘接单验证",
        status: "ready",
        submitter_user_id: "owner",
        submitter_nickname: "老板",
        claimed_by_user_id: null,
        claimed_by_nickname: null,
        assignees: [],
      },
      "r-claimed": {
        ...baseReq,
        id: "r-claimed",
        code: "CLI-007",
        title: "开始做双击验证",
        status: "claimed",
        submitter_user_id: "owner",
        submitter_nickname: "老板",
        claimed_by_user_id: "me",
        claimed_by_nickname: "小光",
        assignees: [{ user_id: "me", nickname: "小光", role: "lead", assigned_at: now }],
      },
      "r-delivered": {
        ...baseReq,
        id: "r-delivered",
        code: "CLI-005",
        title: "派活验收双击验证",
        status: "delivered",
        submitter_user_id: "me",
        submitter_nickname: "小光",
        claimed_by_user_id: "worker",
        claimed_by_nickname: "小杨",
        assignees: [{ user_id: "worker", nickname: "小杨", role: "lead", assigned_at: now }],
        delivered_at: now,
        delivery_doc_ready_at: now,
      },
      "r-new": {
        ...baseReq,
        id: "r-new",
        code: "CLI-004",
        title: "新建草稿",
        status: "draft",
        submitter_user_id: "me",
        submitter_nickname: "小光",
        claimed_by_user_id: null,
        claimed_by_nickname: null,
        assignees: [],
      },
      "r-summary": {
        ...baseReq,
        id: "r-summary",
        code: "CLI-006",
        title: "总结投递跳转保护",
        status: "summary_ready",
        submitter_user_id: "me",
        submitter_nickname: "小光",
        claimed_by_user_id: null,
        claimed_by_nickname: null,
        due_at: new Date(Date.now() + 86400000).toISOString(),
        assignees: [],
      },
      "r-load-fail": {
        ...baseReq,
        id: "r-load-fail",
        code: "CLI-008",
        title: "澄清失败重试需求",
        status: "summary_ready",
        submitter_user_id: "me",
        submitter_nickname: "小光",
        claimed_by_user_id: null,
        claimed_by_nickname: null,
        due_at: new Date(Date.now() + 86400000).toISOString(),
        assignees: [],
      },
    };
    const projects = [
      { id: "p1", name: "客户端项目", slug: "client" },
      { id: "p2", name: "备用项目", slug: "backup" },
    ];
    let userRows: Array<{
      id: string;
      nickname: string;
      is_admin?: boolean;
      is_online: boolean;
      availability_status: string;
      availability_text: string | null;
    }> = [
      { id: "me", nickname: me.nickname, is_admin: me.is_admin, is_online: true, availability_status: "free", availability_text: null },
      { id: "worker-a", nickname: "小杨", is_admin: false, is_online: true, availability_status: "free", availability_text: null },
    ];
    let deliveryStage: "idle" | "pending" | "ready" = "idle";
    const clientConfig = {
      server_url: "http://192.168.5.53:8080",
      server_scheme: "http",
      server_ip: "192.168.5.53",
      server_port: 8080,
      nickname: me.nickname,
      cookie_token: "session",
      client_token: "mock-client-token",
      sync_root: "D:\\YQGL-Work",
      drive_sync_root: "D:\\YQGL-Work\\ProjectDrive",
      drive_sync_enabled: true,
      drive_sync_mode: "download",
      drive_sync_paused: false,
      availability_status: "free",
      availability_text: null,
      reminder_offsets_minutes: [1440, 120, 0],
    };
    if (onboarding) {
      clientConfig.nickname = "";
      clientConfig.cookie_token = "";
      clientConfig.client_token = "";
    } else if (typeof clientToken === "string") {
      clientConfig.client_token = clientToken;
    }
    let delayNextConfig = false;
    let slowNextSetConfig = false;
    let failNextSetConfig = false;
    let slowNextCreateRequirement = false;
    let slowNextRegisterDevice = false;
    let slowNextWorkspacePatch = false;
    let failNextDriveSync = false;
    let failNextDriveSyncLateProgress = false;
    let failNextDriveSyncLateDone = false;
    let slowNextDriveSync = false;
    let slowNextDriveUpload = false;
    let slowNextSummaryDeliver = false;
    let slowNextPutAssignees = false;
    let failClarifyLoadCount = 2;
    let slowNextAttachUpload = false;
    let slowNextFinalizeSubmit = false;
    let slowNextAccept = false;
    let slowNextRevision = false;
    let slowNextCreateProject = false;
    let slowNextDelete = false;
    let slowNextSetUserAdmin = false;
    let slowNextDeleteUser = false;
    let failNextAcceptLate = false;
    let mockOpenFiles = ["D:\\YQGL-Work\\spec\\large-spec.pdf"];
    let attachUploadPlan: Array<{ doneDelayMs?: number; resolveDelayMs?: number; failBeforeInit?: boolean }> = [];
    (window as any).__YQGL_MARK_DELIVERY_READY__ = () => {
      deliveryStage = "ready";
    };
    (window as any).__YQGL_DELAY_NEXT_CONFIG__ = () => {
      delayNextConfig = true;
    };
    (window as any).__YQGL_SLOW_NEXT_SET_CONFIG__ = () => {
      slowNextSetConfig = true;
    };
    (window as any).__YQGL_FAIL_NEXT_SET_CONFIG__ = () => {
      failNextSetConfig = true;
    };
    (window as any).__YQGL_SLOW_NEXT_CREATE_REQUIREMENT__ = () => {
      slowNextCreateRequirement = true;
    };
    (window as any).__YQGL_SLOW_NEXT_REGISTER_DEVICE__ = () => {
      slowNextRegisterDevice = true;
    };
    (window as any).__YQGL_SLOW_NEXT_WORKSPACE_PATCH__ = () => {
      slowNextWorkspacePatch = true;
    };
    (window as any).__YQGL_FAIL_NEXT_DRIVE_SYNC__ = () => {
      failNextDriveSync = true;
    };
    (window as any).__YQGL_FAIL_NEXT_DRIVE_SYNC_LATE_PROGRESS__ = () => {
      failNextDriveSyncLateProgress = true;
    };
    (window as any).__YQGL_FAIL_NEXT_DRIVE_SYNC_LATE_DONE__ = () => {
      failNextDriveSyncLateDone = true;
    };
    (window as any).__YQGL_SLOW_NEXT_DRIVE_SYNC__ = () => {
      slowNextDriveSync = true;
    };
    (window as any).__YQGL_SLOW_NEXT_DRIVE_UPLOAD__ = () => {
      slowNextDriveUpload = true;
    };
    (window as any).__YQGL_SLOW_NEXT_SUMMARY_DELIVER__ = () => {
      slowNextSummaryDeliver = true;
    };
    (window as any).__YQGL_SLOW_NEXT_PUT_ASSIGNEES__ = () => {
      slowNextPutAssignees = true;
    };
    (window as any).__YQGL_SLOW_NEXT_ATTACH_UPLOAD__ = () => {
      slowNextAttachUpload = true;
    };
    (window as any).__YQGL_SLOW_NEXT_FINALIZE_SUBMIT__ = () => {
      slowNextFinalizeSubmit = true;
    };
    (window as any).__YQGL_SLOW_NEXT_ACCEPT__ = () => {
      slowNextAccept = true;
    };
    (window as any).__YQGL_SLOW_NEXT_REVISION__ = () => {
      slowNextRevision = true;
    };
    (window as any).__YQGL_SLOW_NEXT_CREATE_PROJECT__ = () => {
      slowNextCreateProject = true;
    };
    (window as any).__YQGL_SLOW_NEXT_DELETE__ = () => {
      slowNextDelete = true;
    };
    (window as any).__YQGL_SLOW_NEXT_SET_USER_ADMIN__ = () => {
      slowNextSetUserAdmin = true;
    };
    (window as any).__YQGL_SLOW_NEXT_DELETE_USER__ = () => {
      slowNextDeleteUser = true;
    };
    (window as any).__YQGL_SET_USERS__ = (rows: Array<{ id: string; nickname: string; is_admin?: boolean; is_online?: boolean; availability_status?: string; availability_text?: string | null }>) => {
      userRows = rows.map((row) => ({
        id: row.id,
        nickname: row.nickname,
        is_admin: row.is_admin ?? false,
        is_online: row.is_online ?? true,
        availability_status: row.availability_status ?? "free",
        availability_text: row.availability_text ?? null,
      }));
    };
    (window as any).__YQGL_SET_MOCK_OPEN_FILES__ = (paths: string[]) => {
      mockOpenFiles = paths;
    };
    (window as any).__YQGL_SET_ATTACH_UPLOAD_PLAN__ = (plan: Array<{ doneDelayMs?: number; resolveDelayMs?: number; failBeforeInit?: boolean }>) => {
      attachUploadPlan = plan;
    };
    (window as any).__YQGL_MOCK_OPEN_FILES__ = async () => mockOpenFiles;
    (window as any).__YQGL_FAIL_NEXT_ACCEPT_LATE__ = () => {
      failNextAcceptLate = true;
    };
    (window as any).__YQGL_MOCK_INVOKE__ = async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      switch (cmd) {
        case "get_config": {
          if (delayNextConfig) {
            delayNextConfig = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ...clientConfig }), 350));
          }
          return { ...clientConfig };
        }
        case "set_config": {
          const patch = { ...((args?.patch as Record<string, unknown>) || {}) };
          if (failNextSetConfig) {
            failNextSetConfig = false;
            throw new Error("mock set_config failed");
          }
          const endpointChanged = (
            (typeof patch.server_ip === "string" && patch.server_ip !== clientConfig.server_ip)
            || (typeof patch.server_port === "number" && patch.server_port !== clientConfig.server_port)
            || (typeof patch.server_scheme === "string" && patch.server_scheme !== clientConfig.server_scheme)
            || (typeof patch.server_url === "string" && patch.server_url !== clientConfig.server_url)
          );
          const apply = () => {
            Object.assign(clientConfig, patch);
            if (endpointChanged) {
              if (!("cookie_token" in patch)) clientConfig.cookie_token = "";
              if (!("client_token" in patch)) clientConfig.client_token = "";
            }
            if (!clientConfig.server_url && clientConfig.server_ip) {
              clientConfig.server_url = `${clientConfig.server_scheme}://${clientConfig.server_ip}:${clientConfig.server_port}`;
            }
            return { ...clientConfig };
          };
          if (slowNextSetConfig) {
            slowNextSetConfig = false;
            return new Promise((resolve) => setTimeout(() => resolve(apply()), 320));
          }
          return apply();
        }
        case "set_availability_status": {
          clientConfig.availability_status = String(args?.status || "free");
          clientConfig.availability_text = args?.availabilityText == null ? null : String(args?.availabilityText);
          return { ...clientConfig };
        }
        case "me":
          return { ...me, is_admin: window.localStorage.getItem("yqgl.testAdmin") === "1" };
        case "identify":
          me.nickname = String(args?.nickname || "小光");
          clientConfig.nickname = me.nickname;
          clientConfig.cookie_token = "session";
          return { id: "me", nickname: me.nickname, is_admin: me.is_admin };
        case "register_device": {
          const register = () => {
            clientConfig.client_token = "mock-client-token";
            return { token: clientConfig.client_token, device_name: String(args?.deviceName || "mock") };
          };
          if (slowNextRegisterDevice) {
            slowNextRegisterDevice = false;
            return new Promise((resolve) => setTimeout(() => resolve(register()), 320));
          }
          return register();
        }
        case "validate_device":
          return Boolean(clientConfig.client_token && !String(clientConfig.client_token).includes("stale"));
        case "get_requirement": {
          if (String(args?.reqId) === "r-load-fail" && failClarifyLoadCount > 0) {
            failClarifyLoadCount -= 1;
            throw new Error("clarify load failed");
          }
          const req = requirements[String(args?.reqId)];
          if (String(args?.reqId) === "r-doing" && req && deliveryStage === "pending") {
            return {
              ...req,
              status: "delivery_doc_pending",
              delivered_at: now,
              delivery_doc_ready_at: null,
            };
          }
          if (String(args?.reqId) === "r-doing" && req && deliveryStage === "ready") {
            return {
              ...req,
              status: "delivered",
              delivered_at: now,
              delivery_doc_ready_at: now,
            };
          }
          return req || null;
        }
        case "list_workspaces":
          return args?.reqId === "r-doing"
            ? [{
                id: "ws-1",
                requirement_id: "r-doing",
                user_id: "me",
                nickname: "小光",
                phase: "交付",
                progress_percent: 80,
                status_note: "",
                blocked_reason: "",
                items: [{
                  id: "item-1",
                  title: "上线前核对",
                  status: "todo",
                  created_at: now,
                  updated_at: now,
                }],
                updates: [],
                created_at: now,
                updated_at: now,
              }]
            : [];
        case "add_workspace_item":
        case "add_workspace_update":
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 260));
        case "patch_workspace_item":
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 260));
        case "patch_my_workspace":
          if (slowNextWorkspacePatch) {
            slowNextWorkspacePatch = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 320));
          }
          return { ok: true };
        case "list_attachments":
          return [];
        case "chat_messages":
          if (String(args?.reqId) === "r-summary" || String(args?.reqId) === "r-load-fail") {
            const reqId = String(args?.reqId);
            return [{
              id: `msg-summary-${reqId}`,
              requirement_id: reqId,
              role: "assistant",
              kind: "summary",
              content: {
                action: "summarize",
                payload: {
                  title: reqId === "r-load-fail" ? "失败后可重试需求" : "最终可投递需求",
                  summary_md: reqId === "r-load-fail" ? "第一次加载失败后，页面必须给出重试入口。" : "投递时离开页面后，旧请求不能把路由拉回来。",
                  complexity: "low",
                  ai_doable: false,
                  ai_reason: null,
                },
              },
              created_at: now,
            }];
          }
          return [];
        case "spec_watcher_status":
          return args?.reqId === "r-draft";
        case "start_delivery":
          return new Promise((resolve) => {
            setTimeout(() => {
              deliveryStage = "pending";
              (window as any).__YQGL_EMIT__("delivery-progress", {
                req_id: args?.reqId,
                phase: "done",
                sent: 128,
                total: 128,
              });
            }, 50);
            setTimeout(() => resolve(null), 300);
          });
        case "list_my":
          return [requirements["r-claimed"]];
        case "list_public_pool":
          return [requirements["r-ready"]];
        case "claim":
          return new Promise((resolve) => setTimeout(() => resolve(null), 250));
        case "patch_status":
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 250));
        case "download_delivery":
          return new Promise((resolve) => {
            const deliveryId = String(args?.deliveryId || "");
            const delay = deliveryId === "delivery-b" ? 650 : 250;
            setTimeout(() => resolve({ ok: true, saved_path: `${deliveryId || args?.reqId || "delivery"}.zip` }), delay);
          });
        case "accept_requirement":
          if (failNextAcceptLate) {
            failNextAcceptLate = false;
            return new Promise((_, reject) => setTimeout(() => reject(new Error("old accept failed")), 280));
          }
          if (slowNextAccept) {
            slowNextAccept = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 650));
          }
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 250));
        case "request_revision":
          if (slowNextRevision) {
            slowNextRevision = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 650));
          }
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 250));
        case "delete_requirement":
          if (slowNextDelete) {
            slowNextDelete = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 650));
          }
          return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 250));
        case "list_my_projects":
          return [...projects];
        case "create_project": {
          const project = {
            id: `p-created-${projects.length}`,
            name: String(args?.name || "新项目"),
            slug: String(args?.slug || `created-${projects.length}`),
          };
          const create = () => {
            projects.push(project);
            return project;
          };
          if (slowNextCreateProject) {
            slowNextCreateProject = false;
            return new Promise((resolve) => setTimeout(() => resolve(create()), 650));
          }
          return create();
        }
        case "list_users":
          return [...userRows];
        case "set_user_admin": {
          const apply = () => {
            userRows = userRows.map((row) => row.id === args?.userId ? { ...row, is_admin: Boolean(args?.isAdmin) } : row);
            return null;
          };
          if (slowNextSetUserAdmin) {
            slowNextSetUserAdmin = false;
            return new Promise((resolve) => setTimeout(() => resolve(apply()), 650));
          }
          return apply();
        }
        case "delete_user": {
          const apply = () => {
            userRows = userRows.filter((row) => row.id !== args?.userId);
            return null;
          };
          if (slowNextDeleteUser) {
            slowNextDeleteUser = false;
            return new Promise((resolve) => setTimeout(() => resolve(apply()), 650));
          }
          return apply();
        }
        case "create_requirement":
          {
            const create = () => {
              requirements["r-new"] = {
                ...requirements["r-new"],
                project_id: String(args?.projectId || "p1"),
                raw_description: String((args?.body as any)?.raw_description || ""),
                priority: String((args?.body as any)?.priority || "normal"),
                due_at: String((args?.body as any)?.due_at || now),
              };
              return { id: "r-new", code: "CLI-004" };
            };
            if (slowNextCreateRequirement) {
              slowNextCreateRequirement = false;
              return new Promise((resolve) => setTimeout(() => resolve(create()), 320));
            }
            return create();
          };
        case "patch_planning":
          requirements[String(args?.reqId)] = {
            ...requirements[String(args?.reqId)],
            ...(args?.body as Record<string, unknown>),
          };
          return null;
        case "patch_schedule":
          if (String(args?.reqId) === "r-summary" && slowNextSummaryDeliver) {
            return new Promise((resolve) => setTimeout(() => resolve(null), 260));
          }
          return null;
        case "put_assignees":
          if (slowNextPutAssignees) {
            slowNextPutAssignees = false;
            return new Promise((resolve) => setTimeout(() => resolve(null), 260));
          }
          return null;
        case "upload_attachment":
          {
            const reqId = String(args?.reqId || "");
            const opId = typeof args?.opId === "string" ? args.opId : null;
            const emitProgress = (phase: "init" | "chunk" | "finalize" | "done" | "error", sent: number, total: number) => {
              (window as any).__YQGL_EMIT__("upload-progress", {
                req_id: reqId,
                op_id: opId,
                phase,
                sent,
                total,
              });
            };
            const plan = attachUploadPlan.shift();
            if (plan) {
              const doneDelay = plan.doneDelayMs ?? plan.resolveDelayMs ?? 0;
              const resolveDelay = plan.resolveDelayMs ?? doneDelay;
              if (plan.failBeforeInit) {
                setTimeout(() => emitProgress("error", 0, 0), doneDelay);
                return new Promise((_, reject) => setTimeout(() => reject(new Error("file disappeared before init")), resolveDelay));
              }
              emitProgress("init", 0, 100);
              setTimeout(() => emitProgress("done", 100, 100), doneDelay);
              return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), resolveDelay));
            }
            const upload = (delay: number) => {
              emitProgress("init", 0, 100);
              setTimeout(() => emitProgress("done", 100, 100), delay);
              return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), delay));
            };
            if (slowNextAttachUpload) {
              slowNextAttachUpload = false;
              return upload(1200);
            }
            emitProgress("init", 0, 100);
            emitProgress("done", 100, 100);
            return { ok: true };
          }
        case "submit_requirement":
          if (String(args?.reqId) === "r-summary" && slowNextSummaryDeliver) {
            slowNextSummaryDeliver = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 260));
          }
          return { ok: true };
        case "finalize_and_submit":
          if (slowNextFinalizeSubmit) {
            slowNextFinalizeSubmit = false;
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 320));
          }
          return { ok: true };
        case "list_drive_root":
          return { items: [] };
        case "upload_drive_item": {
          const projectId = String(args?.projectId || "");
          const opId = typeof args?.opId === "string" ? args.opId : null;
          const emitUpload = (phase: "init" | "chunk" | "finalize" | "done", sent: number, total: number) => {
            (window as any).__YQGL_EMIT__("drive-upload-progress", {
              req_id: projectId,
              op_id: opId,
              phase,
              sent,
              total,
            });
          };
          const upload = (delay: number) => {
            emitUpload("init", 0, 100);
            setTimeout(() => emitUpload("chunk", 50, 100), 80);
            setTimeout(() => emitUpload("done", 100, 100), delay);
            return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), delay));
          };
          if (slowNextDriveUpload) {
            slowNextDriveUpload = false;
            return upload(650);
          }
          emitUpload("init", 0, 100);
          emitUpload("done", 100, 100);
          return { ok: true };
        }
        case "trigger_drive_sync":
          if (failNextDriveSyncLateDone) {
            const oldOpId = args?.opId;
            failNextDriveSyncLateDone = false;
            setTimeout(() => {
              (window as any).__YQGL_EMIT__("drive-sync-progress", {
                project_id: args?.projectId,
                op_id: oldOpId,
                phase: "done",
                percent: 100,
              });
            }, 300);
            return new Promise((_, reject) => setTimeout(() => reject(new Error("sync failed")), 90));
          }
          if (slowNextDriveSync) {
            slowNextDriveSync = false;
            setTimeout(() => {
              (window as any).__YQGL_EMIT__("drive-sync-progress", {
                project_id: args?.projectId,
                op_id: args?.opId,
                phase: "download",
                percent: 12,
              });
            }, 120);
            return new Promise((resolve) => setTimeout(() => resolve([]), 650));
          }
          if (failNextDriveSyncLateProgress) {
            failNextDriveSyncLateProgress = false;
            setTimeout(() => {
              (window as any).__YQGL_EMIT__("drive-sync-progress", {
                project_id: args?.projectId,
                op_id: args?.opId,
                phase: "download",
                percent: 45,
              });
            }, 300);
            return new Promise((_, reject) => setTimeout(() => reject(new Error("sync failed")), 120));
          }
          if (failNextDriveSync) {
            failNextDriveSync = false;
            setTimeout(() => {
              (window as any).__YQGL_EMIT__("drive-sync-progress", {
                project_id: args?.projectId,
                op_id: args?.opId,
                phase: "download",
                percent: 45,
              });
            }, 30);
            return new Promise((_, reject) => setTimeout(() => reject(new Error("sync failed")), 250));
          }
          setTimeout(() => {
            (window as any).__YQGL_EMIT__("drive-sync-progress", {
              project_id: args?.projectId,
              op_id: args?.opId,
              phase: "done",
              percent: 100,
            });
          }, 30);
          return new Promise((resolve) => setTimeout(() => resolve([]), 250));
        case "test_server":
          return { ok: true, status: 200 };
        default:
          return {};
      }
    };
  }, { baseReq, now, onboarding: !!options.onboarding, clientToken: options.clientToken });

  await page.route(/\/api\/notifications.*/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
  await page.route(/\/api\/assistant\/chat$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/plain",
      body:
        "event: parsed\n" +
        "data: {\"action\":\"draft_requirement\",\"payload\":{\"answer_md\":\"可以，我先整理成一条需求草稿。\",\"raw_description\":\"客户端双击防重入验证\",\"title\":\"客户端双击防重入验证\"}}\n\n" +
        "event: done\n" +
        "data: {}\n\n",
    });
  });
  await page.route(/\/api\/projects\/[^/]+\/deliveries.*/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
  let retryInsightConfirmed = false;
  const retryInsight = (createdRequirementId: string | null) => ({
    id: "insight-retry",
    meeting_id: "m-failed",
    kind: "new_requirement",
    title: "重试缺失需求",
    description: "确认过但需求创建没有落库时，客户端要给出重试入口。",
    target_requirement_id: null,
    confidence_reason: null,
    status: "confirmed",
    created_requirement_id: createdRequirementId,
    created_at: now,
    updated_at: now,
  });
  const creatingInsight = {
    id: "insight-creating",
    meeting_id: "m-failed",
    kind: "new_requirement",
    title: "创建中需求",
    description: "后端正在创建或等待 stale retry 的需求。",
    target_requirement_id: null,
    confidence_reason: null,
    status: "creating_requirement",
    created_requirement_id: null,
    created_at: now,
    updated_at: now,
  };

  await page.route(/\/api\/projects\/p1\/meetings$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{
        id: "m-failed",
        project_id: "p1",
        requirement_id: null,
        title: "失败会议",
        audio_filename: "bad-audio.webm",
        audio_mime: "audio/webm",
        audio_size_bytes: 2048,
        transcript_text: null,
        minutes_md: null,
        status: "failed",
        job_id: "job-meeting-failed",
        uploaded_by_nickname: "小光",
        insights: [{
          id: "insight-1",
          meeting_id: "m-failed",
          kind: "new_requirement",
          title: "跟进失败会议",
          description: "失败后仍不能把旧动作回写到新项目。",
          target_requirement_id: null,
          confidence_reason: null,
          status: "pending",
          created_requirement_id: null,
          created_at: now,
          updated_at: now,
        }, retryInsight(null), creatingInsight],
        created_at: now,
        updated_at: now,
      }, {
        id: "m-ready",
        project_id: "p1",
        requirement_id: null,
        title: "第二会议",
        audio_filename: "ok.txt",
        audio_mime: "text/plain",
        audio_size_bytes: 128,
        transcript_text: "第二会议转写",
        minutes_md: "第二会议纪要",
        status: "ready",
        job_id: null,
        uploaded_by_nickname: "小光",
        insights: [],
        created_at: now,
        updated_at: now,
      }]),
    });
  });
  await page.route(/\/api\/projects\/p2\/meetings$/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
  });
  await page.route(/\/api\/projects\/p1\/meetings\/upload\/init$/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ upload_id: "upload-remount" }) });
  });
  await page.route(/\/api\/projects\/p1\/meetings\/upload\/upload-remount\/chunk\/0$/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.route(/\/api\/projects\/p1\/meetings\/upload\/upload-remount\/finalize$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 420));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "m-uploaded",
        project_id: "p1",
        requirement_id: null,
        title: "跨页面上传完成会议",
        audio_filename: "remount.txt",
        audio_mime: "text/plain",
        audio_size_bytes: 128,
        transcript_text: "上传完成后的转写",
        minutes_md: "上传完成后的纪要",
        status: "ready",
        job_id: null,
        uploaded_by_nickname: "小光",
        insights: [],
        created_at: now,
        updated_at: now,
      }),
    });
  });
  await page.route(/\/api\/jobs\/job-meeting-failed$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "job-meeting-failed",
        kind: "meeting_process",
        status: "failed",
        progress_percent: 100,
        message: "会议处理失败",
        result_ref: null,
        error: "MeetingTranscriptionError: ASR 没有返回可用文本",
        created_at: now,
        updated_at: now,
        started_at: now,
        finished_at: now,
      }),
    });
  });
  await page.route(/\/api\/meeting-insights\/insight-1\/confirm$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 240));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "insight-1",
        meeting_id: "m-failed",
        kind: "new_requirement",
        title: "跟进失败会议",
        description: "失败后仍不能把旧动作回写到新项目。",
        target_requirement_id: null,
        confidence_reason: null,
        status: "confirmed",
        created_requirement_id: "r-new",
        created_at: now,
        updated_at: now,
      }),
    });
  });
  await page.route(/\/api\/meeting-insights\/insight-retry\/confirm$/, async (route) => {
    retryInsightConfirmed = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(retryInsight("r-retry")),
    });
  });
  await page.route(/\/api\/meetings\/m-failed$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 240));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "m-failed",
        project_id: "p1",
        requirement_id: null,
        title: "失败会议",
        audio_filename: "bad-audio.webm",
        audio_mime: "audio/webm",
        audio_size_bytes: 2048,
        transcript_text: null,
        minutes_md: null,
        status: "failed",
        job_id: "job-meeting-failed",
        uploaded_by_nickname: "小光",
        insights: retryInsightConfirmed ? [retryInsight("r-retry")] : [retryInsight(null)],
        created_at: now,
        updated_at: now,
      }),
    });
  });
  await page.route(/\/api\/push\/stream\/req\/.*/, async (route) => {
    await route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
  });
}

async function waitForUploadProgressListener(page: Page) {
  await page.waitForFunction(() => (window as any).__YQGL_LISTENER_COUNT__?.("upload-progress") > 0);
}

test("DeliveryWizard treats upload done as doc-pending state", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.getByRole("button", { name: /完成并交付/ }).click();
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeVisible();
  await page.getByRole("button", { name: "开始上传" }).click();
  await expect(page.getByRole("button", { name: "取消" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeVisible();
  await expect(page.getByText("已提交")).toBeVisible();
  await expect(page.getByText(/AI 助理正在写交付文档/)).toBeVisible();
  await page.waitForTimeout(1200);
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_MARK_DELIVERY_READY__());
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeHidden({ timeout: 5000 });
});

test("DeliveryWizard keeps manually edited folder when config resolves late", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_DELAY_NEXT_CONFIG__());
  await page.getByRole("button", { name: /完成并交付/ }).click();
  const folderInput = page.getByLabel("交付目录");
  await expect(folderInput).toBeVisible();
  await folderInput.fill("D:\\ManualDelivery");
  await page.waitForTimeout(500);
  await expect(folderInput).toHaveValue("D:\\ManualDelivery");
});

test("DeliveryWizard ignores stale upload completion after route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.getByRole("button", { name: /完成并交付/ }).click();
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeVisible();
  await page.getByRole("button", { name: "开始上传" }).click();
  await page.goto(`${CLIENT_BASE}/#/r/r-ready`);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.waitForTimeout(1300);
  await expect(page.getByRole("heading", { name: "完成并交付" })).toHaveCount(0);
  await expect(page.getByText("交付文档已生成")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
});

test("TaskDetail ignores stale action refresh after route changes and closes delivery modal", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.getByRole("button", { name: /完成并交付/ }).click();
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeVisible();

  await page.goto(`${CLIENT_BASE}/#/r/r-ready`);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "完成并交付" })).toBeHidden();

  await page.getByRole("button", { name: "接这单" }).click();
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.waitForTimeout(450);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toHaveCount(0);
});

test("MyWorkspace prevents duplicate add item and update triggers", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.getByPlaceholder("加一项…").fill("补一条检查项");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "加" })).toBeDisabled();
  await page.getByPlaceholder("记一条进展…").fill("今天推进到联调");
  const noteButton = page.getByRole("button", { name: "记一笔" });
  await noteButton.click();
  await noteButton.click({ force: true });
  await expect(noteButton).toBeDisabled();
  await page.waitForTimeout(340);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "add_workspace_item")).toHaveLength(1);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "add_workspace_update")).toHaveLength(1);
});

test("MyWorkspace prevents duplicate checklist toggles", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  const checkbox = page.getByRole("checkbox", { name: "上线前核对" });
  await checkbox.evaluate((input) => {
    input.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    input.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect(checkbox).toBeDisabled();
  await page.waitForTimeout(320);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "patch_workspace_item")).toHaveLength(1);
});

test("MyWorkspace serializes rapid progress saves and keeps the last value", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_WORKSPACE_PATCH__());
  await page.locator('input[type="range"]').evaluate((input) => {
    const slider = input as HTMLInputElement;
    slider.value = "20";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    slider.value = "90";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "patch_my_workspace").length;
  }).toBe(2);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  const patches = calls
    .filter((call: { cmd: string }) => call.cmd === "patch_my_workspace")
    .map((call: { args: { patch: Record<string, unknown> } }) => call.args.patch);
  expect(patches).toEqual([
    { progress_percent: 20 },
    { progress_percent: 90 },
  ]);
});

test("TaskDetail ignores stale open local folder after route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-doing`);
  await expect(page.getByRole("heading", { name: "交付状态机验证" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_DELAY_NEXT_CONFIG__());
  await page.getByRole("button", { name: "打开本地目录" }).click();
  await page.goto(`${CLIENT_BASE}/#/r/r-ready`);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.waitForTimeout(430);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "open_folder")).toHaveLength(0);
  await expect(page.getByText("打不开本地目录")).toHaveCount(0);
});

test("ActionRailDispatch ignores stale accept result after route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-delivered`);
  await expect(page.getByRole("heading", { name: "派活验收双击验证" })).toBeVisible();
  await page.getByRole("button", { name: "通过", exact: true }).click();
  await page.getByRole("button", { name: "确认通过" }).click();
  await page.goto(`${CLIENT_BASE}/#/r/r-ready`);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.waitForTimeout(420);
  await expect(page.getByText("验收通过")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
});

test("ActionRailDispatch ignores stale accept failure after returning to same requirement", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-delivered`);
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_ACCEPT_LATE__());
  await expect(page.getByRole("heading", { name: "派活验收双击验证" })).toBeVisible();
  await page.getByRole("button", { name: "通过", exact: true }).click();
  await page.getByRole("button", { name: "确认通过" }).click();
  await page.goto(`${CLIENT_BASE}/#/r/r-ready`);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.goto(`${CLIENT_BASE}/#/r/r-delivered`);
  await expect(page.getByRole("heading", { name: "派活验收双击验证" })).toBeVisible();
  await page.waitForTimeout(360);
  await expect(page.getByText("验收失败")).toHaveCount(0);
  await expect(page.getByText("old accept failed")).toHaveCount(0);
});

test("ActionRailDispatch keeps assignee editor locked while saving", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await page.getByRole("button", { name: "改分派" }).click();
  await expect(page.getByRole("heading", { name: "重新分派" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_PUT_ASSIGNEES__());
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("button", { name: "取消" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "重新分派" })).toBeVisible();
  await expect(page.getByText("已更新分派")).toBeVisible({ timeout: 3000 });
  await expect(page.getByRole("heading", { name: "重新分派" })).toHaveCount(0);
});

test("ActionRailDispatch locks assignee selector while saving", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await page.evaluate(() => (window as any).__YQGL_SET_USERS__([
    { id: "worker-a", nickname: "小杨" },
    { id: "worker-b", nickname: "小李" },
  ]));
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await page.getByRole("button", { name: "改分派" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("小杨")).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_PUT_ASSIGNEES__());
  await dialog.getByRole("button", { name: "保存" }).click();
  const leadButton = dialog.getByRole("button", { name: "负责" }).first();
  await expect(leadButton).toBeDisabled();
  await expect(dialog.getByPlaceholder("搜索用户")).toBeDisabled();
  await leadButton.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  await expect(dialog.getByText("公开池")).toBeVisible();
  await expect(dialog.getByText(/已选/)).toHaveCount(0);
  await expect(page.getByText("已更新分派")).toBeVisible({ timeout: 3000 });
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "put_assignees")).toEqual([
    expect.objectContaining({
      args: expect.objectContaining({ leadUserId: null, collaboratorUserIds: [] }),
    }),
  ]);
});

test("ActionRailDispatch disables assignee edit while delete is pending", async ({ page }) => {
  page.on("dialog", (dialog) => dialog.accept());
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_DELETE__());
  await page.getByRole("button", { name: "删除" }).click();
  const editAssignees = page.getByRole("button", { name: "改分派" });
  await expect(editAssignees).toBeDisabled();
  await editAssignees.evaluate((button) => button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
  await expect(page.getByRole("heading", { name: "重新分派" })).toHaveCount(0);
  await page.waitForTimeout(760);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "delete_requirement")).toHaveLength(1);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "put_assignees")).toHaveLength(0);
});

test("NewRequirement back button persists draft edits before moving backward", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/new`);
  await expect(page.getByRole("heading", { name: "归属项目" })).toBeVisible();

  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "想说的事" })).toBeVisible();
  await page.getByPlaceholder(/比如/).fill("初稿描述");
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "谁来做" })).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "截止时间" })).toBeVisible();
  await page.getByLabel("截止时间（必填）").fill("2026-06-01T10:00");
  await page.getByRole("button", { name: "保存并继续" }).click();
  await expect(page.getByRole("heading", { name: "附件" })).toBeVisible();

  await page.getByRole("button", { name: "想说的事" }).click();
  await expect(page.getByRole("heading", { name: "想说的事" })).toBeVisible();
  await page.getByPlaceholder(/比如/).fill("后退前保存的新描述");
  await page.getByRole("button", { name: "上一步" }).click();
  await expect(page.getByRole("heading", { name: "归属项目" })).toBeVisible();

  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls).toContainEqual(expect.objectContaining({
    cmd: "patch_planning",
    args: expect.objectContaining({
      reqId: "r-new",
      body: expect.objectContaining({ raw_description: "后退前保存的新描述" }),
    }),
  }));
});

test("NewRequirement keeps new project modal locked while project creation is pending", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/new`);
  await expect(page.getByRole("heading", { name: "归属项目" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_CREATE_PROJECT__());
  await page.getByRole("button", { name: "新建项目" }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("项目名").fill("慢速新项目");
  await dialog.getByPlaceholder("client").fill("slow-new-project");
  await dialog.getByRole("button", { name: "创建" }).click();
  await expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
  await expect(dialog.getByLabel("项目名")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveCount(0, { timeout: 3000 });
  await expect(page.getByRole("button", { name: /慢速新项目/ })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "create_project")).toHaveLength(1);
});

test("FileAttachRail hydrates watcher state from Rust command", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "规格附件", exact: true })).toBeVisible();
  await expect(page.getByLabel("文件夹监听")).toBeChecked();
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls).toContainEqual(expect.objectContaining({
    cmd: "spec_watcher_status",
    args: expect.objectContaining({ reqId: "r-draft" }),
  }));
});

test("FileAttachRail blocks dispatch submit while manual upload is active", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_ATTACH_UPLOAD__());

  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("添加附件")?.click();
    byText("投递")?.click();
  });

  await expect(page.getByRole("button", { name: "投递", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "确认投递" })).toBeDisabled();
  let calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "submit_requirement")).toHaveLength(0);

  await expect(page.getByText(/已上传 1 个文件/)).toBeVisible({ timeout: 2000 });
  await page.getByRole("button", { name: "确认投递" }).click();
  calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: Record<string, unknown> }) =>
    call.cmd === "submit_requirement" && call.args?.reqId === "r-summary",
  )).toHaveLength(1);
});

test("TaskDetail blocks AI clarify CTA while manual attachment upload is active", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_ATTACH_UPLOAD__());
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("添加附件")?.click();
    byText("去跟 AI 聊聊")?.click();
  });
  await expect(page).toHaveURL(/#\/r\/r-draft$/);
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  let calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "auto_process" || call.cmd === "submit_requirement")).toHaveLength(0);
  await expect(page.getByText(/已上传 1 个文件/)).toBeVisible({ timeout: 3000 });
  await page.getByRole("button", { name: "去跟 AI 聊聊" }).click();
  await expect(page).toHaveURL(/#\/r\/r-draft\/clarify$/);
});

test("TaskDetail keeps manual multi-file batch busy after first file reports done", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await page.evaluate(() => {
    (window as any).__YQGL_SET_MOCK_OPEN_FILES__(["D:\\YQGL-Work\\spec\\a.pdf", "D:\\YQGL-Work\\spec\\b.pdf"]);
    (window as any).__YQGL_SET_ATTACH_UPLOAD_PLAN__([
      { doneDelayMs: 40, resolveDelayMs: 360 },
      { doneDelayMs: 500, resolveDelayMs: 500 },
    ]);
  });
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("添加附件")?.click();
  });

  await page.waitForTimeout(120);
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  await expect(page).toHaveURL(/#\/r\/r-draft$/);
  await expect(page.getByText(/已上传 2 个文件/)).toBeVisible({ timeout: 3000 });
  await page.getByRole("button", { name: "去跟 AI 聊聊" }).click();
  await expect(page).toHaveURL(/#\/r\/r-draft\/clarify$/);
});

test("TaskDetail keeps manual multi-file batch busy after pre-init file error", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await page.evaluate(() => {
    (window as any).__YQGL_SET_MOCK_OPEN_FILES__(["D:\\YQGL-Work\\spec\\missing.pdf", "D:\\YQGL-Work\\spec\\b.pdf"]);
    (window as any).__YQGL_SET_ATTACH_UPLOAD_PLAN__([
      { failBeforeInit: true, doneDelayMs: 40, resolveDelayMs: 360 },
      { doneDelayMs: 500, resolveDelayMs: 500 },
    ]);
  });
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("添加附件")?.click();
  });

  await page.waitForTimeout(120);
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  await expect(page.getByText(/上传完成 1\/2/)).toBeVisible({ timeout: 3000 });
  await page.getByRole("button", { name: "去跟 AI 聊聊" }).click();
  await expect(page).toHaveURL(/#\/r\/r-draft\/clarify$/);
});

test("TaskDetail blocks AI clarify CTA while spec watcher upload is active", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      phase: "chunk",
      sent: 1,
      total: 10,
    });
  });

  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  await page.getByRole("button", { name: "附件上传中" }).click({ force: true });
  await expect(page).toHaveURL(/#\/r\/r-draft$/);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      phase: "done",
      sent: 10,
      total: 10,
    });
  });
  await expect(page.getByRole("button", { name: "去跟 AI 聊聊" })).toBeEnabled();
  await page.getByRole("button", { name: "去跟 AI 聊聊" }).click();
  await expect(page).toHaveURL(/#\/r\/r-draft\/clarify$/);
});

test("TaskDetail blocks AI clarify CTA while spec watcher file is pending upload", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-pending-test",
      phase: "chunk",
      sent: 0,
      total: 0,
    });
  });
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-pending-test",
      phase: "done",
      sent: 0,
      total: 0,
    });
  });
  await expect(page.getByRole("button", { name: "去跟 AI 聊聊" })).toBeEnabled();
});

test("TaskDetail keeps pending watcher op active through upload init", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-pending-gap",
      phase: "chunk",
      sent: 0,
      total: 0,
    });
  });
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-pending-gap",
      phase: "init",
      sent: 0,
      total: 100,
    });
  });
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  await expect(page).toHaveURL(/#\/r\/r-draft$/);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-pending-gap",
      phase: "done",
      sent: 100,
      total: 100,
    });
  });
  await expect(page.getByRole("button", { name: "去跟 AI 聊聊" })).toBeEnabled();
});

test("TaskDetail keeps watcher busy until overlapping no-op upload streams finish", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      phase: "init",
      sent: 0,
      total: 100,
    });
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      phase: "init",
      sent: 0,
      total: 10,
    });
  });
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      phase: "done",
      sent: 10,
      total: 10,
    });
  });
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      phase: "done",
      sent: 100,
      total: 100,
    });
  });
  await expect(page.getByRole("button", { name: "去跟 AI 聊聊" })).toBeEnabled();
});

test("TaskDetail releases watcher busy when upload progress reports error", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-draft`);
  await expect(page.getByRole("heading", { name: "规格附件监听验证" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-test",
      phase: "chunk",
      sent: 1,
      total: 10,
    });
  });
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-draft",
      op_id: "spec-watch-test",
      phase: "error",
      sent: 0,
      total: 0,
    });
  });
  await expect(page.getByRole("button", { name: "去跟 AI 聊聊" })).toBeEnabled();
});

test("Clarify summary delivery waits for in-flight manual attachment upload", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_ATTACH_UPLOAD__());
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("添加附件")?.click();
  });
  await page.goto(`${CLIENT_BASE}/#/r/r-summary/clarify`);
  await expect(page.getByRole("heading", { name: "最终可投递需求" })).toBeVisible();
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  let calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "submit_requirement" || call.cmd === "auto_process")).toHaveLength(0);
  await expect(page.getByRole("button", { name: "投递给负责人" })).toBeEnabled({ timeout: 4000 });
  await page.getByRole("button", { name: "投递给负责人" }).click();
  calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: Record<string, unknown> }) =>
    call.cmd === "submit_requirement" && call.args?.reqId === "r-summary",
  )).toHaveLength(1);
});

test("Clarify summary delivery waits for spec watcher upload without op id", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-summary",
      phase: "chunk",
      sent: 2,
      total: 10,
    });
  });
  await page.goto(`${CLIENT_BASE}/#/r/r-summary/clarify`);
  await expect(page.getByRole("heading", { name: "最终可投递需求" })).toBeVisible();
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();
  let calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "submit_requirement" || call.cmd === "auto_process")).toHaveLength(0);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-summary",
      phase: "done",
      sent: 10,
      total: 10,
    });
  });
  await expect(page.getByRole("button", { name: "投递给负责人" })).toBeEnabled();
  await page.getByRole("button", { name: "投递给负责人" }).click();
  calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: Record<string, unknown> }) =>
    call.cmd === "submit_requirement" && call.args?.reqId === "r-summary",
  )).toHaveLength(1);
});

test("Clarify clears no-op watcher busy after init survives route change", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary`);
  await expect(page.getByRole("heading", { name: "总结投递跳转保护" })).toBeVisible();
  await waitForUploadProgressListener(page);

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-summary",
      phase: "init",
      sent: 0,
      total: 10,
    });
  });
  await page.goto(`${CLIENT_BASE}/#/r/r-summary/clarify`);
  await expect(page.getByRole("heading", { name: "最终可投递需求" })).toBeVisible();
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeDisabled();

  await page.evaluate(() => {
    (window as any).__YQGL_EMIT__("upload-progress", {
      req_id: "r-summary",
      phase: "done",
      sent: 10,
      total: 10,
    });
  });
  await expect(page.getByRole("button", { name: "投递给负责人" })).toBeEnabled();
});

test("NewRequirement waits for manual attachment upload before leaving file step", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/new`);
  await expect(page.getByRole("heading", { name: "归属项目" })).toBeVisible();

  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByPlaceholder(/比如/).fill("附件上传期间不能进入澄清");
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByLabel("截止时间（必填）").fill("2026-06-01T10:00");
  await page.getByRole("button", { name: "保存并继续" }).click();
  await expect(page.getByRole("heading", { name: "附件" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_ATTACH_UPLOAD__());

  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("添加附件")?.click();
    byText("下一步")?.click();
  });

  await expect(page.getByRole("heading", { name: "附件" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "投递" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "附件上传中" })).toBeVisible();
  await expect(page.getByText(/已上传 1 个文件/)).toBeVisible({ timeout: 2000 });
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "投递" })).toBeVisible();
});

test("FloatingAssistant prevents duplicate send and draft creation", async ({ page }) => {
  await installClientMocks(page);
  await page.unroute(/\/api\/assistant\/chat$/);
  let assistantCalls = 0;
  await page.route(/\/api\/assistant\/chat$/, async (route) => {
    assistantCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    await route.fulfill({
      status: 200,
      contentType: "text/plain",
      body:
        "event: parsed\n" +
        "data: {\"action\":\"draft_requirement\",\"payload\":{\"answer_md\":\"可以，我先整理成一条需求草稿。\",\"raw_description\":\"助手草稿双击验证\",\"title\":\"助手草稿双击验证\"}}\n\n" +
        "event: done\n" +
        "data: {}\n\n",
    });
  });

  await page.goto(`${CLIENT_BASE}/#/`);
  await page.getByRole("button", { name: "AI 助理" }).click();
  await page.getByPlaceholder(/问我点什么/).fill("帮我新建一个需求");
  const send = page.getByRole("button", { name: "发送" });
  await send.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => assistantCalls).toBe(1);

  const create = page.getByRole("button", { name: "新建为需求" });
  await expect(create).toBeVisible({ timeout: 5000 });
  await create.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });

  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "create_requirement").length;
  }).toBe(1);
});

test("FloatingAssistant times out a stuck chat request and releases running state", async ({ page }) => {
  await installClientMocks(page);
  await page.addInitScript(() => {
    (window as any).__YQGL_ASSISTANT_TIMEOUT_MS__ = 20;
  });
  await page.unroute(/\/api\/assistant\/chat$/);
  let assistantCalls = 0;
  await page.route(/\/api\/assistant\/chat$/, async (route) => {
    assistantCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      status: 200,
      contentType: "text/plain",
      body: "event: done\ndata: {}\n\n",
    }).catch(() => {});
  });

  await page.goto(`${CLIENT_BASE}/#/`);
  await page.getByRole("button", { name: "AI 助理" }).click();
  await page.getByPlaceholder(/问我点什么/).fill("这个请求会卡住");
  await page.getByRole("button", { name: "发送" }).click();
  await expect.poll(() => assistantCalls).toBe(1);
  await expect(page.getByText("连接超时，请稍后重试。")).toBeVisible();
  await expect(page.getByRole("button", { name: "停止生成" })).toHaveCount(0);
  await page.getByPlaceholder(/问我点什么/).fill("恢复后还能继续发");
  await expect(page.getByRole("button", { name: "发送" })).toBeEnabled();
});

test("Knowledge route prevents duplicate assistant runs", async ({ page }) => {
  await installClientMocks(page);
  const now = new Date().toISOString();
  let askCalls = 0;
  const run = {
    id: "client-knowledge-run",
    status: "succeeded",
    answer_md: "客户端知识问答只创建一次。",
    citations: [],
    created_at: now,
    updated_at: now,
  };
  await page.route(/\/api\/knowledge\/ask$/, async (route) => {
    askCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: run.id }),
    });
  });
  await page.route(/\/api\/knowledge\/runs\/client-knowledge-run$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(run),
    });
  });

  await page.goto(`${CLIENT_BASE}/#/me/knowledge`);
  await page.getByPlaceholder("问个问题，AI 助理会找证据再回答").fill("重复问答只建一条 run");
  await page.getByRole("button", { name: "问" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => askCalls).toBe(1);
  await expect(page.getByText("客户端知识问答只创建一次。")).toBeVisible();
});

test("Knowledge route times out long-running assistant runs", async ({ page }) => {
  await installClientMocks(page);
  await page.addInitScript(() => {
    (window as any).__YQGL_KNOWLEDGE_POLL_LIMIT__ = 2;
    (window as any).__YQGL_KNOWLEDGE_POLL_INTERVAL_MS__ = 10;
  });
  let pollCalls = 0;
  await page.route(/\/api\/knowledge\/ask$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "client-knowledge-slow" }),
    }),
  );
  await page.route(/\/api\/knowledge\/runs\/client-knowledge-slow$/, (route) => {
    pollCalls += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "client-knowledge-slow",
        status: "running",
        answer_md: null,
        citations: [],
      }),
    });
  });

  await page.goto(`${CLIENT_BASE}/#/me/knowledge`);
  await page.getByPlaceholder("问个问题，AI 助理会找证据再回答").fill("长时间运行的问答");
  await page.getByRole("button", { name: "问" }).click();
  await expect.poll(() => pollCalls).toBe(2);
  await expect(page.getByText("AI 助理处理时间过长，请稍后重试。")).toBeVisible();
});

test("Knowledge search does not clear an in-flight assistant run", async ({ page }) => {
  await installClientMocks(page);
  await page.addInitScript(() => {
    (window as any).__YQGL_KNOWLEDGE_POLL_LIMIT__ = 50;
    (window as any).__YQGL_KNOWLEDGE_POLL_INTERVAL_MS__ = 100;
  });
  let pollCalls = 0;
  let searchCalls = 0;
  await page.route(/\/api\/knowledge\/ask$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "client-knowledge-busy" }),
    }),
  );
  await page.route(/\/api\/knowledge\/runs\/client-knowledge-busy$/, (route) => {
    pollCalls += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "client-knowledge-busy",
        status: "running",
        answer_md: null,
        citations: [],
      }),
    });
  });
  await page.route(/\/api\/knowledge\/search\?/, async (route) => {
    searchCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 80));
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ hits: [] }),
    });
  });

  await page.goto(`${CLIENT_BASE}/#/me/knowledge`);
  await page.getByPlaceholder("问个问题，AI 助理会找证据再回答").fill("长轮询忙态");
  await page.getByRole("button", { name: "问" }).click();
  await expect.poll(() => pollCalls).toBeGreaterThanOrEqual(1);
  await expect(page.getByPlaceholder("问个问题，AI 助理会找证据再回答")).toBeDisabled();
  await expect(page.getByRole("button", { name: "问" })).toBeDisabled();

  await page.getByPlaceholder("搜需求编号、会议标题、文件名、关键句…").fill("同时搜索");
  await page.getByRole("button", { name: "搜索" }).click();
  await expect.poll(() => searchCalls).toBe(1);
  await expect(page.getByText("没有命中")).toBeVisible();
  await expect(page.getByRole("button", { name: "问" })).toBeDisabled();
});

test("Knowledge route locks inputs and clears query-bound results", async ({ page }) => {
  await installClientMocks(page);
  const now = new Date().toISOString();
  const hit = {
    document_id: "client-search-hit",
    source_type: "requirement",
    source_id: "r-knowledge-hit",
    title: "旧关键词命中",
    source_url: "/r/r-knowledge-hit",
    line_no: 1,
    snippet: "旧关键词的搜索结果",
  };
  await page.route(/\/api\/knowledge\/search\?/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 160));
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ hits: [hit] }),
    });
  });
  await page.route(/\/api\/knowledge\/ask$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 160));
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "client-knowledge-locks" }),
    });
  });
  await page.route(/\/api\/knowledge\/runs\/client-knowledge-locks$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "client-knowledge-locks",
        status: "succeeded",
        answer_md: "锁定期间不会错位。",
        citations: [],
        created_at: now,
        updated_at: now,
      }),
    }),
  );

  await page.goto(`${CLIENT_BASE}/#/me/knowledge`);
  const searchInput = page.getByPlaceholder("搜需求编号、会议标题、文件名、关键句…");
  await searchInput.fill("旧关键词");
  await page.getByRole("button", { name: "搜索" }).click();
  await expect(searchInput).toBeDisabled();
  await expect(page.getByText("旧关键词命中")).toBeVisible();
  await searchInput.fill("新关键词");
  await expect(page.getByText("旧关键词命中")).toHaveCount(0);

  const askInput = page.getByPlaceholder("问个问题，AI 助理会找证据再回答");
  await askInput.fill("锁定问答输入");
  await page.getByRole("button", { name: "问" }).click();
  await expect(askInput).toBeDisabled();
  await expect(page.getByText("锁定期间不会错位。")).toBeVisible();
});

test("FloatingAssistant completes draft creation after closing the panel", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/`);
  await page.getByRole("button", { name: "AI 助理" }).click();
  await page.getByPlaceholder(/问我点什么/).fill("帮我新建一个需求");
  await page.getByRole("button", { name: "发送" }).click();
  const create = page.getByRole("button", { name: "新建为需求" });
  await expect(create).toBeVisible({ timeout: 5000 });
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_CREATE_REQUIREMENT__());
  await create.click();
  await page.getByRole("button", { name: "AI 助理" }).click();
  await expect(page).toHaveURL(/#\/r\/r-new\/clarify/, { timeout: 5000 });
  await expect(page.getByText("已创建草稿，进入澄清完善")).toBeVisible();
});

test("FloatingAssistant keeps draft creation alive while sending another message", async ({ page }) => {
  await installClientMocks(page);
  await page.unroute(/\/api\/assistant\/chat$/);
  let assistantCalls = 0;
  await page.route(/\/api\/assistant\/chat$/, async (route) => {
    assistantCalls += 1;
    const draft = assistantCalls === 1;
    await new Promise((resolve) => setTimeout(resolve, draft ? 80 : 20));
    await route.fulfill({
      status: 200,
      contentType: "text/plain",
      body: draft
        ? "event: parsed\n" +
          "data: {\"action\":\"draft_requirement\",\"payload\":{\"answer_md\":\"可以，我先整理成一条需求草稿。\",\"raw_description\":\"创建期间继续聊天\",\"title\":\"创建期间继续聊天\"}}\n\n" +
          "event: done\n" +
          "data: {}\n\n"
        : "event: parsed\n" +
          "data: {\"action\":\"answer\",\"payload\":{\"answer_md\":\"继续聊也不会取消创建。\"}}\n\n" +
          "event: done\n" +
          "data: {}\n\n",
    });
  });

  await page.goto(`${CLIENT_BASE}/#/`);
  await page.getByRole("button", { name: "AI 助理" }).click();
  await page.getByPlaceholder(/问我点什么/).fill("帮我新建一个需求");
  await page.getByRole("button", { name: "发送" }).click();
  const create = page.getByRole("button", { name: "新建为需求" });
  await expect(create).toBeVisible({ timeout: 5000 });
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_CREATE_REQUIREMENT__());
  await create.click();
  await page.getByPlaceholder(/问我点什么/).fill("创建时继续问一句");
  await page.getByRole("button", { name: "发送" }).click();

  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "create_requirement").length;
  }).toBe(1);
  await expect(page).toHaveURL(/#\/r\/r-new\/clarify/, { timeout: 5000 });
});

test("Settings serializes rapid sync mode saves and keeps the last intent", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_SET_CONFIG__());
  await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const byText = (text: string) => buttons.find((button) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;
    byText("关")?.click();
    byText("仅下载")?.click();
  });

  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "set_config").length;
  }).toBe(2);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  const configCalls = calls.filter((call: { cmd: string }) => call.cmd === "set_config");
  expect(configCalls[0].args.patch).toMatchObject({ drive_sync_mode: "off", drive_sync_enabled: false });
  expect(configCalls[1].args.patch).toMatchObject({ drive_sync_mode: "download", drive_sync_enabled: true });
  await expect(page.getByRole("button", { name: "仅下载" })).toHaveClass(/bg-accent/);
  await expect(page.getByRole("button", { name: "关", exact: true })).not.toHaveClass(/bg-accent/);
});

test("Settings rejects blank sync roots and keeps previous values", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  const syncRoot = page.getByLabel("需求工作目录");
  const driveRoot = page.getByLabel("项目网盘目录");
  await syncRoot.fill("   ");
  await syncRoot.blur();
  await expect(syncRoot).toHaveValue("D:\\YQGL-Work");
  await driveRoot.fill("");
  await driveRoot.blur();
  await expect(driveRoot).toHaveValue("D:\\YQGL-Work\\ProjectDrive");
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: { patch?: Record<string, unknown> } }) =>
    call.cmd === "set_config" && ("sync_root" in (call.args?.patch || {}) || "drive_sync_root" in (call.args?.patch || {})),
  )).toHaveLength(0);
});

test("Settings reverts drive pause switch when save fails", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  const pause = page.getByLabel("暂时停止同步");
  await expect(pause).not.toBeChecked();

  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_SET_CONFIG__());
  await pause.click();

  await expect(page.getByText("保存失败")).toBeVisible();
  await expect(pause).not.toBeChecked();
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.some((call: { cmd: string; args?: { patch?: Record<string, unknown> } }) =>
    call.cmd === "set_config" && call.args?.patch?.drive_sync_paused === true,
  )).toBe(true);
});

test("Settings reverts edited text fields when save fails", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();

  const nickname = page.getByLabel("昵称");
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_SET_CONFIG__());
  await nickname.fill("坏昵称");
  await nickname.blur();
  await expect(page.getByText("保存失败").first()).toBeVisible();
  await expect(nickname).toHaveValue("小光");

  const syncRoot = page.getByLabel("需求工作目录");
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_SET_CONFIG__());
  await syncRoot.fill("D:\\Broken");
  await syncRoot.blur();
  await expect(page.getByText("保存失败").first()).toBeVisible();
  await expect(syncRoot).toHaveValue("D:\\YQGL-Work");

  const driveRoot = page.getByLabel("项目网盘目录");
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_SET_CONFIG__());
  await driveRoot.fill("D:\\BrokenDrive");
  await driveRoot.blur();
  await expect(page.getByText("保存失败").first()).toBeVisible();
  await expect(driveRoot).toHaveValue("D:\\YQGL-Work\\ProjectDrive");
});

test("Settings admin project creation ignores fast duplicate clicks", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("yqgl.testAdmin", "1"));
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.locator("h2", { hasText: "管理员" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_CREATE_PROJECT__());
  await page.getByPlaceholder("项目名（例：客户端重构）").fill("管理员重复点击项目");
  await page.getByPlaceholder("slug (例：client)").fill("admin-dup-project");
  await page.getByRole("button", { name: "新建", exact: true }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });

  await expect(page.getByText("管理员重复点击项目", { exact: true })).toBeVisible({ timeout: 5000 });
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "create_project")).toHaveLength(1);
});

test("Settings admin user update does not toast after leaving", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("yqgl.testAdmin", "1"));
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.locator("h2", { hasText: "管理员" })).toBeVisible();
  await expect(page.getByText("小杨", { exact: true })).toBeVisible();

  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_SET_USER_ADMIN__());
  await page.getByRole("button", { name: "设为管理员" }).first().click();
  await page.goto(`${CLIENT_BASE}/#/`);
  await expect(page.getByRole("heading", { name: "公共池", exact: true })).toBeVisible();
  await page.waitForTimeout(820);

  await expect(page.getByText("小杨 已设为管理员")).toHaveCount(0);
  await expect(page.getByText("更新失败")).toHaveCount(0);
});

test("Settings admin requirement delete does not toast after leaving", async ({ page }) => {
  page.on("dialog", (dialog) => dialog.accept());
  await page.addInitScript(() => localStorage.setItem("yqgl.testAdmin", "1"));
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.locator("h2", { hasText: "管理员" })).toBeVisible();
  const deleteSection = page.locator("section").filter({ has: page.getByRole("heading", { name: "删除需求" }) });
  await deleteSection.getByPlaceholder(/DEMO-001/).fill("CLI-007");

  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_DELETE__());
  await deleteSection.getByRole("button", { name: "删除" }).click();
  await page.goto(`${CLIENT_BASE}/#/`);
  await expect(page.getByRole("heading", { name: "公共池", exact: true })).toBeVisible();
  await page.waitForTimeout(820);

  await expect(page.getByText("已删除")).toHaveCount(0);
  await expect(page.getByText("删除失败")).toHaveCount(0);
});

test("Onboarding prevents duplicate device registration on fast double click", async ({ page }) => {
  await installClientMocks(page, { onboarding: true });
  await page.goto(`${CLIENT_BASE}/#/onboarding`);
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toBeVisible();
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByText("服务器可达")).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByPlaceholder(/昵称/).fill("双击用户");
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_REGISTER_DEVICE__());
  await page.getByRole("button", { name: "下一步" }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect(page.getByPlaceholder(/昵称/)).toBeDisabled();
  await expect(page.getByText("文件放哪")).toBeVisible({ timeout: 5000 });
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "register_device")).toHaveLength(1);
});

test("Onboarding invalidates tested server when endpoint changes", async ({ page }) => {
  await installClientMocks(page, { onboarding: true });
  await page.goto(`${CLIENT_BASE}/#/onboarding`);
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toBeVisible();
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByText("服务器可达")).toBeVisible();
  await expect(page.getByRole("button", { name: "下一步" })).toBeEnabled();
  await page.getByPlaceholder("例 192.168.5.53").fill("192.168.5.54");
  await expect(page.getByText("服务器可达")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "下一步" })).toBeDisabled();
});

test("Onboarding disables step navigation while registration is pending", async ({ page }) => {
  await installClientMocks(page, { onboarding: true });
  await page.goto(`${CLIENT_BASE}/#/onboarding`);
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toBeVisible();
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByText("服务器可达")).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByPlaceholder(/昵称/).fill("慢注册用户");
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_REGISTER_DEVICE__());
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("button", { name: "上一步" })).toBeDisabled();
  await expect(page.getByText("文件放哪")).toBeVisible({ timeout: 5000 });
});

test("Onboarding locks file settings while final save is pending", async ({ page }) => {
  await installClientMocks(page, { onboarding: true });
  await page.goto(`${CLIENT_BASE}/#/onboarding`);
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toBeVisible();
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByText("服务器可达")).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByPlaceholder(/昵称/).fill("保存锁定用户");
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByText("本地工作目录")).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_SET_CONFIG__());
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.locator("input").first()).toBeDisabled();
  await expect(page.getByRole("button", { name: "关", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "仅下载" })).toBeDisabled();
  await expect(page.getByText("全部就绪")).toBeVisible({ timeout: 5000 });
});

test("Onboarding blocks blank work directory before final save", async ({ page }) => {
  await installClientMocks(page, { onboarding: true });
  await page.goto(`${CLIENT_BASE}/#/onboarding`);
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toBeVisible();
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByText("服务器可达")).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByPlaceholder(/昵称/).fill("目录用户");
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByText("本地工作目录")).toBeVisible();
  await page.locator("input").first().fill("   ");
  await expect(page.getByRole("button", { name: "下一步" })).toBeDisabled();
});

test("Onboarding opens the main shell after completion without app reload", async ({ page }) => {
  await installClientMocks(page, { onboarding: true });
  await page.goto(`${CLIENT_BASE}/#/onboarding`);
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toBeVisible();
  await page.getByRole("button", { name: "测试连接" }).click();
  await expect(page.getByText("服务器可达")).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByPlaceholder(/昵称/).fill("完成用户");
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByText("本地工作目录")).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByText("全部就绪")).toBeVisible();
  await page.getByRole("button", { name: /打开主窗口/ }).click();
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.getByRole("heading", { name: "公共池", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "欢迎来到需求管理大师" })).toHaveCount(0);
});

test("tray actions navigate to visible client entry points", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/`);
  await expect(page.locator("body")).toContainText("需求");

  await page.evaluate(() => (window as any).__YQGL_EMIT__("tray-action", { action: "avail_custom" }));
  await expect(page).toHaveURL(/#\/settings/);
  await expect(page.getByRole("heading", { name: /设置/ })).toBeVisible();

  await page.evaluate(() => (window as any).__YQGL_EMIT__("tray-action", { action: "sync_drive" }));
  await expect(page).toHaveURL(/#\/p/);
  await expect(page.getByRole("heading", { name: /项目网盘/ })).toBeVisible();
  await page.getByRole("button", { name: /客户端项目/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/p\/p1/);
  await expect(page.getByRole("button", { name: /同步到本地/ })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_EMIT__("drive-upload-progress", {
    req_id: "other-project",
    phase: "chunk",
    sent: 50,
    total: 100,
  }));
  await expect(page.getByText("上传中")).toHaveCount(0);
  await page.evaluate(() => (window as any).__YQGL_EMIT__("drive-upload-progress", {
    req_id: "p1",
    phase: "chunk",
    sent: 50,
    total: 100,
  }));
  await expect(page.getByText("上传中")).toHaveCount(0);
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.some((call: { cmd: string }) => call.cmd === "trigger_drive_sync");
  }).toBe(true);

  await page.goto(`${CLIENT_BASE}/#/`);
  await page.keyboard.press("Control+2");
  await expect(page.getByRole("heading", { name: "派活台" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_EMIT__("tray-action", { action: "do_deliver" }));
  await expect(page).toHaveURL(/#\/\?tab=mine/);
  await expect(page.getByRole("heading", { name: "派给我的" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "派活台" })).toHaveCount(0);
});

test("Settings writes availability through the backend-backed command", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await page.getByRole("button", { name: "忙碌" }).click();
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.some((call: { cmd: string; args?: Record<string, unknown> }) =>
      call.cmd === "set_availability_status" && call.args?.status === "busy"
    );
  }).toBe(true);
  const badLocalOnlyWrites = await page.evaluate(() =>
    (window as any).__YQGL_CALLS__.filter((call: { cmd: string; args?: { patch?: Record<string, unknown> } }) =>
      call.cmd === "set_config" && call.args?.patch?.availability_status
    ).length
  );
  expect(badLocalOnlyWrites).toBe(0);
});

test("Settings reconnect clears stale server token and registers a fresh device", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();

  await page.getByTestId("settings-server-ip").fill("192.168.5.54");
  await page.getByTestId("settings-server-reconnect").click();

  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.some((call: { cmd: string }) => call.cmd === "register_device");
  }).toBe(true);

  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  const reconnectSetConfigIndex = calls.findIndex((call: { cmd: string; args?: { patch?: Record<string, unknown> } }) =>
    call.cmd === "set_config" && call.args?.patch?.server_ip === "192.168.5.54"
  );
  expect(reconnectSetConfigIndex).toBeGreaterThanOrEqual(0);
  expect(calls[reconnectSetConfigIndex].args.patch).toMatchObject({
    server_ip: "192.168.5.54",
    server_port: 8080,
    server_url: "",
    cookie_token: "",
    client_token: "",
  });
  expect(calls.slice(reconnectSetConfigIndex + 1).some((call: { cmd: string }) => call.cmd === "identify")).toBe(true);
  expect(calls.slice(reconnectSetConfigIndex + 1).some((call: { cmd: string }) => call.cmd === "register_device")).toBe(true);
  expect(calls.slice(reconnectSetConfigIndex + 1).some((call: { cmd: string; args?: { patch?: Record<string, unknown> } }) =>
    call.cmd === "set_config" && call.args?.patch?.cookie_token === "session"
  )).toBe(true);
});

test("Settings rejects decimal server ports before reconnecting", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();

  await page.getByTestId("settings-server-port").fill("8080.5");
  await expect(page.getByTestId("settings-server-reconnect")).toBeDisabled();
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.some((call: { cmd: string; args?: { patch?: Record<string, unknown> } }) =>
    call.cmd === "set_config" && call.args?.patch?.server_port === 8080.5
  )).toBe(false);
});

test("App startup refreshes cached device token against the configured server", async ({ page }) => {
  await installClientMocks(page, { clientToken: "stale-token-from-old-server" });
  await page.goto(`${CLIENT_BASE}/#/`);

  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "register_device").length;
  }).toBe(1);

  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  const identifyIndex = calls.findIndex((call: { cmd: string }) => call.cmd === "identify");
  const registerIndex = calls.findIndex((call: { cmd: string }) => call.cmd === "register_device");
  expect(identifyIndex).toBeGreaterThanOrEqual(0);
  expect(registerIndex).toBeGreaterThan(identifyIndex);
});

test("App startup keeps a valid device token without registering duplicates", async ({ page }) => {
  await installClientMocks(page, { clientToken: "mock-client-token" });
  await page.goto(`${CLIENT_BASE}/#/`);

  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.some((call: { cmd: string }) => call.cmd === "validate_device");
  }).toBe(true);

  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "register_device")).toHaveLength(0);
});

test("ProjectDrive suppresses stale sync toast after project switch", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await page.goto(`${CLIENT_BASE}/#/p/p2`);
  await expect(page.getByRole("heading", { name: "备用项目" })).toBeVisible();
  await page.waitForTimeout(450);
  await expect(page.getByText("网盘同步完成")).toHaveCount(0);
});

test("ProjectDrive suppresses upload toast after leaving the route", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  await page.evaluate(() => {
    (window as any).__YQGL_SET_MOCK_OPEN_FILES__(["D:\\YQGL-Work\\ProjectDrive\\route-away.txt"]);
    (window as any).__YQGL_SLOW_NEXT_DRIVE_UPLOAD__();
  });
  await page.getByRole("button", { name: /上传文件/ }).first().click();
  await expect(page.getByText("上传中")).toBeVisible();
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  await page.waitForTimeout(820);
  await expect(page.getByText(/已上传 1 个文件/)).toHaveCount(0);
  await expect(page.getByText("上传失败")).toHaveCount(0);
});

test("ProjectDrive suppresses sync toast after leaving the route", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_DRIVE_SYNC__());
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await expect(page.getByText("同步中")).toBeVisible();
  await page.goto(`${CLIENT_BASE}/#/settings`);
  await expect(page.getByRole("heading", { name: "设置" })).toBeVisible();
  await page.waitForTimeout(820);
  await expect(page.getByText("网盘同步完成")).toHaveCount(0);
  await expect(page.getByText("同步失败")).toHaveCount(0);
});

test("ProjectDrive clears sync progress when sync fails", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_DRIVE_SYNC__());
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await expect(page.getByText("同步中")).toBeVisible();
  await expect(page.getByText("同步失败")).toBeVisible();
  await expect(page.getByText("同步中")).toHaveCount(0);
});

test("ProjectDrive ignores delayed sync progress after failure", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_DRIVE_SYNC_LATE_PROGRESS__());
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await expect(page.getByText("同步失败")).toBeVisible();
  await page.waitForTimeout(420);
  await expect(page.getByText("同步中")).toHaveCount(0);
});

test("ProjectDrive ignores stale same-project progress from previous sync after retry", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_FAIL_NEXT_DRIVE_SYNC_LATE_DONE__());
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await expect(page.getByText("同步失败")).toBeVisible();

  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_DRIVE_SYNC__());
  await page.getByRole("button", { name: /同步到本地/ }).click();
  await expect(page.getByText("12%")).toBeVisible();
  await page.waitForTimeout(260);
  await expect(page.getByText("12%")).toBeVisible();
  await expect(page.getByText("100%")).toHaveCount(0);
});

test("ProjectDrive serializes upload and local sync for the same project", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByRole("heading", { name: "客户端项目" })).toBeVisible();
  const syncButton = page.getByRole("button", { name: /同步到本地/ });
  const uploadButton = page.getByRole("button", { name: /上传文件/ }).first();

  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_DRIVE_SYNC__());
  await syncButton.click();
  await expect(page.getByText("同步中")).toBeVisible();
  await expect(uploadButton).toBeDisabled();
  await uploadButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "upload_drive_item").length;
  }).toBe(0);
  await expect(page.getByText("同步中")).toHaveCount(0, { timeout: 2000 });

  await page.evaluate(() => {
    (window as any).__YQGL_SET_MOCK_OPEN_FILES__(["D:\\YQGL-Work\\ProjectDrive\\pending-drive.txt"]);
    (window as any).__YQGL_SLOW_NEXT_DRIVE_UPLOAD__();
  });
  await uploadButton.click();
  await expect(page.getByText("上传中")).toBeVisible();
  await expect(syncButton).toBeDisabled();
  await syncButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "trigger_drive_sync").length;
  }).toBe(1);
  await expect(page.getByText("上传中")).toHaveCount(0, { timeout: 2500 });
  await expect(syncButton).toBeEnabled();
  await syncButton.click();
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.filter((call: { cmd: string }) => call.cmd === "trigger_drive_sync").length;
  }).toBe(2);
});

test("ProjectDrive keeps new delivery download loading after old download finishes", async ({ page }) => {
  await installClientMocks(page);
  const deliveryA = {
    delivery_id: "delivery-a",
    requirement_id: "req-a",
    requirement_code: "A-1",
    requirement_title: "旧项目交付",
    requirement_status: "delivered",
    round: 1,
    package_size: 2048,
    file_count: 2,
    submitted_by_nickname: "小光",
    created_at: now,
  };
  const deliveryB = {
    delivery_id: "delivery-b",
    requirement_id: "req-b",
    requirement_code: "B-1",
    requirement_title: "新项目交付",
    requirement_status: "delivered",
    round: 1,
    package_size: 4096,
    file_count: 3,
    submitted_by_nickname: "小光",
    created_at: now,
  };
  await page.route(/\/api\/projects\/p1\/deliveries.*/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([deliveryA]) });
  });
  await page.route(/\/api\/projects\/p2\/deliveries.*/, async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([deliveryB]) });
  });

  await page.goto(`${CLIENT_BASE}/#/p/p1`);
  await expect(page.getByText("旧项目交付")).toBeVisible();
  await page.getByRole("button", { name: "下载" }).click();
  await expect(page.getByRole("button", { name: "下载" })).toBeDisabled();

  await page.goto(`${CLIENT_BASE}/#/p/p2`);
  await expect(page.getByText("新项目交付")).toBeVisible();
  await page.getByRole("button", { name: "下载" }).click();
  await expect(page.getByRole("button", { name: "下载" })).toBeDisabled();
  await page.waitForTimeout(430);
  await expect(page.getByRole("button", { name: "下载" })).toBeDisabled();
});

test("ProjectMeetings shows failed job reason instead of pending placeholders", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await expect(page.getByText("处理失败", { exact: true })).toBeVisible();
  await expect(page.getByText(/ASR 没有返回可用文本/)).toBeVisible();
  await expect(page.getByText("转写失败，未生成可用文本。")).toBeVisible();
  await expect(page.getByText("处理失败，未生成会议纪要。")).toBeVisible();
  await expect(page.getByText("还在把声音变成文字…")).toHaveCount(0);
  await expect(page.getByText("纪要生成中…")).toHaveCount(0);
});

test("ProjectMeetings exposes retry for confirmed insights without created requirements", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await expect(page.getByText("创建中", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试创建需求" })).toHaveCount(2);
  await page.getByRole("button", { name: "重试创建需求" }).first().click();
  await expect(page.getByRole("button", { name: "去澄清" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试创建需求" })).toHaveCount(0);
  await page.locator("button", { hasText: "第二会议" }).click();
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await page.locator("button", { hasText: "失败会议" }).click();
  await expect(page.getByRole("button", { name: "去澄清" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试创建需求" })).toHaveCount(0);
});

test("ProjectMeetings refreshes current instance when upload finishes after remount", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: "remount.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("upload after remount"),
  });
  await page.goto(`${CLIENT_BASE}/#/p/p2/meetings`);
  await expect(page.getByRole("heading", { name: "备用项目" })).toBeVisible();
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByText("上传中")).toBeVisible();
  await expect(page.getByRole("heading", { name: "跨页面上传完成会议", exact: true })).toBeVisible({ timeout: 5000 });
  await expect(page.getByText("上传中")).toHaveCount(0);
});

test("ProjectMeetings upload picker is reachable by keyboard", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  const uploadTarget = page.getByRole("button", { name: /选择音频/ });
  await uploadTarget.focus();
  await expect(uploadTarget).toBeFocused();

  const chooserPromise = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: "keyboard-upload.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("keyboard meeting"),
  });

  await expect(page.getByRole("heading", { name: "跨页面上传完成会议", exact: true })).toBeVisible({ timeout: 5000 });
  await expect(page.getByText("上传中")).toHaveCount(0);
});

test("ProjectMeetings keeps selected meeting when upload reload finishes", async ({ page }) => {
  await installClientMocks(page);
  const now = new Date().toISOString();
  const failedMeeting = {
    id: "m-failed",
    project_id: "p1",
    requirement_id: null,
    title: "失败会议",
    audio_filename: "bad-audio.webm",
    audio_mime: "audio/webm",
    audio_size_bytes: 2048,
    transcript_text: null,
    minutes_md: null,
    status: "failed",
    job_id: "job-meeting-failed",
    uploaded_by_nickname: "小光",
    insights: [],
    created_at: now,
    updated_at: now,
  };
  const secondMeeting = {
    id: "m-ready",
    project_id: "p1",
    requirement_id: null,
    title: "第二会议",
    audio_filename: "ok.txt",
    audio_mime: "text/plain",
    audio_size_bytes: 128,
    transcript_text: "第二会议转写",
    minutes_md: "第二会议纪要",
    status: "ready",
    job_id: null,
    uploaded_by_nickname: "小光",
    insights: [],
    created_at: now,
    updated_at: now,
  };
  const uploadedMeeting = {
    id: "m-uploaded",
    project_id: "p1",
    requirement_id: null,
    title: "跨页面上传完成会议",
    audio_filename: "remount.txt",
    audio_mime: "text/plain",
    audio_size_bytes: 128,
    transcript_text: "上传完成后的转写",
    minutes_md: "上传完成后的纪要",
    status: "ready",
    job_id: null,
    uploaded_by_nickname: "小光",
    insights: [],
    created_at: now,
    updated_at: now,
  };
  let uploadFinalized = false;
  await page.unroute(/\/api\/projects\/p1\/meetings$/);
  await page.route(/\/api\/projects\/p1\/meetings$/, async (route) => {
    if (uploadFinalized) await new Promise((resolve) => setTimeout(resolve, 350));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(uploadFinalized ? [uploadedMeeting, failedMeeting, secondMeeting] : [failedMeeting, secondMeeting]),
    });
  });
  await page.unroute(/\/api\/projects\/p1\/meetings\/upload\/upload-remount\/finalize$/);
  await page.route(/\/api\/projects\/p1\/meetings\/upload\/upload-remount\/finalize$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 420));
    uploadFinalized = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(uploadedMeeting),
    });
  });

  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: "remount.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("upload focus guard"),
  });
  await expect(page.getByRole("heading", { name: "跨页面上传完成会议", exact: true })).toBeVisible({ timeout: 5000 });
  await page.locator("button", { hasText: "第二会议" }).click();
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await page.waitForTimeout(450);
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "跨页面上传完成会议", exact: true })).toHaveCount(0);
});

test("ProjectMeetings clears stale meeting when project route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await page.getByPlaceholder("会议标题（不写就用文件名）").fill("旧项目会议标题");
  await page.goto(`${CLIENT_BASE}/#/p/p2/meetings`);
  await expect(page.getByRole("heading", { name: "备用项目" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toHaveCount(0);
  await expect(page.getByText("还没有会议录音，点上方上传试一下。")).toBeVisible();
  await expect(page.getByPlaceholder("会议标题（不写就用文件名）")).toHaveValue("");
});

test("ProjectMeetings ignores stale insight action after project route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "进入评估" }).click();
  await page.goto(`${CLIENT_BASE}/#/p/p2/meetings`);
  await expect(page.getByRole("heading", { name: "备用项目" })).toBeVisible();
  await page.waitForTimeout(620);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toHaveCount(0);
  await expect(page.getByText("跟进失败会议")).toHaveCount(0);
  await expect(page.getByText("还没有会议录音，点上方上传试一下。")).toBeVisible();
});

test("ProjectMeetings ignores stale insight action after switching meetings", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "进入评估" }).click();
  await page.locator("button", { hasText: "第二会议" }).click();
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await page.waitForTimeout(620);
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toHaveCount(0);
});

test("ProjectMeetings ignores stale insight error after switching meetings", async ({ page }) => {
  await installClientMocks(page);
  await page.route(/\/api\/meeting-insights\/insight-1\/confirm$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 240));
    await route.fulfill({ status: 500, contentType: "text/plain", body: "old insight failed" });
  });
  await page.goto(`${CLIENT_BASE}/#/p/p1/meetings`);
  await expect(page.getByRole("heading", { name: "失败会议", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "进入评估" }).click();
  await page.locator("button", { hasText: "第二会议" }).click();
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await page.waitForTimeout(620);
  await expect(page.getByText(/old insight failed/)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
});

test("Clarify summary delivery does not navigate after route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary/clarify`);
  await expect(page.getByRole("heading", { name: "最终可投递需求" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_SUMMARY_DELIVER__());
  await page.getByRole("button", { name: "投递给负责人" }).click();
  await page.evaluate(() => { window.location.hash = "#/r/r-ready"; });
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.waitForTimeout(650);
  await expect(page).toHaveURL(/#\/r\/r-ready/);
  await expect(page.getByText("已投递")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
});

test("Clarify blocks stale summary action immediately after hash route changes", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-summary/clarify`);
  await expect(page.getByRole("heading", { name: "最终可投递需求" })).toBeVisible();
  await expect(page.getByRole("button", { name: "投递给负责人" })).toBeVisible();
  const clicked = await page.evaluate(() => {
    window.location.hash = "#/r/r-ready/clarify";
    const button = Array.from(document.querySelectorAll("button"))
      .find((item) => item.textContent?.includes("投递给负责人")) as HTMLButtonElement | undefined;
    button?.click();
    return !!button;
  });
  expect(clicked).toBe(true);
  await expect(page.getByRole("heading", { name: "最终可投递需求" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: Record<string, unknown> }) =>
    ["patch_schedule", "submit_requirement", "auto_process"].includes(call.cmd) && call.args?.reqId === "r-summary",
  )).toHaveLength(0);
});

test("Clarify shows retry when initial load fails", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-load-fail/clarify`);
  await expect(page.getByRole("heading", { name: "加载澄清页失败" })).toBeVisible();
  await expect(page.getByText("clarify load failed").first()).toBeVisible();
  await expect(page.getByText("加载中")).toHaveCount(0);
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("heading", { name: "失败后可重试需求" })).toBeVisible();
});

test("SpeakButton clears stale local busy after another TTS request wins", async ({ page }) => {
  await page.addInitScript(() => {
    class FakeAudio {
      onended: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onplay: (() => void) | null = null;
      currentTime = 0;
      constructor(_src?: string) {}
      async play() {
        this.onplay?.();
        setTimeout(() => this.onended?.(), 0);
      }
      pause() {
        this.onpause?.();
      }
    }
    (window as any).Audio = FakeAudio;
  });
  let releaseFirst!: () => void;
  const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let ttsCalls = 0;
  await page.route("**/api/voice/tts", async (route) => {
    ttsCalls += 1;
    if (ttsCalls === 1) await firstMayFinish;
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: Buffer.from("fake audio"),
    });
  });

  await page.goto(`${CLIENT_BASE}/`);
  await page.evaluate(async () => {
    document.body.innerHTML = '<div id="speak-root"></div>';
    const React = (await import("/@id/react")).default;
    const ReactDOM = (await import("/@id/react-dom/client")).default;
    const { SpeakButton } = await import("/src/components/SpeakButton.tsx");
    ReactDOM.createRoot(document.getElementById("speak-root")!).render(
      React.createElement("div", {},
        React.createElement(SpeakButton, { text: "第一句朗读" }),
        React.createElement(SpeakButton, { text: "第二句朗读" }),
      ),
    );
  });
  const speakButtons = page.locator('button[title^="朗读"]');
  await expect(speakButtons).toHaveCount(2);

  await speakButtons.nth(0).click();
  await expect.poll(() => ttsCalls).toBe(1);
  await expect(speakButtons.nth(0)).toBeDisabled();
  await speakButtons.nth(1).click();
  await expect.poll(() => ttsCalls).toBe(2);
  releaseFirst();
  await expect(speakButtons.nth(0)).toBeEnabled();
});

test("SpeakButton prevents duplicate TTS requests on fast double click", async ({ page }) => {
  await page.addInitScript(() => {
    class FakeAudio {
      onended: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onplay: (() => void) | null = null;
      currentTime = 0;
      constructor(_src?: string) {}
      async play() {
        this.onplay?.();
        setTimeout(() => this.onended?.(), 0);
      }
      pause() {
        this.onpause?.();
      }
    }
    (window as any).Audio = FakeAudio;
  });
  let ttsCalls = 0;
  await page.route("**/api/voice/tts", async (route) => {
    ttsCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: Buffer.from("fake audio"),
    });
  });

  await page.goto(`${CLIENT_BASE}/`);
  await page.evaluate(async () => {
    document.body.innerHTML = '<div id="speak-root"></div>';
    const React = (await import("/@id/react")).default;
    const ReactDOM = (await import("/@id/react-dom/client")).default;
    const { SpeakButton } = await import("/src/components/SpeakButton.tsx");
    ReactDOM.createRoot(document.getElementById("speak-root")!).render(
      React.createElement(SpeakButton, { text: "同一按钮不能重复请求" }),
    );
  });
  const speakButtons = page.locator('button[title^="朗读"]');
  await expect(speakButtons).toHaveCount(1);

  await speakButtons.first().evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => ttsCalls).toBe(1);
  await page.waitForTimeout(260);
  expect(ttsCalls).toBe(1);
  await expect(speakButtons.first()).toBeEnabled();
});

test("SpeakButton times out a stuck TTS request and releases busy state", async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__YQGL_TTS_TIMEOUT_MS__ = 20;
  });
  let ttsCalls = 0;
  await page.route("**/api/voice/tts", async (route) => {
    ttsCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: Buffer.from("late audio"),
    }).catch(() => {});
  });

  await page.goto(`${CLIENT_BASE}/`);
  await page.evaluate(async () => {
    document.body.innerHTML = '<div id="speak-root"></div>';
    const React = (await import("/@id/react")).default;
    const ReactDOM = (await import("/@id/react-dom/client")).default;
    const { SpeakButton } = await import("/src/components/SpeakButton.tsx");
    ReactDOM.createRoot(document.getElementById("speak-root")!).render(
      React.createElement(SpeakButton, { text: "卡住的朗读请求" }),
    );
  });
  const speak = page.locator('button[title^="朗读"]').first();
  await speak.click();
  await expect.poll(() => ttsCalls).toBe(1);
  await expect(speak).toBeEnabled();
  await expect(page.getByLabel("朗读服务响应超时，请稍后重试。")).toBeVisible();
});

test("SpeakButton autoplay recovers from StrictMode effect replay", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("yqgl.settings.v1", JSON.stringify({ ttsAutoplay: true, ttsVoice: "male" }));
    (window as any).__YQGL_TTS_PLAYED__ = 0;
    class FakeAudio {
      onended: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onplay: (() => void) | null = null;
      currentTime = 0;
      constructor(_src?: string) {}
      async play() {
        (window as any).__YQGL_TTS_PLAYED__ += 1;
        this.onplay?.();
        setTimeout(() => this.onended?.(), 0);
      }
      pause() {
        this.onpause?.();
      }
    }
    (window as any).Audio = FakeAudio;
  });
  await page.route("**/api/voice/tts", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 180));
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: Buffer.from("fake audio"),
    }).catch(() => {});
  });

  await page.goto(`${CLIENT_BASE}/`);
  await page.evaluate(async () => {
    document.body.innerHTML = '<div id="speak-root"></div>';
    const React = (await import("/@id/react")).default;
    const ReactDOM = (await import("/@id/react-dom/client")).default;
    const { SpeakButton } = await import("/src/components/SpeakButton.tsx");
    ReactDOM.createRoot(document.getElementById("speak-root")!).render(
      React.createElement(React.StrictMode, {},
        React.createElement(SpeakButton, { text: "自动朗读不能卡住", autoTriggerKey: "strict-autoplay" }),
      ),
    );
  });
  await expect.poll(() => page.evaluate(() => (window as any).__YQGL_TTS_PLAYED__ ?? 0)).toBeGreaterThan(0);
  await expect(page.locator('button[title^="朗读"]').first()).toBeEnabled();
});

test("SpeakButton clears the previous owner when another button starts", async ({ page }) => {
  await page.addInitScript(() => {
    class FakeAudio {
      onended: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onplay: (() => void) | null = null;
      currentTime = 0;
      constructor(_src?: string) {}
      async play() {
        this.onplay?.();
      }
      pause() {
        this.onpause?.();
      }
    }
    (window as any).Audio = FakeAudio;
  });
  await page.route("**/api/voice/tts", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: Buffer.from("fake audio") }),
  );

  await page.goto(`${CLIENT_BASE}/`);
  await page.evaluate(async () => {
    document.body.innerHTML = '<div id="speak-root"></div>';
    const React = (await import("/@id/react")).default;
    const ReactDOM = (await import("/@id/react-dom/client")).default;
    const { SpeakButton } = await import("/src/components/SpeakButton.tsx");
    ReactDOM.createRoot(document.getElementById("speak-root")!).render(
      React.createElement("div", {},
        React.createElement(SpeakButton, { text: "第一段朗读" }),
        React.createElement(SpeakButton, { text: "第二段朗读" }),
      ),
    );
  });
  const speakButtons = page.locator('button[title^="朗读"]');
  await expect(speakButtons).toHaveCount(2);
  await speakButtons.nth(0).click();
  await expect(speakButtons.nth(0)).toHaveAttribute("aria-label", "停止朗读");
  await speakButtons.nth(1).click();
  await expect(speakButtons.nth(0)).toHaveAttribute("aria-label", "朗读");
  await expect(speakButtons.nth(1)).toHaveAttribute("aria-label", "停止朗读");
});

test("VoiceButton times out a stuck ASR request and releases busy state", async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__YQGL_ASR_TIMEOUT_MS__ = 20;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop() {} }],
        }),
      },
    });
    class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor(_stream: unknown, _options?: unknown) {}
      start() {}
      stop() {
        this.ondataavailable?.({ data: new Blob(["voice"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    (window as any).MediaRecorder = FakeMediaRecorder;
  });
  let asrCalls = 0;
  await page.route("**/api/voice/transcribe", async (route) => {
    asrCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "late text" }),
    }).catch(() => {});
  });

  await page.goto(`${CLIENT_BASE}/`);
  await page.evaluate(async () => {
    document.body.innerHTML = '<div id="voice-root"></div>';
    const React = (await import("/@id/react")).default;
    const ReactDOM = (await import("/@id/react-dom/client")).default;
    const { VoiceButton } = await import("/src/components/VoiceButton.tsx");
    ReactDOM.createRoot(document.getElementById("voice-root")!).render(
      React.createElement(VoiceButton, { onText: (text: string) => { (window as any).__YQGL_VOICE_TEXT__ = text; } }),
    );
  });
  const voice = page.getByRole("button", { name: /按住说话/ });
  await voice.dispatchEvent("pointerdown");
  await expect(page.getByRole("button", { name: /松手停止/ })).toBeVisible();
  await page.getByRole("button", { name: /松手停止/ }).dispatchEvent("pointerup");
  await expect.poll(() => asrCalls).toBe(1);
  await expect(page.getByRole("button", { name: /按住说话/ })).toBeEnabled();
  await expect(page.getByText("语音服务响应超时，请稍后重试。")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__YQGL_VOICE_TEXT__ ?? "")).toBe("");
});

test("Hub prevents duplicate claim requests on fast double click", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/`);
  await expect(page.getByRole("heading", { name: "公共池", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  const claimButton = page.getByRole("button", { name: "接单", exact: true });
  await claimButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(420);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: Record<string, unknown> }) =>
    call.cmd === "claim" && call.args?.reqId === "r-ready",
  )).toHaveLength(1);
});

test("Hub prevents duplicate start-doing requests on fast double click", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/?tab=mine`);
  await expect(page.getByRole("heading", { name: "派给我的", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "开始做双击验证" })).toBeVisible();
  const startButton = page.getByRole("button", { name: "开始做", exact: true });
  await startButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(420);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string; args?: Record<string, unknown> }) =>
    call.cmd === "patch_status" && call.args?.reqId === "r-claimed",
  )).toHaveLength(1);
});

test("NewRequirement admin skip AI ignores stale completion after route changes", async ({ page }) => {
  page.on("dialog", (dialog) => dialog.accept());
  await page.addInitScript(() => window.localStorage.setItem("yqgl.testAdmin", "1"));
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/new`);
  await expect(page.getByRole("heading", { name: "归属项目" })).toBeVisible();

  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "想说的事" })).toBeVisible();
  await page.getByPlaceholder(/比如/).fill("管理员跳过 AI 后离开页面，旧完成不能把路由拉回来。");
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "谁来做" })).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "截止时间" })).toBeVisible();
  await page.getByLabel("截止时间（必填）").fill("2026-06-01T10:00");
  await page.getByRole("button", { name: "保存并继续" }).click();
  await expect(page.getByRole("heading", { name: "附件" })).toBeVisible();
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(page.getByRole("heading", { name: "投递" })).toBeVisible();

  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_FINALIZE_SUBMIT__());
  await page.getByRole("button", { name: /跳过 AI 直接投递/ }).click();
  await page.goto(`${CLIENT_BASE}/#/r/r-ready`);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.waitForTimeout(700);
  await expect(page).toHaveURL(/#\/r\/r-ready/);
  await expect(page.getByText("已投递（跳过 AI）")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
});

test("ActionRailDispatch prevents duplicate accept requests on fast double click", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-delivered`);
  await expect(page.getByRole("heading", { name: "派活验收双击验证" })).toBeVisible();
  await page.getByRole("button", { name: "通过", exact: true }).click();
  const confirm = page.getByRole("button", { name: "确认通过" });
  await expect(confirm).toBeVisible();
  await confirm.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(420);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "accept_requirement")).toHaveLength(1);
});

test("ActionRailDispatch keeps accept modal locked while pending", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-delivered`);
  await expect(page.getByRole("heading", { name: "派活验收双击验证" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_ACCEPT__());
  await page.getByRole("button", { name: "通过", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "确认通过" }).click();
  await expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "通过", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "打回返工", exact: true }).first()).toBeDisabled();
  await expect(page.getByRole("button", { name: "打开本地目录" }).first()).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(760);
  await expect(dialog).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "accept_requirement")).toHaveLength(1);
});

test("ActionRailDispatch keeps revision modal locked while pending", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/r/r-delivered`);
  await expect(page.getByRole("heading", { name: "派活验收双击验证" })).toBeVisible();
  await page.evaluate(() => (window as any).__YQGL_SLOW_NEXT_REVISION__());
  await page.getByRole("button", { name: "打回返工", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.getByLabel("需要返工的部分（必填）").fill("交付内容还需要补一版验收截图。");
  await dialog.getByRole("button", { name: "打回返工" }).click();
  await expect(dialog.getByRole("button", { name: "取消" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "通过", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "打开本地目录" }).first()).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(dialog).toBeVisible();
  await page.waitForTimeout(760);
  await expect(dialog).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
  expect(calls.filter((call: { cmd: string }) => call.cmd === "request_revision")).toHaveLength(1);
});

test("interactive card does not steal keyboard events from nested action buttons", async ({ page }) => {
  await installClientMocks(page);
  await page.goto(`${CLIENT_BASE}/#/`);
  await expect(page.getByRole("heading", { name: "公共池", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "公共池键盘接单验证" })).toBeVisible();
  await page.getByRole("button", { name: "接单", exact: true }).focus();
  await page.keyboard.press("Space");
  await expect(page).not.toHaveURL(/#\/r\/r-ready/);
  await expect.poll(async () => {
    const calls = await page.evaluate(() => (window as any).__YQGL_CALLS__);
    return calls.some((call: { cmd: string; args?: Record<string, unknown> }) =>
      call.cmd === "claim" && call.args?.reqId === "r-ready",
    );
  }).toBe(true);
});
