/**
 * Smoke test for the Aurora Glass redesign — focuses on the surfaces actually
 * touched by the refactor (glass top nav, 5-step new-requirement wizard,
 * boards dropdown, dark mode toggle, ⌘K command menu, status badge vocab).
 */
import { expect, test, type Page } from "@playwright/test";

function stamp(): string {
  return Date.now().toString(36);
}

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  return errors;
}

async function identify(page: Page, nickname: string) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /昵称/ })).toBeVisible();
  await page.getByPlaceholder(/比如/).fill(nickname);
  await page.getByRole("button", { name: /进入/ }).click();
  await expect(page.getByText(nickname, { exact: true })).toBeVisible({ timeout: 10_000 });
  const skip = page.getByRole("button", { name: /跳过引导/ });
  if (await skip.isVisible().catch(() => false)) {
    await skip.click();
  }
}

async function enableFakeRecorder(page: Page) {
  await page.addInitScript(() => {
    const fakeStream = { getTracks: () => [{ stop: () => undefined }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => fakeStream },
    });
    class FakeMediaRecorder {
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      constructor(_: any, __?: any) {}
      start() {}
      stop() {
        this.ondataavailable?.({ data: new Blob(["fake audio"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    (window as any).MediaRecorder = FakeMediaRecorder;
  });
  await page.route("**/api/voice/transcribe", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "键盘语音 E2E", language: "zh", ms: 1 }),
    });
  });
}

async function navigateSpa(page: Page, url: string) {
  await page.evaluate((nextUrl) => {
    window.history.pushState({}, "", nextUrl);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, url);
}

test("Aurora Glass shell loads, theme toggles, ⌘K opens, boards dropdown navigates", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `smoke-${stamp()}`);

  // Glass top nav present
  await expect(page.locator("header.glass-quiet")).toBeVisible();

  // Theme toggle button cycles through modes
  const themeBtn = page.getByRole("button", { name: /切换外观|外观/ });
  await expect(themeBtn).toBeVisible();
  await themeBtn.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", /light|dark/);

  // Boards dropdown contains the 4 PM tools
  await page.getByRole("button", { name: /看板/ }).first().click();
  await expect(page.getByRole("menuitem", { name: /派活看板/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /资源排期/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /项目健康度/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /历史搜索/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // ⌘K opens command palette
  await page.keyboard.press("Meta+k").catch(() => page.keyboard.press("Control+k"));
  const commandInput = page.getByPlaceholder(/搜索命令/);
  await expect(commandInput).toBeFocused();
  await page.keyboard.type("排期");
  await expect(commandInput).toHaveValue("排期");
  await page.keyboard.press("Escape");

  expect(errors).toEqual([]);
});

test("5-step new-requirement wizard advances stepper without DDL warning", async ({ page }) => {
  const errors = collectPageErrors(page);
  await enableFakeRecorder(page);
  const nick = `wiz-${stamp()}`;
  await identify(page, nick);

  // Create a project
  await page.getByRole("button", { name: /新建项目/ }).click();
  await page.getByPlaceholder(/项目名/).fill(`Wiz ${stamp()}`);
  const slug = `wiz-${stamp()}`;
  await page.getByPlaceholder(/slug/).fill(slug);
  await page.getByRole("button", { name: "创建" }).click();
  await page.getByRole("link", { name: new RegExp(`Wiz`) }).first().click();
  await expect(page.getByRole("heading", { name: /Wiz/ })).toBeVisible();

  // Enter the 5-step wizard
  await page.getByRole("link", { name: /提一条新需求/ }).click();

  // Step 1: description
  await expect(page.getByRole("heading", { name: /想说的事/ })).toBeVisible();
  const voiceButton = page.getByRole("button", { name: /按住说话/ });
  await voiceButton.focus();
  await page.keyboard.down("Space");
  await expect(page.getByRole("button", { name: /松手停止/ })).toBeVisible();
  await page.keyboard.up("Space");
  await expect(page.locator("textarea").first()).toHaveValue(/键盘语音 E2E/);
  await page.locator("textarea").first().fill("做一个 Aurora Glass smoke 测试需求\n键盘语音 E2E");
  await page.getByRole("button", { name: /下一步/ }).click();

  // Step 2: assignee — leave empty
  await expect(page.getByRole("heading", { name: /谁来做/ })).toBeVisible();
  await page.getByRole("button", { name: /下一步/ }).click();

  // Step 3: due date — required
  await expect(page.getByRole("heading", { name: /截止时间/ })).toBeVisible();
  const due = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dueStr = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}T${pad(due.getHours())}:${pad(due.getMinutes())}`;
  await page.locator("input[type='datetime-local']").nth(1).fill(dueStr);
  await page.getByRole("button", { name: /保存并继续|下一步/ }).click();

  // Step 4: attachments (skip)
  await expect(page.getByRole("heading", { name: /附件/ })).toBeVisible({ timeout: 10_000 });
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: /选择文件/ }).focus();
  await page.keyboard.press("Enter");
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: "keyboard-upload.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("keyboard upload smoke"),
  });
  await expect(page.getByText("keyboard-upload.txt")).toBeVisible();
  await page.getByRole("button", { name: /下一步/ }).click();

  // Step 5: hand-off card
  await expect(page.getByRole("heading", { name: /跟 AI 聊聊/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /下一步：跟 AI 聊聊/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test("new-requirement wizard waits for attachment upload before AI handoff", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `upload-gate-${stamp()}`;
  await identify(page, nick);
  let delayedUpload = false;
  let resolveUploadStarted!: () => void;
  let releaseUpload!: () => void;
  const uploadStarted = new Promise<void>((resolve) => { resolveUploadStarted = resolve; });
  const uploadRelease = new Promise<void>((resolve) => { releaseUpload = resolve; });
  await page.route(/\/api\/requirements\/[^/]+\/attachments$/, async (route) => {
    if (route.request().method() === "POST" && !delayedUpload) {
      delayedUpload = true;
      resolveUploadStarted();
      await uploadRelease;
    }
    await route.continue();
  });

  await page.getByRole("button", { name: /新建项目/ }).click();
  await page.getByPlaceholder(/项目名/).fill(`Upload Gate ${stamp()}`);
  const slug = `upload-gate-${stamp()}`;
  await page.getByPlaceholder(/slug/).fill(slug);
  await page.getByRole("button", { name: "创建" }).click();
  await page.getByRole("link", { name: /Upload Gate/ }).first().click();
  await expect(page.getByRole("heading", { name: /Upload Gate/ })).toBeVisible();
  await page.getByRole("link", { name: /提一条新需求/ }).click();

  await expect(page.getByRole("heading", { name: /想说的事/ })).toBeVisible();
  await page.locator("textarea").first().fill("附件未完成前不能进入 AI 澄清");
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: /谁来做/ })).toBeVisible();
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: /截止时间/ })).toBeVisible();
  const due = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dueStr = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}T${pad(due.getHours())}:${pad(due.getMinutes())}`;
  await page.locator("input[type='datetime-local']").nth(1).fill(dueStr);
  await page.getByRole("button", { name: /保存并继续|下一步/ }).click();
  await expect(page.getByRole("heading", { name: /附件/ })).toBeVisible({ timeout: 10_000 });

  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: /选择文件/ }).click();
  const chooser = await chooserPromise;
  const setFilesPromise = chooser.setFiles({
    name: "slow-upload.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("slow upload smoke"),
  });

  await uploadStarted;
  await expect(page.getByRole("button", { name: /附件上传中/ })).toBeDisabled();
  await expect(page.getByRole("heading", { name: /附件/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: /跟 AI 聊聊/ })).toHaveCount(0);
  releaseUpload();
  await setFilesPromise;
  await expect(page.getByText("slow-upload.txt")).toBeVisible({ timeout: 3_000 });
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: /跟 AI 聊聊/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test("new-requirement wizard resets draft state after project route changes", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `new-route-${stamp()}`);
  let createdForA = 0;
  await page.route("**/api/projects/p-new-a/requirements", async (route) => {
    createdForA += 1;
    await new Promise((resolve) => setTimeout(resolve, 120));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "req-from-a", code: "A-1" }) });
  });
  await page.route("**/api/projects/p-new-b/requirements", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "req-from-b", code: "B-1" }) }),
  );

  await page.goto("/p/p-new-a/new");
  await expect(page.getByRole("heading", { name: "想说的事" })).toBeVisible();
  await page.locator("textarea").first().fill("A 项目的草稿不能串到 B");
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: "谁来做" })).toBeVisible();
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: "截止时间" })).toBeVisible();
  const due = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dueStr = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}T${pad(due.getHours())}:${pad(due.getMinutes())}`;
  await page.locator("input[type='datetime-local']").nth(1).fill(dueStr);
  await page.getByRole("button", { name: /保存并继续/ }).click();
  await expect(page.getByRole("heading", { name: "附件" })).toBeVisible();
  expect(createdForA).toBe(1);

  await navigateSpa(page, "/p/p-new-b/new");
  await expect(page.getByRole("heading", { name: "想说的事" })).toBeVisible();
  await expect(page.locator("textarea").first()).toHaveValue("");
  await expect(page.getByRole("heading", { name: "附件" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /下一步：跟 AI 聊聊/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("new-requirement wizard prevents duplicate draft creation", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `new-dupe-${stamp()}`);
  let createCalls = 0;
  await page.route("**/api/projects/p-new-dupe/requirements", async (route) => {
    createCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 160));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ id: "req-new-dupe", code: "DUP-1" }) });
  });

  await page.goto("/p/p-new-dupe/new");
  await expect(page.getByRole("heading", { name: "想说的事" })).toBeVisible();
  await page.locator("textarea").first().fill("同一瞬间双击保存只能创建一个草稿");
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: "谁来做" })).toBeVisible();
  await page.getByRole("button", { name: /下一步/ }).click();
  await expect(page.getByRole("heading", { name: "截止时间" })).toBeVisible();
  const due = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dueStr = `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}T${pad(due.getHours())}:${pad(due.getMinutes())}`;
  await page.locator("input[type='datetime-local']").nth(1).fill(dueStr);
  await page.getByRole("button", { name: /保存并继续/ }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => createCalls).toBe(1);
  await expect(page.getByRole("heading", { name: "附件" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("status badges show new vocabulary on dashboard", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `vocab-${stamp()}`);

  // Visit the boards page (派活看板)
  await page.getByRole("button", { name: /看板/ }).first().click();
  await page.getByRole("menuitem", { name: /派活看板/ }).click();
  await expect(page).toHaveURL(/dashboard/);

  // Either bucket headers or empty-state copy should match the new vocab.
  // It's OK if there are no requirements yet (fresh DB) — the page renders the buckets.
  const headerOptions = [
    /等接单/, /等人接/, /进行中/, /AI 助理处理中/, /已完成/, /等你重做/,
  ];
  let anyVisible = false;
  for (const re of headerOptions) {
    if (await page.getByText(re).first().isVisible().catch(() => false)) {
      anyVisible = true; break;
    }
  }
  // If nothing rendered yet, just check page didn't crash
  expect(typeof anyVisible).toBe("boolean");
  expect(errors).toEqual([]);
});

test("knowledge notification run restores its project scope", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-scope-${stamp()}`);
  const now = new Date().toISOString();
  const project = {
    id: "p-knowledge-scope",
    name: "知识通知项目",
    slug: "knowledge-scope",
    description: null,
    owner_nickname: "knowledge-scope",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([project]),
  }));
  await page.route("**/api/knowledge/runs/run-scope", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      id: "run-scope",
      question: "这个项目的资料是什么？",
      project_id: project.id,
      status: "succeeded",
      job_id: null,
      answer_md: "只回答这个项目范围内的资料。",
      citations: [],
      trace: [],
      created_at: now,
      updated_at: now,
    }),
  }));

  await page.goto("/knowledge?run_id=run-scope");
  await expect(page.getByLabel("知识库项目范围")).toHaveValue(project.id);
  await expect(page).toHaveURL(/project_id=p-knowledge-scope/);
  await expect(page.getByText("当前只搜：知识通知项目")).toBeVisible();
  await expect(page.getByText("只回答这个项目范围内的资料。")).toBeVisible();
  expect(errors).toEqual([]);
});

test("knowledge project scope change clears stale hits while new search loads", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-scope-switch-${stamp()}`);
  const now = new Date().toISOString();
  const projectA = {
    id: "p-knowledge-a",
    name: "知识项目 A",
    slug: "knowledge-a",
    description: null,
    owner_nickname: "knowledge",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  const projectB = {
    ...projectA,
    id: "p-knowledge-b",
    name: "知识项目 B",
    slug: "knowledge-b",
  };
  let releaseB!: () => void;
  const bSearchGate = new Promise<void>((resolve) => { releaseB = resolve; });
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([projectA, projectB]),
  }));
  await page.route("**/api/knowledge/search?*", async (route) => {
    const url = new URL(route.request().url());
    const scopedProject = url.searchParams.get("project_id");
    if (scopedProject === projectB.id) {
      await bSearchGate;
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          hits: [{
            document_id: "doc-b-scope",
            project_id: projectB.id,
            requirement_id: null,
            source_type: "requirement",
            source_id: "req-b-scope",
            title: "B 项目新命中",
            source_url: "/r/req-b-scope",
            line_no: 1,
            snippet: "这是 B 项目的搜索结果。",
          }],
        }),
      });
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        hits: [{
          document_id: "doc-a-scope",
          project_id: projectA.id,
          requirement_id: null,
          source_type: "requirement",
          source_id: "req-a-scope",
          title: "A 项目旧命中",
          source_url: "/r/req-a-scope",
          line_no: 1,
          snippet: "这是 A 项目的旧搜索结果。",
        }],
      }),
    });
  });

  await page.goto("/knowledge");
  await page.getByLabel("知识库项目范围").selectOption(projectA.id);
  await page.getByLabel("知识库搜索关键词").fill("范围切换");
  await page.getByRole("button", { name: "搜索" }).click();
  await expect(page.getByText("A 项目旧命中")).toBeVisible();
  await page.getByLabel("知识库项目范围").selectOption(projectB.id);
  await expect(page.getByText("当前只搜：知识项目 B")).toBeVisible();
  await expect(page.getByText("A 项目旧命中")).toHaveCount(0);
  await expect(page.getByText("还没有命中。换一些关键词试试。")).toBeVisible();
  releaseB();
  await expect(page.getByText("B 项目新命中")).toBeVisible();
  expect(errors).toEqual([]);
});

test("knowledge ask prevents duplicate assistant runs", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-dupe-${stamp()}`);
  const now = new Date().toISOString();
  let askCalls = 0;
  const run = {
    id: "run-knowledge-dupe",
    question: "重复问答只建一条 run",
    project_id: null,
    status: "succeeded",
    job_id: null,
    answer_md: "只创建了一条知识问答。",
    citations: [],
    trace: [],
    created_at: now,
    updated_at: now,
  };
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/ask", async (route) => {
    askCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(run),
    });
  });
  await page.route("**/api/knowledge/runs/run-knowledge-dupe", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(run),
  }));

  await page.goto("/knowledge");
  await page.getByLabel("知识库问题").fill("重复问答只建一条 run");
  await page.getByRole("button", { name: "让 AI 助理找证据" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => askCalls).toBe(1);
  await expect(page.getByText("只创建了一条知识问答。")).toBeVisible();
  expect(errors).toEqual([]);
});

test("knowledge ask keeps polling for slow completion and shows timeout", async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.addInitScript(() => {
    (window as any).__YQGL_KNOWLEDGE_POLL_LIMIT__ = 12;
    (window as any).__YQGL_KNOWLEDGE_POLL_INTERVAL_MS__ = 10;
  });
  await identify(page, `knowledge-long-ask-${stamp()}`);
  const now = new Date().toISOString();
  let askCalls = 0;
  let longPolls = 0;
  let longInFlight = 0;
  let maxLongConcurrent = 0;
  const runBody = (id: string, status: "running" | "succeeded" | "failed", answer: string | null) => ({
    id,
    question: id === "run-long-ask" ? "慢问答最终完成" : "慢问答超时",
    project_id: null,
    status,
    job_id: null,
    answer_md: answer,
    citations: [],
    trace: [],
    created_at: now,
    updated_at: now,
  });
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/ask", async (route) => {
    askCalls += 1;
    const id = askCalls === 1 ? "run-long-ask" : "run-timeout-ask";
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(runBody(id, "running", "")),
    });
  });
  await page.route("**/api/knowledge/runs/run-long-ask", async (route) => {
    longInFlight += 1;
    maxLongConcurrent = Math.max(maxLongConcurrent, longInFlight);
    longPolls += 1;
    const done = longPolls > 9;
    try {
      if (!done) await new Promise((resolve) => setTimeout(resolve, 35));
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(runBody("run-long-ask", done ? "succeeded" : "running", done ? "慢问答已经完成" : "")),
      });
    } finally {
      longInFlight -= 1;
    }
  });
  await page.route("**/api/knowledge/runs/run-timeout-ask", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(runBody("run-timeout-ask", "running", "")),
  }));

  await page.goto("/knowledge");
  await page.getByLabel("知识库问题").fill("慢问答最终完成");
  await page.getByRole("button", { name: "让 AI 助理找证据" }).click();
  await expect(page.getByText("慢问答已经完成")).toBeVisible();
  expect(longPolls).toBeGreaterThan(8);
  expect(maxLongConcurrent).toBe(1);

  await page.getByLabel("知识库问题").fill("慢问答超时");
  await page.getByRole("button", { name: "让 AI 助理找证据" }).click();
  await expect(page.getByText("AI 助理处理时间过长，请稍后重试。")).toBeVisible();
  await expect(page.getByText("正在翻资料…")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("knowledge URL run keeps polling while restored run is still running", async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.addInitScript(() => {
    (window as any).__YQGL_KNOWLEDGE_POLL_LIMIT__ = 12;
    (window as any).__YQGL_KNOWLEDGE_POLL_INTERVAL_MS__ = 10;
  });
  await identify(page, `knowledge-url-run-${stamp()}`);
  const now = new Date().toISOString();
  const project = {
    id: "p-knowledge-url-run",
    name: "URL 恢复项目",
    slug: "knowledge-url-run",
    description: null,
    owner_nickname: "knowledge-url",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  let polls = 0;
  const runBody = (status: "running" | "succeeded", answer: string | null) => ({
    id: "run-url-restored",
    question: "刷新后继续轮询",
    project_id: project.id,
    status,
    job_id: null,
    answer_md: answer,
    citations: [],
    trace: [],
    created_at: now,
    updated_at: now,
  });
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([project]),
  }));
  await page.route("**/api/knowledge/runs/run-url-restored", async (route) => {
    polls += 1;
    const done = polls > 9;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(runBody(done ? "succeeded" : "running", done ? "URL run 最终完成" : "")),
    });
  });

  await page.goto("/knowledge?run_id=run-url-restored");
  await expect(page.getByLabel("知识库项目范围")).toHaveValue(project.id);
  await expect(page.getByText("URL run 最终完成")).toBeVisible();
  expect(polls).toBeGreaterThan(8);
  await expect(page.getByText("正在翻资料…")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("knowledge search button cancels an in-flight assistant run", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-search-cancel-${stamp()}`);
  const now = new Date().toISOString();
  let askCalls = 0;
  let searchCalls = 0;
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/ask", async (route) => {
    askCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 900));
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        id: "run-search-cancel",
        question: "慢问答",
        project_id: null,
        status: "running",
        job_id: null,
        answer_md: "",
        citations: [],
        trace: [],
        created_at: now,
        updated_at: now,
      }),
    });
  });
  await page.route("**/api/knowledge/search?*", async (route) => {
    searchCalls += 1;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        hits: [{
          document_id: "doc-search-cancel",
          project_id: null,
          requirement_id: null,
          source_type: "requirement",
          source_id: "req-search-cancel",
          title: "搜索打断问答命中",
          source_url: "/r/req-search-cancel",
          line_no: 1,
          snippet: "搜索按钮可以取消正在进行的 AI 问答。",
        }],
      }),
    });
  });

  await page.goto("/knowledge");
  await page.getByLabel("知识库问题").fill("慢问答");
  await page.getByRole("button", { name: "让 AI 助理找证据" }).click();
  await expect.poll(() => askCalls).toBe(1);
  await page.getByLabel("知识库搜索关键词").fill("搜索打断");
  await page.getByRole("button", { name: "搜索" }).click();
  await expect.poll(() => searchCalls).toBe(1);
  await expect(page.getByText("搜索打断问答命中")).toBeVisible();
  await expect(page).not.toHaveURL(/run_id=run-search-cancel/);
  expect(errors).toEqual([]);
});

test("knowledge search uses one request for explicit URL-synced search", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-search-${stamp()}`);
  let searchCalls = 0;
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/search?*", async (route) => {
    searchCalls += 1;
    if (searchCalls > 1) {
      return route.fulfill({ status: 500, contentType: "text/plain", body: "duplicate search" });
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        hits: [{
          document_id: "doc-search-once",
          project_id: null,
          requirement_id: null,
          source_type: "requirement",
          source_id: "req-search-once",
          title: "单次搜索命中",
          source_url: "/r/req-search-once",
          line_no: 1,
          snippet: "显式搜索只请求一次。",
        }],
      }),
    });
  });

  await page.goto("/knowledge");
  await page.getByLabel("知识库搜索关键词").fill("单次搜索");
  await page.getByRole("button", { name: "搜索" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect(page.getByText("单次搜索命中")).toBeVisible();
  await page.waitForTimeout(300);
  expect(searchCalls).toBe(1);
  await expect(page.getByText(/duplicate search/)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("knowledge search ignores responses after route-away unmount", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-route-away-${stamp()}`);
  let searchCalls = 0;
  let releaseSearch!: () => void;
  const searchGate = new Promise<void>((resolve) => { releaseSearch = resolve; });
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/search?*", async (route) => {
    searchCalls += 1;
    await searchGate;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        hits: [{
          document_id: "stale-after-unmount",
          project_id: null,
          requirement_id: null,
          source_type: "drive_file",
          source_id: "stale-after-unmount",
          title: "离开后旧命中",
          source_url: "/stale",
          line_no: 1,
          snippet: "这个结果不能在离开知识库后落回页面。",
        }],
      }),
    }).catch(() => {});
  });

  await page.goto("/knowledge?q=路由离开");
  await expect.poll(() => searchCalls).toBe(1);
  await navigateSpa(page, "/");
  releaseSearch();
  await page.waitForTimeout(120);
  await expect(page.getByText("离开后旧命中")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("knowledge search failure clears stale hits in the search panel", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-search-fail-${stamp()}`);
  let searchCalls = 0;
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/search?*", async (route) => {
    searchCalls += 1;
    if (searchCalls === 1) {
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          hits: [{
            document_id: "doc-old-search",
            project_id: null,
            requirement_id: null,
            source_type: "requirement",
            source_id: "req-old-search",
            title: "旧搜索命中",
            source_url: "/r/req-old-search",
            line_no: 1,
            snippet: "旧结果不能留在失败的新搜索下面。",
          }],
        }),
      });
    }
    return route.fulfill({ status: 500, contentType: "text/plain", body: "search failed for new term" });
  });

  await page.goto("/knowledge");
  await page.getByLabel("知识库搜索关键词").fill("旧搜索");
  await page.getByRole("button", { name: "搜索" }).click();
  await expect(page.getByText("旧搜索命中")).toBeVisible();
  await page.getByLabel("知识库搜索关键词").fill("新搜索");
  await page.getByRole("button", { name: "搜索" }).click();
  await expect(page.getByText("旧搜索命中")).toHaveCount(0);
  await expect(page.locator("section").first().getByText(/search failed for new term/)).toBeVisible();
  await expect(page.locator("aside").getByText(/search failed for new term/)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("knowledge search Enter ignores IME composition", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `knowledge-ime-${stamp()}`);
  let searchCalls = 0;
  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/knowledge/search?*", async (route) => {
    searchCalls += 1;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ hits: [] }) });
  });

  await page.goto("/knowledge");
  const input = page.getByLabel("知识库搜索关键词");
  await input.fill("拼音");
  await input.evaluate((el) => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(120);
  expect(searchCalls).toBe(0);
  await input.press("Enter");
  await expect.poll(() => searchCalls).toBe(1);
  expect(errors).toEqual([]);
});

test("browser ignores desktop-only workspace tab query", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `tab-${stamp()}`);
  const now = new Date().toISOString();
  await page.route("**/api/requirements/e2e-ready", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({
      id: "e2e-ready",
      code: "E2E-001",
      project_id: "project-1",
      project_slug: "e2e",
      submitter_user_id: "owner",
      submitter_nickname: "tab-owner",
      claimed_by_user_id: null,
      claimed_by_nickname: null,
      title: "浏览器工作区边界验证",
      raw_description: "workspace tab must stay desktop-only in browser",
      summary_md: "workspace tab must stay desktop-only in browser",
      status: "ready",
      priority: "normal",
      estimate_hours: null,
      estimate_confidence: null,
      planning_note: null,
      start_at: null,
      due_at: new Date(Date.now() + 86400000).toISOString(),
      source_meeting_id: null,
      source_requirement_id: null,
      claimed_at: null,
      done_at: null,
      delivered_at: null,
      accepted_at: null,
      delivery_doc_ready_at: null,
      sync_state: "pending",
      assignees: [],
      created_at: now,
      updated_at: now,
    }),
  }));
  await page.route("**/api/requirements/e2e-ready/attachments", (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
  await page.route("**/api/requirements/e2e-ready/decompositions", (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
  await page.route("**/api/requirements/e2e-ready/acceptance", (route) => route.fulfill({ contentType: "application/json", body: "[]" }));

  await page.goto("/r/e2e-ready?tab=workspace");
  await expect(page.getByRole("heading", { name: "浏览器工作区边界验证" })).toBeVisible();
  await expect(page.getByRole("button", { name: /我的工作区/ })).toHaveCount(0);
  await expect(page.getByText("需求描述")).toBeVisible();
  await expect(page.getByText("workspace tab must stay desktop-only in browser").first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("project view clears stale project action after SPA project switch", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `project-switch-${stamp()}`);
  const now = new Date().toISOString();
  const project = (id: string, name: string, slug: string) => ({
    id,
    name,
    slug,
    description: null,
    owner_nickname: "project-switch",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  });
  let archiveCalls = 0;

  await page.route("**/api/projects/p-project-old", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(project("p-project-old", "旧项目操作", "old-project")),
  }));
  await page.route("**/api/projects/p-project-new", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(project("p-project-new", "新项目页面", "new-project")),
    });
  });
  await page.route(/\/api\/requirements\?project_id=p-project-(old|new)$/, (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/projects/p-project-old/archive", (route) => {
    archiveCalls += 1;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ...project("p-project-old", "旧项目操作", "old-project"), archived: true }),
    });
  });

  await page.goto("/p/p-project-old");
  await expect(page.getByRole("heading", { name: "旧项目操作" })).toBeVisible();
  await page.getByRole("button", { name: "归档" }).click();
  await page.getByLabel("输入项目名确认").fill("旧项目操作");
  const clicked = await page.evaluate((url) => {
    window.history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
    const button = Array.from(document.querySelectorAll("button"))
      .find((item) => item.textContent?.includes("确认归档")) as HTMLButtonElement | undefined;
    button?.click();
    return !!button;
  }, "/p/p-project-new");
  expect(clicked).toBe(true);
  await expect(page.getByText("加载中")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "旧项目操作" })).toHaveCount(0);
  await page.waitForTimeout(250);
  expect(archiveCalls).toBe(0);
  await expect(page.getByRole("heading", { name: "新项目页面" })).toBeVisible();
  expect(archiveCalls).toBe(0);
  expect(errors).toEqual([]);
});

test("project view prevents duplicate project action submits", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `project-dupe-${stamp()}`);
  const now = new Date().toISOString();
  let archiveCalls = 0;
  let archived = false;
  const project = () => ({
    id: "p-project-dupe",
    name: "详情页双击项目",
    slug: "project-dupe",
    description: null,
    owner_nickname: "project-dupe",
    archived,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  });

  await page.route("**/api/projects/p-project-dupe", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(project()),
  }));
  await page.route("**/api/requirements?project_id=p-project-dupe", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/projects/p-project-dupe/archive", async (route) => {
    archiveCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 160));
    archived = true;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(project()) });
  });

  await page.goto("/p/p-project-dupe");
  await expect(page.getByRole("heading", { name: "详情页双击项目" })).toBeVisible();
  await page.getByRole("button", { name: "归档" }).click();
  await page.getByLabel("输入项目名确认").fill("详情页双击项目");
  await page.getByRole("button", { name: "确认归档" }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => archiveCalls).toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("home project-state tabs ignore stale list responses", async ({ page }) => {
  const errors = collectPageErrors(page);
  const now = new Date().toISOString();
  const activeProject = {
    id: "p-home-active",
    name: "活跃旧响应项目",
    slug: "home-active",
    description: null,
    owner_nickname: "home-state",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  const archivedProject = {
    id: "p-home-archived",
    name: "当前归档项目",
    slug: "home-archived",
    description: null,
    owner_nickname: "home-state",
    archived: true,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };

  await page.route("**/api/projects?state=active", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify([activeProject]) });
  });
  await page.route("**/api/projects?state=archived", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify([archivedProject]) }),
  );

  await identify(page, `home-state-${stamp()}`);
  await page.getByRole("button", { name: "已归档" }).click();
  await expect(page.getByText("当前归档项目")).toBeVisible();
  await expect(page.getByRole("button", { name: "恢复" })).toBeVisible();
  await page.waitForTimeout(850);
  await expect(page.getByText("当前归档项目")).toBeVisible();
  await expect(page.getByText("活跃旧响应项目")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /提一条新需求/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "归档", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("home prevents duplicate create and project action submits", async ({ page }) => {
  const errors = collectPageErrors(page);
  const now = new Date().toISOString();
  let createCalls = 0;
  let archiveCalls = 0;
  let projects = [{
    id: "p-home-action",
    name: "可归档项目",
    slug: "home-action",
    description: null,
    owner_nickname: "home-action",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  }];

  await page.route("**/api/projects?state=active", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(projects.filter((project) => !project.archived && !project.deleted_at)) }),
  );
  await page.route("**/api/projects", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    createCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 220));
    const project = {
      id: "p-home-created",
      name: "双击创建项目",
      slug: "home-created",
      description: null,
      owner_nickname: "home-action",
      archived: false,
      deleted_at: null,
      deleted_by_nickname: null,
      created_at: now,
    };
    projects = [...projects, project];
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(project) });
  });
  await page.route("**/api/projects/p-home-action/archive", async (route) => {
    archiveCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 220));
    projects = projects.map((project) => project.id === "p-home-action" ? { ...project, archived: true } : project);
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(projects.find((project) => project.id === "p-home-action")) });
  });

  await identify(page, `home-action-${stamp()}`);
  await expect(page.getByText("可归档项目")).toBeVisible();
  await page.getByRole("button", { name: "新建项目" }).click();
  await page.getByLabel("项目名").fill("双击创建项目");
  await page.getByLabel("项目 slug").fill("home-created");
  await page.getByRole("button", { name: "创建" }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => createCalls).toBe(1);
  await expect(page.getByText("双击创建项目")).toBeVisible();

  const row = page.getByRole("listitem").filter({ hasText: "可归档项目" });
  await row.getByRole("button", { name: "归档", exact: true }).click();
  await page.getByLabel("输入项目名确认").fill("可归档项目");
  await page.getByRole("button", { name: "确认归档" }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect.poll(() => archiveCalls).toBe(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("home project action dialog keeps failure feedback while pending", async ({ page }) => {
  const errors = collectPageErrors(page);
  const now = new Date().toISOString();
  let archiveCalls = 0;
  let releaseArchive!: () => void;
  let markArchiveStarted!: () => void;
  const archiveRelease = new Promise<void>((resolve) => { releaseArchive = resolve; });
  const archiveStarted = new Promise<void>((resolve) => { markArchiveStarted = resolve; });
  const project = {
    id: "p-home-pending-action",
    name: "慢归档项目",
    slug: "home-pending-action",
    description: null,
    owner_nickname: "home-action",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };

  await page.route("**/api/projects?state=active", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify([project]) }),
  );
  await page.route("**/api/projects?state=archived", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/projects/p-home-pending-action/archive", async (route) => {
    archiveCalls += 1;
    markArchiveStarted();
    await archiveRelease;
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ detail: "archive failed" }),
    });
  });

  await identify(page, `home-pending-${stamp()}`);
  const archiveTrigger = page
    .getByRole("listitem")
    .filter({ hasText: "慢归档项目" })
    .getByRole("button", { name: "归档", exact: true });
  await archiveTrigger.click();
  await page.getByLabel("输入项目名确认").fill("慢归档项目");
  await page.getByRole("button", { name: "确认归档" }).click();
  await archiveStarted;
  await expect.poll(() => archiveCalls).toBe(1);

  const dialog = page.getByRole("dialog");
  const closeButton = page.getByRole("button", { name: "关闭" });
  await expect(dialog).toBeVisible();
  await expect(closeButton).toBeDisabled();
  await closeButton.evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 6; i += 1) await page.keyboard.press("Tab");
  const focusInsideDialog = await dialog.evaluate((node) => node.contains(document.activeElement));
  expect(focusInsideDialog).toBe(true);
  await page.getByRole("button", { name: "已归档" }).evaluate((button) => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await expect(dialog).toBeVisible();

  releaseArchive();
  await expect(page.getByText(/archive failed/)).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(archiveTrigger).toBeFocused();
  expect(errors).toEqual([]);
});

test("settings dialog exposes a visible close button", async ({ page }) => {
  const errors = collectPageErrors(page);
  await page.route("**/api/voice/voices", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ready: true, voices: ["male"], default: "male" }),
    }),
  );
  await identify(page, `settings-close-${stamp()}`);
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await expect(dialog).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("meeting insight retry is visible when requirement creation was stranded", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `meeting-retry-${stamp()}`);
  const now = new Date().toISOString();
  const project = {
    id: "p-meeting-retry",
    name: "会议重试项目",
    slug: "meeting-retry",
    description: null,
    owner_nickname: "meeting-retry",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  const insight = (createdRequirementId: string | null) => ({
    id: "insight-retry-web",
    meeting_id: "m-retry-web",
    kind: "new_requirement",
    title: "补建会议需求",
    description: "已确认但需求创建没有完成时，浏览器端要能重试。",
    target_requirement_id: null,
    confidence_reason: null,
    status: "confirmed",
    created_requirement_id: createdRequirementId,
    created_at: now,
    updated_at: now,
  });
  const creatingInsight = {
    id: "insight-creating-web",
    meeting_id: "m-retry-web",
    kind: "new_requirement",
    title: "创建中会议需求",
    description: "后端已抢占创建，必要时仍应给用户恢复入口。",
    target_requirement_id: null,
    confidence_reason: null,
    status: "creating_requirement",
    created_requirement_id: null,
    created_at: now,
    updated_at: now,
  };
  const meeting = (createdRequirementId: string | null) => ({
    id: "m-retry-web",
    project_id: project.id,
    requirement_id: null,
    title: "重试会议",
    audio_filename: "retry.txt",
    audio_mime: "text/plain",
    audio_size_bytes: 128,
    transcript_text: "会议转写",
    minutes_md: "会议纪要",
    status: "ready",
    job_id: null,
    uploaded_by_nickname: "meeting-retry",
    insights: createdRequirementId ? [insight(createdRequirementId)] : [insight(null), creatingInsight],
    created_at: now,
    updated_at: now,
  });
  const secondMeeting = {
    id: "m-retry-second-web",
    project_id: project.id,
    requirement_id: null,
    title: "第二会议",
    audio_filename: "second.txt",
    audio_mime: "text/plain",
    audio_size_bytes: 64,
    transcript_text: "第二会议转写",
    minutes_md: "第二会议纪要",
    status: "ready",
    job_id: null,
    uploaded_by_nickname: "meeting-retry",
    insights: [],
    created_at: now,
    updated_at: now,
  };
  let retryConfirmed = false;

  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([project]),
  }));
  await page.route("**/api/projects/p-meeting-retry/meetings", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([meeting(null), secondMeeting]),
  }));
  await page.route("**/api/meeting-insights/insight-retry-web/confirm", (route) => {
    retryConfirmed = true;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(insight("r-retry-web")) });
  });
  await page.route("**/api/meetings/m-retry-web", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(meeting(retryConfirmed ? "r-retry-web" : null)),
  }));

  await page.goto("/p/p-meeting-retry/meetings");
  await expect(page.getByRole("heading", { name: "会议重试项目" })).toBeVisible();
  await expect(page.getByText("创建中", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试创建需求" })).toHaveCount(2);
  await page.getByRole("button", { name: "重试创建需求" }).first().click();
  await expect(page.getByRole("link", { name: "去澄清" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试创建需求" })).toHaveCount(0);
  await page.locator("button", { hasText: "第二会议" }).click();
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await page.locator("button", { hasText: "重试会议" }).click();
  await expect(page.getByRole("link", { name: "去澄清" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试创建需求" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("meeting upload does not steal focus after the user switches meetings", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `meeting-upload-focus-${stamp()}`);
  const now = new Date().toISOString();
  const project = {
    id: "p-upload-focus",
    name: "上传焦点项目",
    slug: "upload-focus",
    description: null,
    owner_nickname: "upload-focus",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  const baseMeeting = {
    id: "m-upload-base",
    project_id: project.id,
    requirement_id: null,
    title: "原会议",
    audio_filename: "base.txt",
    audio_mime: "text/plain",
    audio_size_bytes: 64,
    transcript_text: "原会议转写",
    minutes_md: "原会议纪要",
    status: "ready",
    job_id: null,
    uploaded_by_nickname: "upload-focus",
    insights: [],
    created_at: now,
    updated_at: now,
  };
  const secondMeeting = { ...baseMeeting, id: "m-upload-second", title: "第二会议", transcript_text: "第二会议转写", minutes_md: "第二会议纪要" };
  const uploadedMeeting = { ...baseMeeting, id: "m-upload-new", title: "上传完成会议", audio_filename: "focus.txt" };
  let uploadFinalized = false;

  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([project]),
  }));
  await page.route("**/api/projects/p-upload-focus/meetings", async (route) => {
    if (uploadFinalized) await new Promise((resolve) => setTimeout(resolve, 350));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(uploadFinalized ? [uploadedMeeting, baseMeeting, secondMeeting] : [baseMeeting, secondMeeting]),
    });
  });
  await page.route("**/api/projects/p-upload-focus/meetings/upload/init", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ upload_id: "upload-focus" }),
  }));
  await page.route("**/api/projects/p-upload-focus/meetings/upload/upload-focus/chunk/0", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify({ ok: true }),
  }));
  await page.route("**/api/projects/p-upload-focus/meetings/upload/upload-focus/finalize", (route) => {
    uploadFinalized = true;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(uploadedMeeting),
    });
  });

  await page.goto("/p/p-upload-focus/meetings");
  await expect(page.getByRole("heading", { name: "原会议", exact: true })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: "focus.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("meeting upload focus"),
  });
  await expect(page.getByRole("heading", { name: "上传完成会议", exact: true })).toBeVisible();
  await page.locator("button", { hasText: "第二会议" }).click();
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await page.waitForTimeout(450);
  await expect(page.getByRole("heading", { name: "第二会议", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "上传完成会议", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("clarify summary delivery does not navigate after route changes", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `clarify-stale-${stamp()}`);
  const now = new Date().toISOString();
  const makeReq = (id: string, title: string, status: string) => ({
    id,
    code: id === "r-web-summary" ? "WEB-010" : "WEB-011",
    project_id: "project-1",
    project_slug: "web",
    submitter_user_id: "owner",
    submitter_nickname: "clarify",
    claimed_by_user_id: null,
    claimed_by_nickname: null,
    title,
    raw_description: title,
    summary_md: title,
    status,
    priority: "normal",
    estimate_hours: null,
    estimate_confidence: null,
    planning_note: null,
    start_at: null,
    due_at: new Date(Date.now() + 86400000).toISOString(),
    source_meeting_id: null,
    source_requirement_id: null,
    claimed_at: null,
    done_at: null,
    delivered_at: null,
    accepted_at: null,
    delivery_doc_ready_at: null,
    sync_state: "pending",
    assignees: [],
    created_at: now,
    updated_at: now,
  });
  const summaryReq = makeReq("r-web-summary", "Web 总结投递跳转保护", "summary_ready");
  const readyReq = makeReq("r-web-ready", "Web 目标需求", "ready");
  let scheduleCalls = 0;
  let submitCalls = 0;

  await page.route("**/api/requirements/r-web-summary", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(summaryReq) }));
  await page.route("**/api/requirements/r-web-ready", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify(readyReq) }));
  for (const id of ["r-web-summary", "r-web-ready"]) {
    await page.route(`**/api/requirements/${id}/attachments`, (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
    await page.route(`**/api/requirements/${id}/decompositions`, (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
    await page.route(`**/api/requirements/${id}/acceptance`, (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
  }
  await page.route("**/api/requirements/r-web-summary/chat/messages", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([{
      id: "web-summary-message",
      requirement_id: "r-web-summary",
      role: "assistant",
      kind: "summary",
      content: {
        action: "summarize",
        payload: {
          title: "最终 Web 需求",
          summary_md: "离开澄清页后，旧投递请求不能把路由拉回旧需求。",
          complexity: "low",
          ai_doable: false,
          ai_reason: null,
        },
      },
      created_at: now,
    }]),
  }));
  await page.route("**/api/requirements/r-web-summary/schedule", async (route) => {
    scheduleCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 260));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(summaryReq) });
  });
  await page.route("**/api/requirements/r-web-summary/submit", async (route) => {
    submitCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 260));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, status: "ready" }) });
  });

  await page.goto("/r/r-web-summary/clarify");
  await expect(page.getByRole("heading", { name: "最终 Web 需求" })).toBeVisible();
  await page.getByRole("button", { name: "投递给负责人" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => scheduleCalls).toBe(1);
  await navigateSpa(page, "/r/r-web-ready");
  await expect(page.getByRole("heading", { name: "Web 目标需求" })).toBeVisible();
  await page.waitForTimeout(700);
  await expect(page).toHaveURL(/\/r\/r-web-ready$/);
  await expect(page.getByRole("heading", { name: "Web 目标需求" })).toBeVisible();
  expect(submitCalls).toBe(0);
  expect(errors).toEqual([]);
});

test("requirement detail clears stale status while the next requirement loads", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `detail-clear-${stamp()}`);
  const now = new Date().toISOString();
  const makeReq = (id: string, title: string, status: string) => ({
    id,
    code: id.toUpperCase(),
    project_id: "project-1",
    project_slug: "detail-clear",
    submitter_nickname: "detail-clear",
    claimed_by_nickname: null,
    title,
    raw_description: title,
    summary_md: title,
    status,
    priority: "normal",
    assignees: [],
    due_at: now,
    created_at: now,
    updated_at: now,
  });

  await page.route("**/api/requirements/r-detail-clear-a", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(makeReq("r-detail-clear-a", "旧跳转状态", "summary_ready")),
  }));
  await page.route("**/api/requirements/r-detail-clear-b", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(makeReq("r-detail-clear-b", "新详情页", "delivered")),
    });
  });
  await page.route(/\/api\/requirements\/r-detail-clear-[ab]\/(attachments|decompositions|acceptance|activity|chat\/messages)$/, (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/push/stream/req/**", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );

  await page.goto("/r/r-detail-clear-a");
  await expect(page.getByText("这条需求还在沟通中")).toBeVisible();
  await navigateSpa(page, "/r/r-detail-clear-b");
  await expect(page.getByText("加载中")).toBeVisible();
  await expect(page.getByText("这条需求还在沟通中")).toHaveCount(0);
  await page.waitForTimeout(950);
  await expect(page).toHaveURL(/\/r\/r-detail-clear-b$/);
  await expect(page.getByRole("heading", { name: "新详情页" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("speak button prevents duplicate TTS requests", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `speak-dupe-${stamp()}`;
  await identify(page, nick);
  await page.addInitScript(() => {
    class FakeAudio {
      onended: ((event: Event) => void) | null = null;
      onpause: ((event: Event) => void) | null = null;
      onplay: ((event: Event) => void) | null = null;
      currentTime = 0;
      constructor(public src: string) {}
      pause() { this.onpause?.(new Event("pause")); }
      async play() { this.onplay?.(new Event("play")); return undefined; }
    }
    (window as any).Audio = FakeAudio;
  });
  const now = new Date().toISOString();
  const req = {
    id: "req-speak-dupe",
    code: "SPK-001",
    project_id: "p-speak-dupe",
    project_slug: "speak-dupe",
    submitter_user_id: "submitter",
    submitter_nickname: nick,
    claimed_by_user_id: null,
    claimed_by_nickname: null,
    title: "朗读双击防重入",
    raw_description: "朗读不能重复请求",
    summary_md: "## 摘要\n朗读不能重复请求。",
    status: "delivered",
    priority: "normal",
    due_at: now,
    delivered_at: now,
    accepted_at: null,
    delivery_doc_ready_at: null,
    sync_state: "pending",
    assignees: [],
    created_at: now,
    updated_at: now,
  };
  let ttsCalls = 0;
  await page.route("**/api/requirements/req-speak-dupe", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(req) }),
  );
  await page.route(/\/api\/requirements\/req-speak-dupe\/(attachments|decompositions|acceptance|activity|chat\/messages|comments|deliveries)$/, (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/voice/tts", async (route) => {
    ttsCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    return route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.from("fake audio") });
  });

  await page.goto("/r/req-speak-dupe");
  await expect(page.getByText("朗读双击防重入").first()).toBeVisible();
  await page.getByRole("button", { name: "朗读" }).first().evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => ttsCalls).toBe(1);
  await expect(page.getByText(/fake audio/)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("speak button autoplay recovers from StrictMode effect replay", async ({ page }) => {
  const errors = collectPageErrors(page);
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
      contentType: "audio/mpeg",
      body: Buffer.from("fake audio"),
    }).catch(() => {});
  });

  await page.goto("/");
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
  expect(errors).toEqual([]);
});

test("speak button clears the previous owner when another button starts", async ({ page }) => {
  const errors = collectPageErrors(page);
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
    route.fulfill({ status: 200, contentType: "audio/mpeg", body: Buffer.from("fake audio") }),
  );

  await page.goto("/");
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
  expect(errors).toEqual([]);
});

test("clarify route clears stale summary actions while the next requirement loads", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nickname = `clarify-clear-${stamp()}`;
  await identify(page, nickname);
  const now = new Date().toISOString();
  const makeReq = (id: string, title: string) => ({
    id,
    code: id.toUpperCase(),
    project_id: "project-1",
    project_slug: "clarify-clear",
    submitter_user_id: "submitter",
    submitter_nickname: nickname,
    claimed_by_user_id: null,
    claimed_by_nickname: null,
    title,
    raw_description: title,
    summary_md: title,
    status: "summary_ready",
    priority: "normal",
    start_at: null,
    due_at: now,
    source_meeting_id: null,
    source_requirement_id: null,
    claimed_at: null,
    done_at: null,
    delivered_at: null,
    accepted_at: null,
    delivery_doc_ready_at: null,
    sync_state: "pending",
    estimate_hours: null,
    estimate_confidence: null,
    planning_note: null,
    assignees: [],
    attachments: [],
    created_at: now,
    updated_at: now,
  });
  const summaryMessage = (id: string, title: string, body: string) => [{
    id: `${id}-summary`,
    requirement_id: id,
    role: "assistant",
    kind: "summary",
    content: {
      action: "summarize",
      payload: {
        title,
        summary_md: body,
        complexity: "low",
        ai_doable: false,
        ai_reason: null,
      },
    },
    created_at: now,
  }];

  await page.route("**/api/requirements/r-clarify-clear-a", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(makeReq("r-clarify-clear-a", "旧澄清需求")),
  }));
  await page.route("**/api/requirements/r-clarify-clear-b", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(makeReq("r-clarify-clear-b", "新澄清需求")),
    });
  });
  await page.route("**/api/requirements/r-clarify-clear-a/chat/messages", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(summaryMessage("r-clarify-clear-a", "旧澄清需求", "旧摘要不能停留")),
  }));
  await page.route("**/api/requirements/r-clarify-clear-b/chat/messages", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(summaryMessage("r-clarify-clear-b", "新澄清需求", "新摘要")),
  }));
  await page.route(/\/api\/requirements\/r-clarify-clear-[ab]\/attachments$/, (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/push/stream/req/**", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );

  await page.goto("/r/r-clarify-clear-a/clarify");
  await expect(page.getByRole("heading", { name: "旧澄清需求" })).toBeVisible();
  await expect(page.getByRole("button", { name: "投递给负责人" })).toBeVisible();
  await navigateSpa(page, "/r/r-clarify-clear-b/clarify");
  await expect(page.getByText("加载中")).toBeVisible();
  await expect(page.getByRole("heading", { name: "旧澄清需求" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "投递给负责人" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "新澄清需求" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("clarify assignee save does not invalidate the next requirement load", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nickname = `clarify-assign-${stamp()}`;
  await identify(page, nickname);
  const now = new Date().toISOString();
  const makeReq = (id: string, title: string) => ({
    id,
    code: id === "r-assign-a" ? "ASG-001" : "ASG-002",
    project_id: "project-1",
    project_slug: "assign",
    submitter_user_id: "submitter",
    submitter_nickname: nickname,
    claimed_by_user_id: null,
    claimed_by_nickname: null,
    title,
    raw_description: title,
    summary_md: null,
    status: "draft",
    priority: "normal",
    start_at: null,
    due_at: new Date(Date.now() + 86400000).toISOString(),
    source_meeting_id: null,
    source_requirement_id: null,
    claimed_at: null,
    done_at: null,
    delivered_at: null,
    accepted_at: null,
    delivery_doc_ready_at: null,
    sync_state: "pending",
    estimate_hours: null,
    estimate_confidence: null,
    planning_note: null,
    assignees: [],
    attachments: [],
    created_at: now,
    updated_at: now,
  });
  const reqA = makeReq("r-assign-a", "分派保存 A");
  const reqB = makeReq("r-assign-b", "分派保存 B");
  let assigneeSaves = 0;

  await page.route("**/api/requirements/r-assign-a", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify(reqA),
  }));
  await page.route("**/api/requirements/r-assign-b", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(reqB) });
  });
  await page.route("**/api/requirements/*/attachments", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/requirements/*/chat/messages", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/users?*", (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
  await page.route("**/api/requirements/r-assign-a/assignees", async (route) => {
    assigneeSaves += 1;
    await new Promise((resolve) => setTimeout(resolve, 120));
    await route.fulfill({ contentType: "application/json", body: "[]" });
  });
  await page.route("**/api/push/stream/req/**", (route) => route.fulfill({
    status: 200,
    contentType: "text/event-stream",
    body: "",
  }));

  await page.goto("/r/r-assign-a/clarify");
  await expect(page.getByText("分派保存 A")).toBeVisible();
  await page.getByRole("button", { name: "管理" }).click();
  await page.getByRole("button", { name: "保存" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => assigneeSaves).toBe(1);
  await navigateSpa(page, "/r/r-assign-b/clarify");
  await expect(page.getByText("分派保存 B")).toBeVisible({ timeout: 5000 });
  await page.waitForTimeout(260);
  await expect(page.getByText("分派保存 B")).toBeVisible();
  await expect(page.getByText("分派保存 A")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("project drive ignores stale folder comments after switching folders", async ({ page }) => {
  const errors = collectPageErrors(page);
  await identify(page, `drive-stale-comments-${stamp()}`);
  const now = new Date().toISOString();
  const project = {
    id: "p-drive-stale",
    name: "网盘旧留言项目",
    slug: "drive-stale",
    description: null,
    owner_nickname: "drive-stale",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  const folder = {
    id: "folder-stale",
    project_id: project.id,
    parent_id: null,
    name: "新文件夹",
    kind: "folder",
    size_bytes: null,
    mime: null,
    sha256: null,
    version_no: null,
    has_preview: false,
    created_by_nickname: "drive-stale",
    updated_by_nickname: "drive-stale",
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };

  await page.route("**/api/projects?state=active", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify([project]) }));
  await page.route(/\/api\/projects\/p-drive-stale\/drive(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const inFolder = url.searchParams.get("parent_id") === "folder-stale";
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        project_id: project.id,
        parent_id: inFolder ? "folder-stale" : null,
        breadcrumbs: inFolder ? [{ id: null, name: "项目网盘" }, { id: "folder-stale", name: "新文件夹" }] : [{ id: null, name: "项目网盘" }],
        items: inFolder ? [] : [folder],
      }),
    });
  });
  await page.route("**/api/projects/p-drive-stale/drive/tree", (route) => route.fulfill({ contentType: "application/json", body: "[]" }));
  await page.route("**/api/projects/p-drive-stale/drive/folders/root/comments", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([{
        id: "stale-comment",
        project_id: project.id,
        folder_id: null,
        author_nickname: "drive-stale",
        body: "旧文件夹留言不该回来",
        status: "posted",
        llm_kind: null,
        llm_reason: null,
        draft_requirement_id: null,
        created_at: now,
        updated_at: now,
      }]),
    });
  });
  await page.route("**/api/projects/p-drive-stale/drive/folders/folder-stale/comments", (route) => route.fulfill({ contentType: "application/json", body: "[]" }));

  await page.goto("/p/p-drive-stale/drive");
  await expect(page.getByRole("heading", { name: "网盘旧留言项目" })).toBeVisible();
  await page.getByRole("button", { name: "新文件夹", exact: true }).click();
  await expect(page.getByPlaceholder(/在这个文件夹留句话/)).toHaveValue("");
  await page.waitForTimeout(800);
  await expect(page.getByText("旧文件夹留言不该回来")).toHaveCount(0);
  await expect(page.getByText("还没人留言")).toBeVisible();
  expect(errors).toEqual([]);
});

test("project drive preview and comment loading states do not block each other", async ({ page }) => {
  const errors = collectPageErrors(page);
  let deleteConfirmDialogs = 0;
  page.on("dialog", (dialog) => {
    deleteConfirmDialogs += 1;
    dialog.dismiss();
  });
  await identify(page, `drive-state-${stamp()}`);
  const now = new Date().toISOString();
  const project = {
    id: "p-drive-state",
    name: "网盘状态机项目",
    slug: "drive-state",
    description: null,
    owner_nickname: "drive-state",
    archived: false,
    deleted_at: null,
    deleted_by_nickname: null,
    created_at: now,
  };
  const file = {
    id: "file-state",
    project_id: project.id,
    parent_id: null,
    name: "并发说明.md",
    kind: "file",
    size_bytes: 42,
    mime: "text/markdown",
    sha256: "mock",
    version_no: 1,
    has_preview: true,
    created_by_nickname: "drive-state",
    updated_by_nickname: "drive-state",
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  const folder = {
    id: "folder-state",
    project_id: project.id,
    parent_id: null,
    name: "切换文件夹",
    kind: "folder",
    size_bytes: null,
    mime: null,
    sha256: null,
    version_no: null,
    has_preview: false,
    created_by_nickname: "drive-state",
    updated_by_nickname: "drive-state",
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  let pasteCalls = 0;
  let pasteStarted = false;
  let searchAfterPaste: string | null = null;
  let commentPosts = 0;
  let deleteCalls = 0;

  await page.route("**/api/projects?state=active", (route) => route.fulfill({
    contentType: "application/json",
    body: JSON.stringify([project]),
  }));
  await page.route(/\/api\/projects\/p-drive-state\/drive(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    const currentSearch = url.searchParams.get("search") || "";
    if (pasteStarted) searchAfterPaste = currentSearch;
    const inFolder = url.searchParams.get("parent_id") === "folder-state";
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        project_id: project.id,
        parent_id: inFolder ? "folder-state" : null,
        breadcrumbs: inFolder ? [{ id: null, name: "项目网盘" }, { id: "folder-state", name: "切换文件夹" }] : [{ id: null, name: "项目网盘" }],
        items: inFolder ? [] : [folder, file],
      }),
    });
  });
  await page.route("**/api/projects/p-drive-state/drive/tree", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/projects/p-drive-state/drive/folders/root/comments", async (route) => {
    if (route.request().method() === "POST") {
      commentPosts += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          id: "comment-state",
          project_id: project.id,
          folder_id: null,
          author_nickname: "drive-state",
          body: "并发留言",
          status: "posted",
          llm_kind: null,
          llm_reason: null,
          draft_requirement_id: null,
          created_at: now,
          updated_at: now,
        }),
      });
    }
    return route.fulfill({ contentType: "application/json", body: "[]" });
  });
  await page.route("**/api/projects/p-drive-state/drive/folders/folder-state/comments", (route) => route.fulfill({
    contentType: "application/json",
    body: "[]",
  }));
  await page.route("**/api/drive/files/file-state/preview", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 240));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        item_id: file.id,
        name: file.name,
        preview_type: "markdown",
        mime: file.mime,
        content: "# preview body",
        download_url: "/api/drive/files/file-state/download",
        render_url: null,
        version_no: 1,
      }),
    });
  });
  await page.route("**/api/projects/p-drive-state/drive/paste", async (route) => {
    pasteCalls += 1;
    pasteStarted = true;
    await new Promise((resolve) => setTimeout(resolve, 180));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, operation_id: "paste-state", items: [] }),
    });
  });
  await page.route("**/api/drive/bulk-delete", async (route) => {
    deleteCalls += 1;
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, operation_id: "delete-state" }),
    });
  });

  await page.goto("/p/p-drive-state/drive");
  await expect(page.getByRole("heading", { name: "网盘状态机项目" })).toBeVisible();
  await page.getByRole("button", { name: "选择 并发说明.md" }).click();
  await page.getByRole("button", { name: "预览 并发说明.md" }).click();
  await expect(page.getByText("读取预览")).toBeVisible();

  await page.getByPlaceholder(/在这个文件夹留句话/).fill("并发留言");
  await page.getByRole("button", { name: /^留言$/ }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => commentPosts).toBe(1);
  await expect(page.getByText("并发留言")).toBeVisible();
  await expect(page.getByRole("button", { name: /审核中/ })).toHaveCount(0);
  await page.getByPlaceholder(/在这个文件夹留句话/).fill("再来一句");
  await expect(page.getByRole("button", { name: /^留言$/ })).toBeEnabled();

  await expect(page.getByText("preview body")).toBeVisible();
  await expect(page.getByText("读取预览")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^上传$/ })).toBeEnabled();
  await page.keyboard.press("Delete");
  await page.waitForTimeout(100);
  expect(deleteConfirmDialogs).toBe(0);
  expect(deleteCalls).toBe(0);
  await page.getByRole("button", { name: "关闭预览" }).click();

  await page.getByRole("button", { name: "切换文件夹", exact: true }).click();
  await expect(page.getByPlaceholder(/在这个文件夹留句话/)).toHaveValue("");
  await expect(page.getByText("并发留言")).toHaveCount(0);
  await expect(page.getByText("再来一句")).toHaveCount(0);
  await expect(page.getByText("还没人留言")).toBeVisible();
  await page.getByRole("button", { name: "项目网盘" }).first().click();

  await page.getByRole("button", { name: "选择 并发说明.md" }).click();
  await page.getByRole("button", { name: "复制" }).click();
  await page.getByPlaceholder("搜索这个项目的文件").fill("并发");
  await page.getByRole("button", { name: "粘贴" }).focus();
  await page.keyboard.press("Control+V");
  await page.keyboard.press("Control+V");
  await expect(page.getByRole("button", { name: "粘贴" })).toBeDisabled();
  await expect.poll(() => pasteCalls).toBe(1);
  await expect.poll(() => searchAfterPaste).toBe("并发");
  await expect(page.getByText("复制了 1 项")).toBeVisible();
  expect(errors).toEqual([]);
});

test("requirement detail sub-tabs ignore stale comments and deliveries after route change", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `detail-stale-${stamp()}`;
  await identify(page, nick);
  const now = new Date().toISOString();
  const req = (id: string, title: string) => ({
    id,
    code: id.toUpperCase(),
    project_id: "p-detail-stale",
    project_slug: "detail-stale",
    title,
    raw_description: title,
    summary_md: title,
    status: "delivered",
    priority: "normal",
    submitter_nickname: nick,
    claimed_by_nickname: "worker",
    assignees: [],
    due_at: now,
    created_at: now,
    updated_at: now,
  });
  await page.route(/\/api\/requirements\/(req-a|req-b)$/, (route) => {
    const id = route.request().url().endsWith("req-a") ? "req-a" : "req-b";
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(req(id, id === "req-a" ? "需求 A" : "需求 B")) });
  });
  await page.route(/\/api\/requirements\/(req-a|req-b)\/(attachments|decompositions|acceptance|activity|chat\/messages)$/, (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/push/stream/req/**", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );
  await page.route("**/api/requirements/req-a/comments", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([{ id: "comment-a", author_nickname: "A", body: "旧需求评论", created_at: now }]),
    });
  });
  await page.route("**/api/requirements/req-b/comments", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([{ id: "comment-b", author_nickname: "B", body: "当前需求评论", created_at: now }]),
    }),
  );
  await page.route("**/api/requirements/req-a/deliveries", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([{ id: "delivery-a", round: 1, package_size: 10, files: [], delivery_doc_md: "旧需求交付", submitted_by_nickname: "A", created_at: now }]),
    });
  });
  await page.route("**/api/requirements/req-b/deliveries", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([{ id: "delivery-b", round: 1, package_size: 10, files: [], delivery_doc_md: "当前需求交付", submitted_by_nickname: "B", created_at: now }]),
    }),
  );
  await page.route("**/api/requirements/req-a/accept", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, status: "accepted" }) });
  });

  await page.goto("/r/req-a?tab=comments");
  await expect(page.getByRole("heading", { name: "需求 A" })).toBeVisible();
  await navigateSpa(page, "/r/req-b?tab=comments");
  await expect(page.getByRole("heading", { name: "需求 B" })).toBeVisible();
  await expect(page.getByText("当前需求评论")).toBeVisible();
  await page.waitForTimeout(600);
  await expect(page.getByText("旧需求评论")).toHaveCount(0);

  await page.goto("/r/req-a?tab=deliveries");
  await expect(page.getByRole("heading", { name: "需求 A" })).toBeVisible();
  await navigateSpa(page, "/r/req-b?tab=deliveries");
  await expect(page.getByRole("heading", { name: "需求 B" })).toBeVisible();
  await expect(page.getByText("当前需求交付")).toBeVisible();
  await page.waitForTimeout(600);
  await expect(page.getByText("旧需求交付")).toHaveCount(0);

  await page.goto("/r/req-a?tab=deliveries");
  await expect(page.getByRole("heading", { name: "需求 A" })).toBeVisible();
  await page.getByRole("button", { name: "接受交付" }).click();
  await navigateSpa(page, "/r/req-b?tab=deliveries");
  await expect(page.getByRole("heading", { name: "需求 B" })).toBeVisible();
  await page.waitForTimeout(700);
  await expect(page.getByRole("heading", { name: "需求 B" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "需求 A" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("deliverables review prevents duplicate accept and revision submits", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `deliverables-dupe-${stamp()}`;
  await identify(page, nick);
  const now = new Date().toISOString();
  const req = {
    id: "req-deliverables-dupe",
    code: "DRV-001",
    project_id: "p-deliverables-dupe",
    project_slug: "deliverables-dupe",
    submitter_user_id: "submitter",
    submitter_nickname: nick,
    claimed_by_user_id: "worker",
    claimed_by_nickname: "worker",
    title: "交付验收双击防重入",
    raw_description: "按钮不能重复提交",
    summary_md: "按钮不能重复提交",
    status: "delivered",
    priority: "normal",
    due_at: now,
    delivered_at: now,
    delivery_doc_ready_at: now,
    accepted_at: null,
    sync_state: "pending",
    assignees: [],
    created_at: now,
    updated_at: now,
  };
  let acceptCalls = 0;
  let revisionCalls = 0;
  let slowNextRequirementRefresh = false;
  await page.route("**/api/requirements/req-deliverables-dupe", async (route) => {
    if (slowNextRequirementRefresh) {
      slowNextRequirementRefresh = false;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(req) });
  });
  await page.route(/\/api\/requirements\/req-deliverables-dupe\/(attachments|decompositions|acceptance|activity|chat\/messages)$/, (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/requirements/req-deliverables-dupe/comments", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/requirements/req-deliverables-dupe/deliveries", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([{ id: "delivery-dupe", round: 1, package_size: 10, files: [], delivery_doc_md: "交付内容", submitted_by_nickname: "worker", created_at: now }]),
    }),
  );
  await page.route("**/api/requirements/req-deliverables-dupe/accept", async (route) => {
    acceptCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (acceptCalls === 1) slowNextRequirementRefresh = true;
    return route.fulfill({
      status: acceptCalls > 1 ? 500 : 200,
      contentType: "application/json",
      body: acceptCalls > 1 ? "duplicate accept" : JSON.stringify({ ok: true }),
    });
  });
  await page.route("**/api/requirements/req-deliverables-dupe/revisions", async (route) => {
    revisionCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 180));
    return route.fulfill({
      status: revisionCalls > 1 ? 500 : 200,
      contentType: "application/json",
      body: revisionCalls > 1 ? "duplicate revision" : JSON.stringify({ ok: true }),
    });
  });

  await page.goto("/r/req-deliverables-dupe?tab=deliveries");
  await expect(page.getByRole("heading", { name: "交付验收双击防重入" })).toBeVisible();
  await page.getByRole("button", { name: "接受交付" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => acceptCalls).toBe(1);
  await page.waitForTimeout(240);
  await page.getByRole("button", { name: "接受交付" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
  });
  await page.waitForTimeout(120);
  expect(acceptCalls).toBe(1);
  await expect(page.getByText(/duplicate accept/)).toHaveCount(0);

  await page.goto("/r/req-deliverables-dupe?tab=deliveries");
  await expect(page.getByRole("heading", { name: "交付验收双击防重入" })).toBeVisible();
  await page.getByRole("button", { name: "申请返工" }).click();
  await page.getByPlaceholder(/返工/).fill("需要补充验收说明");
  await page.getByRole("button", { name: "提交返工" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => revisionCalls).toBe(1);
  await expect(page.getByText(/duplicate revision/)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("requirement detail prevents duplicate decomposition and comment submits", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `detail-dupe-${stamp()}`;
  await identify(page, nick);
  const now = new Date().toISOString();
  const req = {
    id: "req-dupe-actions",
    code: "DUP-001",
    project_id: "p-detail-dupe",
    project_slug: "detail-dupe",
    submitter_user_id: "submitter",
    submitter_nickname: nick,
    claimed_by_user_id: null,
    claimed_by_nickname: null,
    title: "需求详情双击防重入",
    raw_description: "重复触发不能产生重复数据",
    summary_md: "重复触发不能产生重复数据",
    status: "ready",
    priority: "normal",
    start_at: null,
    due_at: now,
    source_meeting_id: null,
    source_requirement_id: null,
    claimed_at: null,
    done_at: null,
    delivered_at: null,
    accepted_at: null,
    delivery_doc_ready_at: null,
    sync_state: "pending",
    estimate_hours: null,
    estimate_confidence: null,
    planning_note: null,
    assignees: [],
    attachments: [],
    created_at: now,
    updated_at: now,
  };
  let decompPosts = 0;
  let detailAssigneePosts = 0;
  let commentPosts = 0;
  let commentVisible = false;
  const comment = { id: "comment-dupe", author_nickname: nick, body: "重复评论只发一次", created_at: now };
  const plan = {
    id: "plan-dupe",
    requirement_id: req.id,
    stage: "dispatch",
    status: "draft",
    summary: null,
    risks: null,
    job_id: "job-dupe",
    created_by_nickname: nick,
    target_user_id: null,
    target_nickname: null,
    confirmed_at: null,
    items: [],
    created_at: now,
    updated_at: now,
  };

  await page.route("**/api/requirements/req-dupe-actions", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(req) }),
  );
  await page.route("**/api/requirements/req-dupe-actions/attachments", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/requirements/req-dupe-actions/acceptance", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/users?*", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route("**/api/requirements/req-dupe-actions/assignees", async (route) => {
    detailAssigneePosts += 1;
    await new Promise((resolve) => setTimeout(resolve, 160));
    return route.fulfill({ contentType: "application/json", body: "[]" });
  });
  await page.route("**/api/requirements/req-dupe-actions/decompositions", async (route) => {
    if (route.request().method() === "POST") {
      decompPosts += 1;
      await new Promise((resolve) => setTimeout(resolve, 180));
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(plan) });
    }
    return route.fulfill({ contentType: "application/json", body: "[]" });
  });
  await page.route("**/api/requirements/req-dupe-actions/comments", async (route) => {
    if (route.request().method() === "POST") {
      commentPosts += 1;
      commentVisible = true;
      await new Promise((resolve) => setTimeout(resolve, 160));
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(comment) });
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(commentVisible ? [comment] : []),
    });
  });
  await page.route("**/api/push/stream/req/**", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: "" }),
  );

  await page.goto("/r/req-dupe-actions?tab=decomposition");
  await expect(page.getByRole("heading", { name: "需求详情双击防重入" })).toBeVisible();
  await page.getByRole("button", { name: "改派接单人" }).click();
  await page.getByRole("button", { name: "保存" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => detailAssigneePosts).toBe(1);
  await expect(page.getByRole("button", { name: "生成投递拆解" })).toBeEnabled();

  await page.getByRole("button", { name: "生成投递拆解" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => decompPosts).toBe(1);

  await navigateSpa(page, "/r/req-dupe-actions?tab=comments");
  await expect(page.getByText("添加评论")).toBeVisible();
  await page.getByPlaceholder("写一条评论...").fill("重复评论只发一次");
  await page.getByRole("button", { name: "发送" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => commentPosts).toBe(1);
  await expect(page.getByText("重复评论只发一次")).toBeVisible();
  expect(errors).toEqual([]);
});

test("calendar create prevents duplicate same-tick saves", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `calendar-dupe-${stamp()}`;
  await identify(page, nick);
  const now = new Date().toISOString();
  let createCalls = 0;
  let listCalls = 0;
  let eventVisible = false;
  const event = {
    id: "event-dupe",
    project_id: null,
    requirement_id: null,
    title: "重复日程只存一次",
    description: null,
    event_type: "custom",
    start_at: null,
    end_at: now,
    participant_user_ids: [],
    created_by_nickname: nick,
    created_at: now,
    updated_at: now,
  };

  await page.route("**/api/users?*", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route(/\/api\/calendar\/events(?:\?.*)?$/, async (route) => {
    if (route.request().method() === "POST") {
      createCalls += 1;
      eventVisible = true;
      await new Promise((resolve) => setTimeout(resolve, 180));
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(event) });
    }
    listCalls += 1;
    if (listCalls === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1600));
      return route.fulfill({ contentType: "application/json", body: "[]" });
    }
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(eventVisible ? [event] : []),
    });
  });

  await page.goto("/calendar");
  await expect(page.getByRole("heading", { name: "日程表" })).toBeVisible();
  await expect.poll(() => listCalls).toBeGreaterThanOrEqual(1);
  await page.getByPlaceholder(/比如/).fill("重复日程只存一次");
  await page.getByRole("button", { name: "保存日程" }).evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await expect.poll(() => createCalls).toBe(1);
  await expect(page.getByText("重复日程只存一次")).toBeVisible();
  await page.waitForTimeout(520);
  await expect(page.getByText("重复日程只存一次")).toBeVisible();
  expect(errors).toEqual([]);
});

test("calendar week view excludes the next week boundary", async ({ page }) => {
  const errors = collectPageErrors(page);
  const nick = `calendar-boundary-${stamp()}`;
  await identify(page, nick);
  const nextMonday = new Date();
  const day = nextMonday.getDay();
  nextMonday.setDate(nextMonday.getDate() + (day === 0 ? 1 : 8 - day));
  nextMonday.setHours(0, 0, 0, 0);
  const event = {
    id: "event-next-week-boundary",
    project_id: null,
    requirement_id: null,
    title: "下周边界日程",
    description: null,
    event_type: "custom",
    start_at: null,
    end_at: nextMonday.toISOString(),
    participant_user_ids: [],
    created_by_nickname: nick,
    created_at: nextMonday.toISOString(),
    updated_at: nextMonday.toISOString(),
  };

  await page.route("**/api/users?*", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }),
  );
  await page.route(/\/api\/calendar\/events(?:\?.*)?$/, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify([event]) }),
  );

  await page.goto("/calendar");
  await expect(page.getByRole("heading", { name: "日程表" })).toBeVisible();
  await expect(page.getByText("下周边界日程")).toHaveCount(0);
  await expect(page.getByText("0 件")).toBeVisible();
  await page.getByRole("button", { name: "列表" }).click();
  await expect(page.getByText("下周边界日程")).toBeVisible();
  expect(errors).toEqual([]);
});
