import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_LOG_FILTER,
  emptyRepoSessionState,
  filterCommits,
  REPO_CHANGE_SUPPRESS_MS,
  useRepo,
} from "./repo";
import { authorPattern } from "../lib/filterMenu";
import type { CommitEntry, RepoStatus, WorktreeEntry } from "../lib/types";

// 打桩 IPC（spec 测试决策：前端 store 以打桩 IPC 测状态流转）
vi.mock("../lib/ipc", () => {
  const ipcMock = {
    getConfig: vi.fn(async () => ({ recent_repos: [], theme: "system" })),
    setTheme: vi.fn(async () => {}),
    removeRecent: vi.fn(async () => {}),
    pickDirectory: vi.fn(),
    openRepo: vi.fn(),
    closeRepoSession: vi.fn(async () => {}),
    cloneRepo: vi.fn(),
    initRepo: vi.fn(),
    getLog: vi.fn(),
    getUserIdentity: vi.fn(async () => ({ name: null, email: null })),
    getCommitDetail: vi.fn(),
    getStatus: vi.fn(),
    getWorktreeDiff: vi.fn(),
    getBranchSummary: vi.fn(),
    stage: vi.fn(async () => {}),
    unstage: vi.fn(async () => {}),
    commit: vi.fn(),
    fetch: vi.fn(),
    pull: vi.fn(),
    push: vi.fn(),
    switchBranch: vi.fn(async () => {}),
    stashPush: vi.fn(async () => {}),
    createBranch: vi.fn(async () => {}),
    deleteBranch: vi.fn(async () => {}),
    branchUnmergedCount: vi.fn(async () => 0),
    renameBranch: vi.fn(async () => {}),
    resetBranch: vi.fn(async () => {}),
    undoCommit: vi.fn(async () => "已撤销提交 abc1234（改动已退回暂存区）"),
    pushUpstream: vi.fn(async () => ""),
    pushTo: vi.fn(async () => ""),
    pushAllRemotes: vi.fn(async () => ""),
    listRemotes: vi.fn(async () => ["origin"]),
    remoteUrl: vi.fn(async () => "https://github.com/kfumi/fumi-git.git"),
    listRefs: vi.fn(async () => []),
    mergeRef: vi.fn(async () => ""),
    abortOperation: vi.fn(async () => {}),
    stashList: vi.fn(async () => []),
    stashDiff: vi.fn(async () => ""),
    stashApply: vi.fn(async () => {}),
    stashDrop: vi.fn(async () => {}),
    discardWorktree: vi.fn(async () => {}),
    deleteUntracked: vi.fn(async () => {}),
    discardStaged: vi.fn(async () => {}),
    discardStagedNew: vi.fn(async () => {}),
    discardAll: vi.fn(async () => {}),
    conflictVersions: vi.fn(async () => ({ base: "base\n", ours: "ours\n", theirs: "theirs\n" })),
    readWorktreeFile: vi.fn(async () => ""),
    writeWorktreeFile: vi.fn(async () => {}),
    resolveTake: vi.fn(async () => {}),
    continueOperation: vi.fn(async () => ""),
    openInEditor: vi.fn(async () => {}),
    revertCommit: vi.fn(async () => ""),
    cherryPick: vi.fn(async () => ""),
    cherryPickSkip: vi.fn(async () => {}),
    cherryPickKeep: vi.fn(async () => ""),
    deleteRemoteBranch: vi.fn(async () => ""),
    setUpstream: vi.fn(async () => {}),
    unsetUpstream: vi.fn(async () => {}),
    createTag: vi.fn(async () => {}),
    checkoutCommit: vi.fn(async () => {}),
    rebase: vi.fn(async () => ""),
    getCompare: vi.fn(async () => ({ base: null, head: null, files: [], patch: "" })),
    amendMessage: vi.fn(async () => ""),
    listWorktrees: vi.fn(async () => []),
    worktreeAdd: vi.fn(async () => {}),
    worktreeRemove: vi.fn(async () => {}),
    worktreeLock: vi.fn(async () => {}),
    worktreeUnlock: vi.fn(async () => {}),
    worktreePrune: vi.fn(async () => {}),
    worktreeDirtyFiles: vi.fn(async () => []),
    // AI 冲突建议（只读；写盘仍走 writeWorktreeFile）
    suggestConflictResolutions: vi.fn(async () => []),
    cancelAiGeneration: vi.fn(async () => {}),
  };
  return {
    ipc: ipcMock,
    setActiveRepoPath: vi.fn(),
    asGitError: async (e: unknown) => e,
    asAiError: async (e: unknown) => e,
    listenRepoChanged: vi.fn(async () => async () => {}),
  };
});

const { ipc } = (await import("../lib/ipc")) as typeof import("../lib/ipc") & {
  ipc: Record<string, ReturnType<typeof vi.fn>>;
};

let seq = 0;
const c = (id: string, subject: string, author = "林一帆"): CommitEntry => ({
  id,
  short_id: id.slice(0, 7),
  parents: [],
  author_name: author,
  author_email: "a@b.c",
  time: seq++,
  subject,
  refs: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  useRepo.setState({
    config: {
      recent_repos: [],
      theme: "system",
      ui_font: null,
      mono_font: null,
      font_scale: 1,
      zoom: 1,
      ai: {
        enabled: false,
        provider: "anthropic",
        base_url: "",
        model: "claude-sonnet-5-5",
        language: "auto",
      },
    },
    ...emptyRepoSessionState(),
    meta: null,
    openTabs: [],
    tabSnapshots: {},
    toasts: [],
    writeBusy: false,
    // 刷新闸门与写后抑制窗口：上一个用例若留下在飞的刷新，这里必须复位
    refreshBusy: false,
    refreshDirty: false,
    refreshHeavy: false,
    refreshWaiters: [],
  });
});

describe("filterCommits", () => {
  it("按信息与作者子串过滤，大小写不敏感", () => {
    const commits = [c("1", "feat: 图谱渲染"), c("2", "chore: 升级", "kevin"), c("3", "fix: lane", "Kevin")];
    expect(filterCommits(commits, "图谱").map((x) => x.id)).toEqual(["1"]);
    expect(filterCommits(commits, "kevin").map((x) => x.id)).toEqual(["2", "3"]);
    expect(filterCommits(commits, "").length).toBe(3);
  });
});

describe("store 状态流转（打桩 IPC）", () => {
  it("openRepo 成功：meta/commits/status/summary 就位，最近列表刷新", async () => {
    (ipc.openRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "demo", path: "D:/demo", branch: "main" });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [c("a", "first")], done: true });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({ staged: [], unstaged: [], branch: "main" });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue({
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
    });

    const ok = await useRepo.getState().openRepo("D:/demo");
    expect(ok).toBe(true);
    const s = useRepo.getState();
    expect(s.meta?.name).toBe("demo");
    expect(s.commits.length).toBe(1);
    expect(s.status).not.toBeNull();
    expect(s.summary).not.toBeNull();
  });

  it("openRepo 失败：toast 结构化错误，仓库未打开", async () => {
    (ipc.openRepo as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "NotARepo",
      message: "不是 git 仓库",
    });
    const ok = await useRepo.getState().openRepo("D:/nope");
    expect(ok).toBe(false);
    expect(useRepo.getState().meta).toBeNull();
    const toasts = useRepo.getState().toasts;
    const toast = toasts[toasts.length - 1];
    expect(toast?.kind).toBe("err");
    expect(toast?.text).toContain("不是 git 仓库");
  });

  it("remote：busy 提示就地转场为结果（成功 ok / 失败 err）", async () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      commits: [],
      logDone: true,
    });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.pull as ReturnType<typeof vi.fn>).mockResolvedValue("已拉取 origin/main");
    (ipc.push as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "没有配置上游",
    });

    await useRepo.getState().remote("pull");
    let s = useRepo.getState();
    expect(s.toasts).toHaveLength(1); // busy 被原地改写，不叠加
    expect(s.toasts[0].kind).toBe("ok");
    expect(s.toasts[0].text).toBe("已拉取 origin/main");

    await useRepo.getState().remote("push");
    s = useRepo.getState();
    expect(s.toasts).toHaveLength(2);
    expect(s.toasts[1].kind).toBe("err");
    expect(s.toasts[1].text).toContain("没有配置上游");

    useRepo.getState().dismissToast(s.toasts[1].id);
    expect(useRepo.getState().toasts).toHaveLength(1);
  });

  it("stage 后工作区状态即时刷新", async () => {
    (ipc.getStatus as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ staged: [], unstaged: [{ path: "a.ts", old_path: null, status: "M" }], branch: "main" })
      .mockResolvedValueOnce({ staged: [{ path: "a.ts", old_path: null, status: "M" }], unstaged: [], branch: "main" });
    const store = useRepo.getState();
    useRepo.setState({ status: await ipc.getStatus() });
    await store.stage(["a.ts"]);
    expect(ipc.stage).toHaveBeenCalledWith(["a.ts"]);
    expect(useRepo.getState().status?.staged.length).toBe(1);
  });

  it("loadMore 几何增长：limit 随已加载数量扩大", async () => {
    (ipc.openRepo as ReturnType<typeof vi.fn>).mockResolvedValue({ name: "d", path: "D:/d", branch: "main" });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: false });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    await useRepo.getState().openRepo("D:/d");
    useRepo.setState({ commits: [c("x", "x")], logDone: false });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: false });
    await useRepo.getState().loadMore();
    const [, limit] = (ipc.getLog as ReturnType<typeof vi.fn>).mock.lastCall as [number, number];
    expect(limit).toBe(200); // 已加载 1 条 → max(200, 1/4) = 200
    useRepo.setState({ commits: Array.from({ length: 1000 }, (_, i) => c(`k${i}`, `k${i}`)) });
    await useRepo.getState().loadMore();
    const [, limit2] = (ipc.getLog as ReturnType<typeof vi.fn>).mock.lastCall as [number, number];
    expect(limit2).toBe(250); // max(200, 1000/4)
  });
});

describe("全量引用（侧栏数据源）", () => {
  const ref = (name: string, kind: "branch" | "remote" | "tag", tip: string, time = 0) => ({
    name,
    kind,
    tip,
    time,
  });

  it("refresh 取全量 refs：tip 不在已加载提交里的分支/标签照样进侧栏", async () => {
    // 关键回归：老分支的 tip 落在已加载的 200 条之外，仍必须出现在侧栏
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    useRepo.setState({ commits: [c("new", "new")], logDone: true });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [c("new", "new")], done: true });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue([
      ref("main", "branch", "new"),
      ref("stale", "branch", "ancient"), // 不在 commits 里
      ref("old-tag", "tag", "ancient", 5),
      ref("origin/main", "remote", "new"),
    ]);

    await useRepo.getState().refresh();

    const names = useRepo.getState().refs.map((e) => e.name);
    expect(names).toContain("stale");
    expect(names).toContain("old-tag");
    // refs 不从 commits 推导：不在 commits 里的 tip 也在
    expect(useRepo.getState().refs.find((e) => e.name === "stale")?.tip).toBe("ancient");
    // 同名的本地分支与远程 ref 都在，互不覆盖
    expect(names.filter((n) => n === "main" || n === "origin/main").length).toBe(2);
  });

  it("listRefs 失败不阻断 refresh：侧栏退化为空列表而非整体报错", async () => {
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [c("a", "a")], done: true });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.listRefs as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("boom"));

    await useRepo.getState().refresh();

    expect(useRepo.getState().commits.length).toBe(1);
    expect(useRepo.getState().refs).toEqual([]);
  });

  it("selectRefTip：tip 尚未加载时先翻页找到它，再定位", async () => {
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    useRepo.setState({ commits: [c("a", "a")], logDone: false });
    (ipc.getLog as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ commits: [c("m1", "m1"), c("m2", "m2")], done: false }) // 还没到目标
      .mockResolvedValueOnce({ commits: [c("ancient", "ancient")], done: true });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: { id: "ancient", short_id: "ancient", subject: "s", author_name: "林", author_email: "a@b.c", time: 1, parents: [], refs: [] },
      files: [],
      patch: "",
    });

    await useRepo.getState().selectRefTip("ancient");

    expect(ipc.getLog).toHaveBeenCalledTimes(2); // 为找到目标翻了一页
    expect(useRepo.getState().selectedId).toBe("ancient");
    expect(useRepo.getState().scrollToId).toBe("ancient");
    expect(useRepo.getState().mainTab).toBe("history");
  });

  it("selectRefTip：翻页拿不到新提交时收手，不空转", async () => {
    // --skip 偏移在翻页间 ref 变动时会返回整页已见过的提交，此时不能死循环
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    useRepo.setState({ commits: [c("a", "a")], logDone: false });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [c("a", "a")], done: false });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("bad object"));

    await useRepo.getState().selectRefTip("gone");

    expect(ipc.getLog).toHaveBeenCalledTimes(1); // 只试一次就收手
  });

  it("selectRefTip：目标已加载时不再翻页", async () => {
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    useRepo.setState({ commits: [c("a", "a")], logDone: false });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: { id: "a", short_id: "a", subject: "s", author_name: "林", author_email: "a@b.c", time: 1, parents: [], refs: [] },
      files: [],
      patch: "",
    });

    await useRepo.getState().selectRefTip("a");

    expect(ipc.getLog).not.toHaveBeenCalled();
    expect(useRepo.getState().selectedId).toBe("a");
  });

  it("selectRefTip：滚动触发的翻页还在飞时，等它落地再继续，不空转", async () => {
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    useRepo.setState({ commits: [c("a", "a")], logDone: false, loadingMore: true }); // 模拟在飞的翻页
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [c("ancient", "ancient")], done: true });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: { id: "ancient", short_id: "ancient", subject: "s", author_name: "林", author_email: "a@b.c", time: 1, parents: [], refs: [] },
      files: [],
      patch: "",
    });
    // 在飞的那次翻页 shortly 后落地（把 loadingMore 拉下来）
    setTimeout(() => useRepo.setState({ loadingMore: false }), 20);

    await useRepo.getState().selectRefTip("ancient");

    // 起始 loadingMore=true，若不等待就会空转上百次；实际只该再翻一次
    expect(ipc.getLog).toHaveBeenCalledTimes(1);
    expect(useRepo.getState().selectedId).toBe("ancient");
  });

  it("selectRefTip：历史已尽仍找不到时不无限翻页", async () => {
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    useRepo.setState({ commits: [c("a", "a")], logDone: true });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("bad object"));

    await useRepo.getState().selectRefTip("gone");

    expect(ipc.getLog).not.toHaveBeenCalled(); // logDone 直接短路
    expect(useRepo.getState().selectedId).toBe("gone");
  });
});

describe("提交详情文件 tab", () => {
  it("select 成功后 tab 清空（点文件才展开）；openDetailFile 打开/去重/激活", async () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      openFiles: ["src/old.ts"],
      detailFile: "src/old.ts",
    });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: { id: "a", short_id: "a", subject: "s", author_name: "林", author_email: "a@b.c", time: 1, parents: [], refs: [] },
      files: [
        { path: "src/a.ts", old_path: null, status: "M", add: 1, del: 0, binary: false },
        { path: "src/b.ts", old_path: null, status: "A", add: 2, del: 0, binary: false },
      ],
      patch: "",
    });

    await useRepo.getState().select("a");
    let s = useRepo.getState();
    expect(s.openFiles).toEqual([]); // 默认不展示 diff 面板
    expect(s.detailFile).toBeNull();

    useRepo.getState().openDetailFile("src/a.ts");
    useRepo.getState().openDetailFile("src/b.ts");
    s = useRepo.getState();
    expect(s.openFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(s.detailFile).toBe("src/b.ts");

    useRepo.getState().openDetailFile("src/a.ts"); // 已打开 → 仅激活，不重复
    s = useRepo.getState();
    expect(s.openFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(s.detailFile).toBe("src/a.ts");

    await useRepo.getState().select(null);
    s = useRepo.getState();
    expect(s.openFiles).toEqual([]);
    expect(s.detailFile).toBeNull();
  });

  it("closeDetailFile：关闭激活 tab 时激活相邻，全部关闭后为空", () => {
    useRepo.setState({ openFiles: ["a.ts", "b.ts", "c.ts"], detailFile: "b.ts" });
    useRepo.getState().closeDetailFile("b.ts");
    expect(useRepo.getState().detailFile).toBe("c.ts");

    useRepo.setState({ openFiles: ["a.ts", "c.ts"], detailFile: "c.ts" });
    useRepo.getState().closeDetailFile("c.ts");
    expect(useRepo.getState().detailFile).toBe("a.ts");

    useRepo.getState().closeDetailFile("a.ts");
    expect(useRepo.getState().openFiles).toEqual([]);
    expect(useRepo.getState().detailFile).toBeNull();
  });
});

describe("工作区文件 diff", () => {
  it("selectWorkFile 拉取 patch；再点同文件收起；点 null 直接收起", async () => {
    (ipc.getWorktreeDiff as ReturnType<typeof vi.fn>).mockResolvedValue("+line3\n");
    await useRepo.getState().selectWorkFile("a.ts", false);
    let s = useRepo.getState();
    expect(s.workFile).toBe("a.ts");
    expect(s.workStaged).toBe(false);
    expect(s.workDiff).toBe("+line3\n");
    expect(ipc.getWorktreeDiff).toHaveBeenCalledWith(false, "a.ts");

    await useRepo.getState().selectWorkFile("a.ts", false); // 同文件 → 收起
    s = useRepo.getState();
    expect(s.workFile).toBeNull();
    expect(s.workDiff).toBeNull();

    await useRepo.getState().selectWorkFile("a.ts", true); // 已暂存版本
    expect(ipc.getWorktreeDiff).toHaveBeenLastCalledWith(true, "a.ts");

    await useRepo.getState().selectWorkFile(null);
    expect(useRepo.getState().workFile).toBeNull();
  });

  it("refresh 后选中文件已不在工作区 → 自动收起；仍在则刷新 diff", async () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      commits: [c("a", "first")],
      logDone: true,
      workFile: "gone.ts",
      workStaged: false,
      workDiff: "old",
    });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [c("a", "first")], done: true });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [{ path: "a.ts", old_path: null, status: "M" }],
      branch: "main",
    });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getWorktreeDiff as ReturnType<typeof vi.fn>).mockResolvedValue("+line3\n");

    await useRepo.getState().refresh();
    expect(useRepo.getState().workFile).toBeNull(); // gone.ts 已消失

    await useRepo.getState().selectWorkFile("a.ts", false);
    (ipc.getWorktreeDiff as ReturnType<typeof vi.fn>).mockResolvedValue("+fresh\n");
    await useRepo.getState().refresh();
    expect(useRepo.getState().workFile).toBe("a.ts"); // 仍在 → diff 刷新
    expect(useRepo.getState().workDiff).toBe("+fresh\n");
  });
});

describe("checkout 安全模型（票 01）", () => {
  const clean = { staged: [], unstaged: [], branch: "main" };
  const dirty = {
    staged: [{ path: "s.ts", old_path: null, status: "M" as const }],
    unstaged: [{ path: "u.ts", old_path: null, status: "M" as const }],
    branch: "main",
  };

  it("干净工作树：直接检出并刷新", async () => {
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(clean);
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await useRepo.getState().checkout("feat");
    expect(ipc.switchBranch).toHaveBeenCalledWith("feat");
    expect(useRepo.getState().dialog).toBeNull();
    expect(useRepo.getState().toasts[0]).toMatchObject({ kind: "ok", text: "已检出到 feat" });
  });

  it("脏工作树：拦截弹三选，不直接检出", async () => {
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(dirty);

    await useRepo.getState().checkout("feat");
    expect(ipc.switchBranch).not.toHaveBeenCalled();
    const d = useRepo.getState().dialog;
    expect(d).not.toBeNull();
    expect(d?.files).toEqual(["s.ts", "u.ts"]);
    expect(d?.actions.map((a) => a.label)).toEqual(["带着改动检出", "贮藏后检出"]);

    d!.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.switchBranch).toHaveBeenCalledWith("feat"));
  });

  it("脏工作树选「贮藏后检出」：先入贮藏再检出", async () => {
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(dirty);
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    await useRepo.getState().checkout("feat");
    const d = useRepo.getState().dialog!;
    // 宿主契约：action.run 返回非 false 时由 DialogHost 关闭对话框
    if (d.actions[1].run("", false) !== false) useRepo.getState().closeDialog();
    await vi.waitFor(() => expect(ipc.switchBranch).toHaveBeenCalledWith("feat"));
    expect(ipc.stashPush).toHaveBeenCalledWith("检出前自动贮藏");
    expect(useRepo.getState().dialog).toBeNull();
  });
});

describe("分支生命周期（票 02）", () => {
  const withRepo = () =>
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  };

  it("createBranch：空名返回错误不发起 IPC；成功后提示并刷新", async () => {
    withRepo();
    logOk();
    expect(await useRepo.getState().createBranch("  ", true)).toContain("不能为空");
    expect(ipc.createBranch).not.toHaveBeenCalled();

    await useRepo.getState().createBranch("feat", true);
    expect(ipc.createBranch).toHaveBeenCalledWith("feat", true, undefined);
    expect(useRepo.getState().toasts[0]).toMatchObject({ kind: "ok" });
  });

  it("createBranch：后端校验错误原样返回给对话框", async () => {
    (ipc.createBranch as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "分支 feat 已存在",
    });
    expect(await useRepo.getState().createBranch("feat", false)).toContain("已存在");
  });

  it("deleteBranchFlow：未合入 → 展示计数后二次强删确认；已合入 → 一次确认", async () => {
    withRepo();
    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(3);
    await useRepo.getState().deleteBranchFlow("feat");
    // 第一步：展示未合入计数
    let d = useRepo.getState().dialog!;
    expect(d.message).toContain("3 个提交未合入");
    expect(d.actions[0].label).toBe("继续");
    d.actions[0].run("", false);
    // 第二步：强制删除确认（spec 决策 #5 双保险）
    d = useRepo.getState().dialog!;
    expect(d.title).toBe("确认强制删除");
    expect(d.actions[0].label).toContain("强制删除");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.deleteBranch).toHaveBeenCalledWith("feat", true));
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));

    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    await useRepo.getState().deleteBranchFlow("temp");
    d = useRepo.getState().dialog!;
    expect(d.actions[0].label).toBe("删除分支");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.deleteBranch).toHaveBeenLastCalledWith("temp", false));
  });

  it("deleteBranchFlow：有上游时提供「同时删除远程分支」勾选，勾选后先删本地再删远程", async () => {
    withRepo();
    useRepo.setState({
      refs: [
        { name: "feat", kind: "branch", tip: "abc1234", upstream: "origin/feat", time: 0 },
        { name: "origin/feat", kind: "remote", tip: "abc1234", upstream: null, time: 0 },
      ],
    });
    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    await useRepo.getState().deleteBranchFlow("feat");
    const d = useRepo.getState().dialog!;
    expect(d.checkbox?.label).toBe("同时删除远程分支 origin/feat");

    d.actions[0].run("", true);
    await vi.waitFor(() => expect(ipc.deleteRemoteBranch).toHaveBeenCalledWith("origin", "feat"));
    expect(ipc.deleteBranch).toHaveBeenCalledWith("feat", false);
    expect(
      (ipc.deleteBranch as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    ).toBeLessThan(
      (ipc.deleteRemoteBranch as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    );
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    const toasts = useRepo.getState().toasts;
    expect(toasts[toasts.length - 1]).toMatchObject({
      kind: "ok",
      text: "已删除分支 feat 与远程 origin/feat",
    });
  });

  it("deleteBranchFlow：远程删除失败时提示本地已删除（部分完成）", async () => {
    withRepo();
    useRepo.setState({
      refs: [{ name: "feat", kind: "branch", tip: "abc1234", upstream: "origin/feat", time: 0 }],
    });
    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    (ipc.deleteRemoteBranch as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      kind: "CommandFailed",
      message: "远程分支不存在：origin/feat",
    });
    await useRepo.getState().deleteBranchFlow("feat");
    useRepo.getState().dialog!.actions[0].run("", true);
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    const toasts = useRepo.getState().toasts;
    const last = toasts[toasts.length - 1];
    expect(last.kind).toBe("err");
    expect(last.text).toContain("本地分支 feat 已删除");
    expect(last.text).toContain("远程分支不存在");
  });

  it("renameBranchFlow：预填原名，同名保持打开，成功后刷新", async () => {
    withRepo();
    logOk();
    useRepo.getState().renameBranchFlow("feat");
    let d = useRepo.getState().dialog!;
    expect(d.input?.initial).toBe("feat");
    expect(await d.actions[0].run("feat", false)).toBe(false); // 同名 → 保持打开
    expect(await d.actions[0].run("feat2", false)).toBeUndefined();
    expect(ipc.renameBranch).toHaveBeenCalledWith("feat", "feat2");
  });
});

describe("图谱提交右键：建分支与 reset（票 03）", () => {
  const withRepo = () =>
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      summary: { branch: "main", upstream: null, ahead: 0, behind: 0 },
    });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  };

  it("createBranch 传入起点提交，透传给 IPC", async () => {
    withRepo();
    logOk();
    await useRepo.getState().createBranch("feat", true, "abc123");
    expect(ipc.createBranch).toHaveBeenCalledWith("feat", true, "abc123");
  });

  it("createBranchFlow：起点 ref 透传到底（「从此处新建分支」= 该分支 tip，不是 HEAD）", async () => {
    withRepo();
    logOk();
    useRepo.getState().createBranchFlow({ ref: "fix/typo", label: "分支 fix/typo" });
    const d = useRepo.getState().dialog!;
    expect(d.message).toContain("分支 fix/typo");
    await d.actions[0].run("feat/new", true);
    expect(ipc.createBranch).toHaveBeenCalledWith("feat/new", true, "fix/typo");
  });

  it("createBranchFlow：不给起点时基于当前 HEAD（ref 为 undefined）", async () => {
    withRepo();
    logOk();
    useRepo.getState().createBranchFlow();
    const d = useRepo.getState().dialog!;
    expect(d.message).toContain("当前 HEAD");
    await d.actions[0].run("feat/x", false);
    expect(ipc.createBranch).toHaveBeenCalledWith("feat/x", false, undefined);
  });

  it("copyText：剪贴板可用时提示已复制", async () => {
    useRepo.setState({ toasts: [] });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await useRepo.getState().copyText("feat/x", "分支名");
    vi.unstubAllGlobals();
    expect(writeText).toHaveBeenCalledWith("feat/x");
    const toasts = useRepo.getState().toasts;
    expect(toasts[toasts.length - 1]).toMatchObject({ kind: "ok", text: "已复制分支名" });
  });

  it("copyText：剪贴板不可用时给错误提示（不静默）", async () => {
    useRepo.setState({ toasts: [] });
    vi.stubGlobal("navigator", {});
    await useRepo.getState().copyText("feat/x", "分支名");
    vi.unstubAllGlobals();
    const toasts = useRepo.getState().toasts;
    expect(toasts[toasts.length - 1]).toMatchObject({
      kind: "err",
      text: "复制分支名失败：剪贴板不可用",
    });
  });

  it("copyCommitMessage：按需拉详情后复制完整信息（body 优先，退回 subject）", async () => {
    useRepo.setState({ toasts: [] });
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: { ...c("abc123def456", "subject 行"), short_id: "abc123d" },
      body: "subject 行\n\n正文段落\n",
      files: [],
      patch: null,
    });
    await useRepo.getState().copyCommitMessage("abc123def456");
    vi.unstubAllGlobals();
    expect(writeText).toHaveBeenCalledWith("subject 行\n\n正文段落");
  });

  describe("复制 Git 地址", () => {
    it("copyRemoteUrl：取 URL 后复制，toast 带远程名", async () => {
      useRepo.setState({ toasts: [] });
      const writeText = vi.fn(async () => {});
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      (ipc.remoteUrl as ReturnType<typeof vi.fn>).mockResolvedValue(
        "https://github.com/kfumi/fumi-git.git",
      );
      await useRepo.getState().copyRemoteUrl("origin");
      vi.unstubAllGlobals();
      expect(ipc.remoteUrl).toHaveBeenCalledWith("origin");
      expect(writeText).toHaveBeenCalledWith("https://github.com/kfumi/fumi-git.git");
      const toasts = useRepo.getState().toasts;
      expect(toasts[toasts.length - 1]).toMatchObject({
        kind: "ok",
        text: "已复制远程地址（origin）",
      });
    });

    it("copyRemoteUrl：读取失败给错误 toast，且不写剪贴板", async () => {
      useRepo.setState({ toasts: [] });
      const writeText = vi.fn(async () => {});
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      (ipc.remoteUrl as ReturnType<typeof vi.fn>).mockRejectedValue({
        kind: "CommandFailed",
        message: "远程 nope 不存在",
      });
      await useRepo.getState().copyRemoteUrl("nope");
      vi.unstubAllGlobals();
      expect(writeText).not.toHaveBeenCalled();
      const toasts = useRepo.getState().toasts;
      expect(toasts[toasts.length - 1]).toMatchObject({ kind: "err" });
      expect(toasts[toasts.length - 1].text).toContain("复制远程地址失败");
      expect(toasts[toasts.length - 1].text).toContain("远程 nope 不存在");
    });

    it("copyRemoteUrl：剪贴板不可用时沿用 copyText 的错误提示", async () => {
      useRepo.setState({ toasts: [] });
      vi.stubGlobal("navigator", {});
      (ipc.remoteUrl as ReturnType<typeof vi.fn>).mockResolvedValue("git@example.com:o/r.git");
      await useRepo.getState().copyRemoteUrl("origin");
      vi.unstubAllGlobals();
      const toasts = useRepo.getState().toasts;
      expect(toasts[toasts.length - 1]).toMatchObject({
        kind: "err",
        text: "复制远程地址（origin）失败：剪贴板不可用",
      });
    });
  });

  it("resetBranchTo：先弹模式选择；硬重置遇脏树再拦截", async () => {
    withRepo();
    logOk();
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [{ path: "a.ts", old_path: null, status: "M" }],
      branch: "main",
    });

    useRepo.getState().resetBranchTo("abc123def");
    let d = useRepo.getState().dialog!;
    expect(d.title).toBe("重置当前分支到此提交");
    expect(d.actions).toHaveLength(3);

    // 软重置直接执行
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.resetBranch).toHaveBeenCalledWith("abc123def", "soft"));

    // 硬重置：脏树 → 二次拦截对话框
    useRepo.getState().resetBranchTo("abc123def");
    d = useRepo.getState().dialog!;
    d.actions[2].run("", false);
    await vi.waitFor(() => expect(useRepo.getState().dialog!.files).toEqual(["a.ts"]));
    expect(ipc.resetBranch).not.toHaveBeenCalledWith("abc123def", "hard");

    // 确认丢弃后才真正硬重置
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.resetBranch).toHaveBeenCalledWith("abc123def", "hard"));
  });

  it("resetBranchTo：干净树硬重置不拦截", async () => {
    withRepo();
    logOk();
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      branch: "main",
    });

    useRepo.getState().resetBranchTo("abc123def");
    const d = useRepo.getState().dialog!;
    d.actions[2].run("", false);
    await vi.waitFor(() => expect(ipc.resetBranch).toHaveBeenCalledWith("abc123def", "hard"));
  });
});

describe("远程同步补全（票 04）", () => {
  const withRepo = () =>
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "feat" },
      summary: { branch: "feat", upstream: "origin/feat", ahead: 1, behind: 1 },
    });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  };

  it("push 无上游：弹远程选择框，单远程锁定 origin，确认后 push -u", async () => {
    withRepo();
    logOk();
    (ipc.listRemotes as ReturnType<typeof vi.fn>).mockResolvedValue(["origin"]);
    (ipc.push as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "NoUpstream",
      message: "分支 feat 还没有上游",
    });

    await useRepo.getState().remote("push");
    const d = useRepo.getState().dialog!;
    expect(d.title).toBe("推送并建立上游关联");
    expect(d.actions).toHaveLength(1); // 单远程 → 只有一个目标
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.pushUpstream).toHaveBeenCalledWith("origin", "feat"));
  });

  it("pushToFlow 无参：弹远程选择框，含上游标注与「推到全部」", async () => {
    withRepo();
    logOk();
    (ipc.listRemotes as ReturnType<typeof vi.fn>).mockResolvedValue(["origin", "gitee"]);

    await useRepo.getState().pushToFlow();
    const d = useRepo.getState().dialog!;
    expect(d.title).toBe("推送到指定远程");
    expect(d.actions.map((a) => a.label)).toEqual([
      "推送到 origin（当前上游）",
      "推送到 gitee",
      "推送到全部远程（origin、gitee）",
    ]);
  });

  it("pushToFlow 指定远程：直接 pushTo，不改上游", async () => {
    withRepo();
    logOk();

    await useRepo.getState().pushToFlow("gitee");
    await vi.waitFor(() => expect(ipc.pushTo).toHaveBeenCalledWith("gitee", "feat"));
    expect(ipc.pushUpstream).not.toHaveBeenCalled();
    expect(useRepo.getState().dialog).toBeNull();
  });

  it("pushAllRemotesFlow：多远程时逐个推送", async () => {
    withRepo();
    logOk();
    useRepo.setState({ remotes: ["origin", "gitee"] });

    await useRepo.getState().pushAllRemotesFlow();
    await vi.waitFor(() => expect(ipc.pushAllRemotes).toHaveBeenCalledWith("feat"));
  });

  it("pushAllRemotesFlow：无远程仓库给引导错误而不是静默成功", async () => {
    withRepo();
    logOk();
    useRepo.setState({ remotes: [] });

    await useRepo.getState().pushAllRemotesFlow();
    expect(ipc.pushAllRemotes).not.toHaveBeenCalled();
    const last = useRepo.getState().toasts[useRepo.getState().toasts.length - 1];
    expect(last.text).toContain("没有配置远程");
  });

  it("分离 HEAD：推送动作给出提示而不是推空分支名", async () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "(HEAD detached at abc1234)" },
      summary: { branch: "(HEAD detached at abc1234)", upstream: null, ahead: 0, behind: 0 },
      remotes: ["origin", "gitee"],
    });
    logOk();

    await useRepo.getState().pushAllRemotesFlow();
    expect(ipc.pushAllRemotes).not.toHaveBeenCalled();
    const last = useRepo.getState().toasts[useRepo.getState().toasts.length - 1];
    expect(last.text).toContain("不在常规分支");
  });

  it("pull 分叉：报错转为合并确认，确认后执行 merge", async () => {
    withRepo();
    logOk();
    (ipc.pull as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "NonFastForward",
      message: "本地与远程历史分叉",
    });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "feat",
    });

    await useRepo.getState().remote("pull");
    const d = useRepo.getState().dialog!;
    expect(d.title).toBe("本地与远程分叉");
    expect(d.message).toContain("origin/feat");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.mergeRef).toHaveBeenCalledWith("origin/feat"));
  });

  it("merge 冲突：刷新后处于合并中 → 错误提示带冲突文件数", async () => {
    withRepo();
    logOk();
    (ipc.mergeRef as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "CONFLICT (content): Merge conflict in a.txt",
    });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [{ path: "a.txt", old_path: null, status: "U" }],
      operation: "merge",
      branch: "feat",
    });

    await useRepo.getState().mergeUpstreamFlow("origin/feat");
    const d = useRepo.getState().dialog!;
    d.actions[0].run("", false);
    await vi.waitFor(() => {
      const t = useRepo.getState().toasts[0];
      expect(t.text).toContain("1 个冲突文件");
    });
  });

  it("abortOperation：按当前 operation 路由中止", async () => {
    withRepo();
    logOk();
    useRepo.setState({
      status: { staged: [], unstaged: [], unmerged: [], operation: "merge", branch: "feat" },
    });
    await useRepo.getState().abortOperation();
    expect(ipc.abortOperation).toHaveBeenCalledWith("merge");
    expect(useRepo.getState().toasts[0]).toMatchObject({ kind: "ok" });
  });
});

describe("stash 管理（票 05）", () => {
  const withRepo = () =>
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      stashes: [
        { index: 0, message: "On main: wip2", time: 1700000002 },
        { index: 1, message: "On main: 第一条", time: 1700000001 },
      ],
    });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
  };

  it("refresh 拉取 stash 列表；查看中条目消失后自动收起", async () => {
    withRepo();
    logOk();
    (ipc.stashList as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([{ index: 0, message: "wip", time: 1 }])
      .mockResolvedValueOnce([]);
    (ipc.stashDiff as ReturnType<typeof vi.fn>).mockResolvedValue("+x");

    await useRepo.getState().selectStash(0);
    expect(useRepo.getState().stashView).toMatchObject({ index: 0, patch: "+x" });
    // 第一次 refresh：条目仍在（新列表覆盖 stashes）→ 查看保持
    await useRepo.getState().refresh();
    expect(useRepo.getState().stashView).toMatchObject({ index: 0 });
    // 第二次 refresh：条目消失 → 自动收起
    await useRepo.getState().refresh();
    expect(useRepo.getState().stashView).toBeNull();
  });

  it("selectStash：再次点击收起；diff 拉取传 index", async () => {
    withRepo();
    (ipc.stashDiff as ReturnType<typeof vi.fn>).mockResolvedValue("+x");
    await useRepo.getState().selectStash(1);
    expect(ipc.stashDiff).toHaveBeenCalledWith(1);
    await useRepo.getState().selectStash(1);
    expect(useRepo.getState().stashView).toBeNull();
  });

  it("stashRestore：apply 保留副本 / pop 成功移除；pop 冲突提示条目保留", async () => {
    withRepo();
    logOk();
    await useRepo.getState().stashRestore(1, false);
    expect(ipc.stashApply).toHaveBeenLastCalledWith(1, false);
    const toasts1 = useRepo.getState().toasts;
    expect(toasts1[toasts1.length - 1]).toMatchObject({ kind: "ok" });

    (ipc.stashApply as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "error: Your local changes would be overwritten",
    });
    (ipc.stashList as ReturnType<typeof vi.fn>).mockResolvedValue([
      { index: 0, message: "wip", time: 1 },
    ]);
    await useRepo.getState().stashRestore(0, true);
    const toasts2 = useRepo.getState().toasts;
    const t = toasts2[toasts2.length - 1]!;
    expect(t.kind).toBe("err");
    expect(t.text).toContain("已保留");
  });

  it("stashDropFlow：确认后删除", async () => {
    withRepo();
    logOk();
    useRepo.getState().stashDropFlow(0);
    const d = useRepo.getState().dialog!;
    expect(d.actions[0].kind).toBe("danger");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.stashDrop).toHaveBeenCalledWith(0));
  });
});

describe("合并分支（通用入口）", () => {
  const withRepo = () =>
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      summary: { branch: "main", upstream: null, ahead: 0, behind: 0 },
    });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
  };

  it("确认后把所选分支合并进当前分支", async () => {
    withRepo();
    logOk();
    await useRepo.getState().mergeBranchFlow("feat");
    const d = useRepo.getState().dialog!;
    expect(d.title).toBe("合并分支");
    expect(d.message).toContain("feat");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.mergeRef).toHaveBeenCalledWith("feat"));
  });

  it("冲突：刷新后 operation=merge → 冲突提示，横幅与冲突清单接管", async () => {
    withRepo();
    logOk();
    (ipc.mergeRef as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "CONFLICT (content): Merge conflict in a.txt",
    });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [{ path: "a.txt", old_path: null, status: "U" }],
      operation: "merge",
      branch: "main",
    });
    await useRepo.getState().mergeBranchFlow("feat");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => {
      const toasts = useRepo.getState().toasts;
      expect(toasts[toasts.length - 1]?.text).toContain("合并产生冲突");
    });
  });
});

describe("丢弃改动（spec US22–25）", () => {
  const withRepo = () =>
    useRepo.setState({ meta: { name: "demo", path: "D:/demo", branch: "main" } });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
  };

  const fe = (path: string, status: "M" | "A" | "D" | "R", old_path: string | null = null) => ({
    path,
    old_path,
    status,
  });

  it("丢弃（批量）：未暂存 M/D → restore，未跟踪 → 删除；单文件不带清单", async () => {
    withRepo();
    logOk();
    useRepo.getState().discardWorktreeFlow([fe("a.ts", "M")]);
    let d = useRepo.getState().dialog!;
    expect(d.actions[0].kind).toBe("danger");
    expect(d.files).toBeUndefined(); // 单文件不展示文件清单
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.discardWorktree).toHaveBeenCalledWith(["a.ts"]));
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));

    // 混合批量：M 走 restore、未跟踪走删除，一次确认
    useRepo.getState().discardWorktreeFlow([fe("u.ts", "M"), fe("n.ts", "A"), fe("v.ts", "D")]);
    d = useRepo.getState().dialog!;
    expect(d.files).toEqual(["u.ts", "n.ts", "v.ts"]);
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.deleteUntracked).toHaveBeenCalledWith(["n.ts"]));
    expect(ipc.discardWorktree).toHaveBeenLastCalledWith(["u.ts", "v.ts"]);
  });

  it("丢弃（批量）：已暂存 M/R 附 old_path；新增走 rm", async () => {
    withRepo();
    logOk();
    useRepo.getState().discardStagedFlow([
      fe("renamed.txt", "R", "old.txt"),
      fe("s.ts", "M"),
      fe("new.ts", "A"),
    ]);
    const d = useRepo.getState().dialog!;
    expect(d.files).toEqual(["old.txt → renamed.txt", "s.ts", "new.ts"]);
    d.actions[0].run("", false);
    await vi.waitFor(() =>
      expect(ipc.discardStaged).toHaveBeenCalledWith(["old.txt", "renamed.txt", "s.ts"]),
    );
    expect(ipc.discardStagedNew).toHaveBeenCalledWith(["new.ts"]);
  });

  it("全部丢弃：列出受影响文件；确认后 discardAll", async () => {
    withRepo();
    logOk();
    useRepo.setState({
      status: {
        staged: [{ path: "s.ts", old_path: null, status: "M" }],
        unstaged: [
          { path: "u.ts", old_path: null, status: "M" },
          { path: "n.ts", old_path: null, status: "A" },
        ],
        unmerged: [],
        operation: null,
        branch: "main",
      },
    });
    useRepo.getState().discardAllFlow();
    const d = useRepo.getState().dialog!;
    expect(d.files).toEqual(["s.ts", "u.ts", "n.ts"]);
    expect(d.actions[0].kind).toBe("danger");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.discardAll).toHaveBeenCalled());
  });

  it("writeBusy 期间拒绝第二个写操作（US31）", async () => {
    withRepo();
    logOk();
    // 手动置忙，模拟在飞操作
    useRepo.setState({ writeBusy: true });
    await useRepo.getState().checkout("feat");
    expect(ipc.switchBranch).not.toHaveBeenCalled();
    useRepo.setState({ writeBusy: false });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
    await useRepo.getState().checkout("feat");
    expect(ipc.switchBranch).toHaveBeenCalledWith("feat");
  });
});

describe("冲突解决视图与逐块取舍（二阶段票 02/03）", () => {
  const withConflict = () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      status: {
        staged: [],
        unstaged: [],
        unmerged: [{ path: "a.txt", old_path: null, status: "U" }],
        operation: "merge",
        branch: "main",
      },
      conflictView: null,
    });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [{ path: "a.txt", old_path: null, status: "U" }],
      operation: "merge",
      branch: "main",
    });
  };

  it("openConflict 拉取三方与结果并打开弹窗；再次点击保持打开", async () => {
    withConflict();
    (ipc.readWorktreeFile as ReturnType<typeof vi.fn>).mockResolvedValue("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\n");
    await useRepo.getState().openConflict("a.txt");
    expect(useRepo.getState().conflictView).toMatchObject({
      path: "a.txt",
      result: expect.stringContaining("<<<<<<<"),
    });
    expect(useRepo.getState().conflictDialogOpen).toBe(true);
    await useRepo.getState().openConflict("a.txt");
    expect(useRepo.getState().conflictView).toMatchObject({ path: "a.txt" });
    expect(useRepo.getState().conflictDialogOpen).toBe(true);
  });

  it("resolveTakeFlow 后文件已解决 → 视图收起", async () => {
    withConflict();
    useRepo.setState({
      conflictView: { path: "a.txt", versions: null, result: "x", loading: false },
    });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [{ path: "a.txt", old_path: null, status: "M" }],
      unstaged: [],
      unmerged: [],
      operation: "merge",
      branch: "main",
    });
    await useRepo.getState().resolveTakeFlow("a.txt", true);
    expect(ipc.resolveTake).toHaveBeenCalledWith("a.txt", true);
    expect(useRepo.getState().conflictView).toBeNull();
  });

  it("markResolvedFlow：仍有冲突标记先警示；干净则直接 add", async () => {
    withConflict();
    useRepo.setState({
      conflictView: { path: "a.txt", versions: null, result: "<<<<<<< HEAD\nx\n>>>>>>> f\n", loading: false },
    });
    (ipc.readWorktreeFile as ReturnType<typeof vi.fn>).mockResolvedValue("<<<<<<< HEAD\nx\n>>>>>>> f\n");
    await useRepo.getState().markResolvedFlow("a.txt");
    let d = useRepo.getState().dialog!;
    expect(d.title).toContain("仍含冲突标记");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.stage).toHaveBeenCalledWith(["a.txt"]));

    (ipc.readWorktreeFile as ReturnType<typeof vi.fn>).mockResolvedValue("resolved\n");
    await useRepo.getState().markResolvedFlow("a.txt");
    await vi.waitFor(() => expect(ipc.stage).toHaveBeenLastCalledWith(["a.txt"]));
  });

  it("continueOperationFlow：冲突未清空拒绝；清空后按 operation 调用", async () => {
    withConflict(); // unmerged = 1
    await useRepo.getState().continueOperationFlow();
    expect(ipc.continueOperation).not.toHaveBeenCalled();

    useRepo.setState({
      status: {
        staged: [],
        unstaged: [],
        unmerged: [],
        operation: "cherry-pick",
        branch: "main",
      },
    });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: "cherry-pick",
      branch: "main",
    });
    await useRepo.getState().continueOperationFlow();
    expect(ipc.continueOperation).toHaveBeenCalledWith("cherry-pick");
  });

  it("chooseConflictSide：按三方合并模型重拼写回并刷新视图内容", async () => {
    withConflict();
    const initial = "h\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> f\ntail\n";
    vi.mocked(ipc.readWorktreeFile).mockResolvedValueOnce(initial);
    useRepo.setState({
      conflictView: {
        path: "a.txt",
        versions: { base: "h\nb\ntail\n", ours: "h\nours\ntail\n", theirs: "h\ntheirs\ntail\n" },
        result: initial,
        loading: false,
      },
    });
    await useRepo.getState().chooseConflictSide("a.txt", 0, "theirs");
    expect(ipc.writeWorktreeFile).toHaveBeenCalledWith("a.txt", "h\ntheirs\ntail\n");
    expect(useRepo.getState().conflictView?.result).toBe("h\ntheirs\ntail\n");
    expect(useRepo.getState().conflictChoices["a.txt"]).toEqual({ 0: "theirs" });
  });

  it("chooseConflictSide：文件在外部被修改时先弹窗确认，避免静默覆盖", async () => {
    withConflict();
    vi.mocked(ipc.readWorktreeFile).mockResolvedValueOnce("externally edited\n");
    useRepo.setState({
      conflictView: {
        path: "a.txt",
        versions: { base: "h\nb\ntail\n", ours: "h\nours\ntail\n", theirs: "h\ntheirs\ntail\n" },
        result: "h\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> f\ntail\n",
        loading: false,
      },
    });
    await useRepo.getState().chooseConflictSide("a.txt", 0, "theirs");
    expect(ipc.writeWorktreeFile).not.toHaveBeenCalled();
    expect(useRepo.getState().dialog?.title).toBe("文件已在外部修改");
  });

  // ── AI 冲突建议：建议只进内存，应用才写盘 ──

  const openTwoRegionConflict = () => {
    withConflict();
    useRepo.setState({
      conflictView: {
        path: "a.txt",
        // 两个冲突区，中间夹一段 clean 上下文
        versions: {
          base: "h\nb1\nmid\nb2\ntail\n",
          ours: "h\nO1\nmid\nO2\ntail\n",
          theirs: "h\nT1\nmid\nT2\ntail\n",
        },
        result: "h\n<<<<<<<\nO1\n=======\nT1\n>>>>>>>\nmid\n<<<<<<<\nO2\n=======\nT2\n>>>>>>>\ntail\n",
        loading: false,
      },
    });
  };

  it("suggestConflictAi：建议进 conflictSuggestions，且不写盘、不改选区", async () => {
    openTwoRegionConflict();
    (ipc.suggestConflictResolutions as ReturnType<typeof vi.fn>).mockResolvedValue([
      { index: 0, choice: "theirs", reason: "对方修了空指针" },
      { index: 1, choice: "ours", reason: "我方更新" },
    ]);

    await useRepo.getState().suggestConflictAi("a.txt");

    expect(useRepo.getState().conflictSuggestions["a.txt"]).toHaveLength(2);
    // 关键约束：生成阶段绝不碰磁盘，也不改选区
    expect(ipc.writeWorktreeFile).not.toHaveBeenCalled();
    expect(useRepo.getState().conflictChoices["a.txt"]).toBeUndefined();
    expect(useRepo.getState().conflictAi.loading).toBe(false);
  });

  it("suggestConflictAi：区域划分在前端算好后传给后端（不传整份文件）", async () => {
    openTwoRegionConflict();
    await useRepo.getState().suggestConflictAi("a.txt");
    const [, path, regions] = (ipc.suggestConflictResolutions as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(path).toBe("a.txt");
    expect(regions.map((r: { index: number }) => r.index)).toEqual([0, 1]);
    // 带上上下文，但不带整份文件
    expect(regions[0].context_after).toEqual(["mid"]);
    expect(regions[0]).not.toHaveProperty("file");
  });

  it("applyConflictSuggestions：一次写盘、合并进选区，并清掉已用建议", async () => {
    openTwoRegionConflict();
    (ipc.readWorktreeFile as ReturnType<typeof vi.fn>).mockResolvedValue(
      "h\n<<<<<<<\nO1\n=======\nT1\n>>>>>>>\nmid\n<<<<<<<\nO2\n=======\nT2\n>>>>>>>\ntail\n",
    );
    useRepo.setState({
      conflictSuggestions: {
        "a.txt": [
          { index: 0, choice: "theirs", reason: "" },
          { index: 1, choice: "ours", reason: "" },
        ],
      },
    });

    await useRepo.getState().applyConflictSuggestions("a.txt");

    // 两个区一次性写回，不是写两次
    expect(ipc.writeWorktreeFile).toHaveBeenCalledTimes(1);
    expect(ipc.writeWorktreeFile).toHaveBeenCalledWith("a.txt", "h\nT1\nmid\nO2\ntail\n");
    expect(useRepo.getState().conflictChoices["a.txt"]).toEqual({ 0: "theirs", 1: "ours" });
    expect(useRepo.getState().conflictSuggestions["a.txt"]).toBeUndefined();
    // 绝不自动 add
    expect(ipc.stage).not.toHaveBeenCalled();
  });

  it("applyConflictSuggestions：外部改动过就先确认，确认前不写盘", async () => {
    openTwoRegionConflict();
    // 磁盘内容与打开时不一致（用户在编辑器里改过）
    (ipc.readWorktreeFile as ReturnType<typeof vi.fn>).mockResolvedValue("完全不同的内容");
    useRepo.setState({
      conflictSuggestions: { "a.txt": [{ index: 0, choice: "ours", reason: "" }] },
    });

    await useRepo.getState().applyConflictSuggestions("a.txt");
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("外部修改");
    expect(ipc.writeWorktreeFile).not.toHaveBeenCalled();

    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.writeWorktreeFile).toHaveBeenCalledTimes(1));
  });

  it("applyConflictSuggestions：只覆盖建议里出现的区，其余区保持未决", async () => {
    openTwoRegionConflict();
    (ipc.readWorktreeFile as ReturnType<typeof vi.fn>).mockResolvedValue("");
    useRepo.setState({
      // 只有区 0 有建议；区 1 应保持冲突标记
      conflictSuggestions: { "a.txt": [{ index: 0, choice: "theirs", reason: "" }] },
    });
    useRepo.setState({ conflictView: { ...useRepo.getState().conflictView!, result: "" } });

    await useRepo.getState().applyConflictSuggestions("a.txt");

    const written = (ipc.writeWorktreeFile as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(written).toContain("T1");
    expect(written).toContain("<<<<<<<"); // 未决区仍写标准标记
    expect(useRepo.getState().conflictChoices["a.txt"]).toEqual({ 0: "theirs" });
  });

  it("suggestAllConflictsAi：串行逐文件，单文件失败隔离", async () => {
    const conflictStatus = {
      staged: [],
      unstaged: [],
      unmerged: [
        { path: "a.txt", old_path: null, status: "U" as const },
        { path: "b.txt", old_path: null, status: "U" as const },
      ],
      operation: "merge" as const,
      branch: "main",
    };
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue(conflictStatus);
    useRepo.setState({ status: conflictStatus });
    (ipc.conflictVersions as ReturnType<typeof vi.fn>).mockResolvedValue({
      base: "h\nb\n",
      ours: "h\nO\n",
      theirs: "h\nT\n",
    });
    let call = 0;
    (ipc.suggestConflictResolutions as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      call++;
      if (call === 1) return [{ index: 0, choice: "ours", reason: "" }];
      throw { kind: "Api", message: "模型跑偏" };
    });

    await useRepo.getState().suggestAllConflictsAi();

    // 第一个文件成功、第二个失败，互不影响
    expect(useRepo.getState().conflictSuggestions["a.txt"]).toHaveLength(1);
    expect(useRepo.getState().conflictSuggestions["b.txt"]).toBeUndefined();
    expect(useRepo.getState().conflictAi.failures).toEqual([
      { path: "b.txt", message: expect.stringContaining("模型跑偏") },
    ]);
    expect(useRepo.getState().conflictAi.loading).toBe(false);
    // 批量也不写盘
    expect(ipc.writeWorktreeFile).not.toHaveBeenCalled();
  });

  it("suggestConflictAi：modify/delete 冲突直接拒绝，不发请求", async () => {
    withConflict();
    useRepo.setState({
      conflictView: {
        path: "a.txt",
        versions: { base: "h\n", ours: "h\nO\n", theirs: null },
        result: "",
        loading: false,
      },
    });
    await useRepo.getState().suggestConflictAi("a.txt");
    expect(ipc.suggestConflictResolutions).not.toHaveBeenCalled();
    expect(useRepo.getState().toasts[useRepo.getState().toasts.length - 1]?.text).toContain("文件级");
  });

  it("discardConflictSuggestions：纯内存丢弃，不影响已选区", async () => {
    useRepo.setState({
      conflictSuggestions: { "a.txt": [{ index: 0, choice: "ours", reason: "" }] },
      conflictChoices: { "a.txt": { 0: "theirs" } },
    });
    useRepo.getState().discardConflictSuggestions("a.txt");
    expect(useRepo.getState().conflictSuggestions["a.txt"]).toBeUndefined();
    expect(useRepo.getState().conflictChoices["a.txt"]).toEqual({ 0: "theirs" });
    expect(ipc.writeWorktreeFile).not.toHaveBeenCalled();
  });

  it("路径不再冲突时，过期建议随刷新清掉", async () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      conflictSuggestions: { "old.txt": [{ index: 0, choice: "ours", reason: "" }] },
      conflictChoices: {},
    });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
    await useRepo.getState().refresh();
    expect(useRepo.getState().conflictSuggestions["old.txt"]).toBeUndefined();
  });
});

describe("revert 与 cherry-pick（二阶段票 04/05）", () => {
  const withRepo = () =>
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      summary: { branch: "main", upstream: null, ahead: 0, behind: 0 },
      commits: [
        { id: "merge1", short_id: "merge1", parents: ["p1", "p2"], author_name: "林", author_email: "a@b.c", time: 3, subject: "Merge", refs: [] },
        { id: "normal1", short_id: "normal1", parents: ["p0"], author_name: "林", author_email: "a@b.c", time: 2, subject: "normal", refs: [] },
      ],
    });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
  };

  it("revertFlow：合并提交解释性拦截，不发 IPC", async () => {
    withRepo();
    logOk();
    await useRepo.getState().revertFlow("merge1");
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("合并提交无法反转");
    expect(ipc.revertCommit).not.toHaveBeenCalled();

    await useRepo.getState().revertFlow("normal1");
    const d2 = useRepo.getState().dialog!;
    d2.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.revertCommit).toHaveBeenCalledWith("normal1"));
  });

  it("cherryPickFlow：脏工作树拒绝；空提交给跳过/放弃选择", async () => {
    withRepo();
    logOk();
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      staged: [],
      unstaged: [{ path: "a.ts", old_path: null, status: "M" }],
      unmerged: [],
      operation: null,
      branch: "main",
    });
    await useRepo.getState().cherryPickFlow("normal1");
    expect(useRepo.getState().dialog).toBeNull(); // 脏树：确认框都不出
    const toasts = useRepo.getState().toasts;
    expect(toasts[toasts.length - 1]?.text ?? "").toContain("工作区不干净");

    // 干净树 → 确认 → 失败但停在 cherry-pick 状态（无未合入文件 = 空提交）→ 选择对话框
    (ipc.cherryPick as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "The previous cherry-pick is now empty",
    });
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: "cherry-pick",
      branch: "main",
    });
    await useRepo.getState().cherryPickFlow("normal1");
    useRepo.getState().dialog!.actions[0].run("", false); // 拣选
    await new Promise((r) => setTimeout(r, 50));
    await vi.waitFor(() => expect(useRepo.getState().dialog?.title).toBe("空提交"));
    const empty = useRepo.getState().dialog!;
    expect(empty.actions.map((a) => a.label)).toEqual([
      "跳过并继续",
      "仍然提交（空提交）",
      "放弃本次拣选",
    ]);
    empty.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.cherryPickSkip).toHaveBeenCalled());
  });
});

describe("侧栏引用跳转与右栏关闭", () => {
  it("selectRefTip：记录跳转信号（nonce 递增）并选中提交", async () => {
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch: "main" },
      mainTab: "changes", // 处于改动 tab 时点引用 → 自动切回历史
      scrollToId: null,
      scrollNonce: 0,
    });
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: { id: "tip1", short_id: "tip1", subject: "s", author_name: "林", author_email: "a@b.c", time: 1, parents: [], refs: [] },
      files: [],
      patch: "",
    });

    await useRepo.getState().selectRefTip("tip1");
    const s = useRepo.getState();
    expect(s.mainTab).toBe("history");
    expect(s.scrollToId).toBe("tip1");
    expect(s.scrollNonce).toBe(1);
    await vi.waitFor(() => expect(useRepo.getState().selectedId).toBe("tip1"));

    await useRepo.getState().selectRefTip("tip1"); // 同一引用再点 → nonce 仍递增，重复跳转生效
    expect(useRepo.getState().scrollNonce).toBe(2);
  });

  it("closeRightPane：改动 tab 收起工作文件 diff，历史 tab 取消选中提交", async () => {
    useRepo.setState({ mainTab: "changes", workFile: "a.ts", workStaged: false, workDiff: "+x" });
    await useRepo.getState().closeRightPane();
    expect(useRepo.getState().workFile).toBeNull();

    useRepo.setState({
      mainTab: "history",
      selectedId: "a",
      detail: { meta: { id: "a" } } as never,
      openFiles: ["a.ts"],
      detailFile: "a.ts",
    });
    useRepo.getState().closeRightPane();
    const s = useRepo.getState();
    expect(s.selectedId).toBeNull();
    expect(s.detail).toBeNull();
    expect(s.openFiles).toEqual([]);
    expect(s.detailFile).toBeNull();
  });
});

describe("右键菜单对齐批次 03-09（打桩 IPC）", () => {
  const withRepo = (over: { branch?: string; upstream?: string | null } = {}) => {
    const branch = over.branch ?? "main";
    const upstream = over.upstream === undefined ? "origin/main" : over.upstream;
    useRepo.setState({
      meta: { name: "demo", path: "D:/demo", branch },
      summary: { branch, upstream, ahead: 0, behind: 0 },
      refs: [
        { name: branch, kind: "branch", tip: "abc1234", time: 0, upstream },
        { name: "origin/main", kind: "remote", tip: "abc1234", time: 0, upstream: null },
      ],
    });
  };
  const status = (over: Partial<RepoStatus> = {}) =>
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
      ...over,
    });
  const logOk = () => {
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({ commits: [], done: true });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (ipc.listRemotes as ReturnType<typeof vi.fn>).mockResolvedValue(["origin"]);
  };
  const lastToast = () => {
    const t = useRepo.getState().toasts;
    return t[t.length - 1];
  };
  const dirty = { unstaged: [{ path: "src/a.ts", old_path: null, status: "M" as const }] };

  it("03 checkoutRemote：干净树直接建同名跟踪分支并检出", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().checkoutRemote("origin/feat/login", "feat/login");
    expect(ipc.createBranch).toHaveBeenCalledWith("feat/login", true, "origin/feat/login");
    expect(useRepo.getState().dialog).toBeNull();
  });

  it("03 checkoutRemote：脏树先三选拦截，选「带着改动检出」才建分支", async () => {
    withRepo();
    logOk();
    status(dirty);
    await useRepo.getState().checkoutRemote("origin/feat/login", "feat/login");
    expect(ipc.createBranch).not.toHaveBeenCalled();
    const d = useRepo.getState().dialog!;
    expect(d.files).toEqual(["src/a.ts"]);
    expect(d.actions.map((a) => a.label)).toEqual(["带着改动检出", "贮藏后检出"]);
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.createBranch).toHaveBeenCalled());
  });

  it("03 pushToRemote / fetchRemoteFlow：远程名透传；无参抓取 = 全量", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().pushToRemote("origin", "feat/login");
    expect(ipc.pushTo).toHaveBeenCalledWith("origin", "feat/login");

    await useRepo.getState().fetchRemoteFlow("origin");
    expect(ipc.fetch).toHaveBeenCalledWith("origin");
    expect(lastToast().text).toBe("已抓取 origin");

    await useRepo.getState().fetchRemoteFlow();
    expect(ipc.fetch).toHaveBeenLastCalledWith(undefined);
    expect(lastToast().text).toBe("抓取完成");
  });

  it("03 deleteRemoteBranchFlow：二次确认后才删；失败给可读错误", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().deleteRemoteBranchFlow("origin", "feat/login");
    expect(ipc.deleteRemoteBranch).not.toHaveBeenCalled();
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("origin/feat/login");
    expect(d.actions[0].kind).toBe("danger");
    d.actions[0].run("", false);
    await vi.waitFor(() =>
      expect(ipc.deleteRemoteBranch).toHaveBeenCalledWith("origin", "feat/login"),
    );
    // 等第一次 runWrite 收尾（writeBusy 释放）再走失败路径
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    (ipc.deleteRemoteBranch as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "remote ref does not exist",
    });
    await useRepo.getState().deleteRemoteBranchFlow("origin", "gone");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(lastToast().kind).toBe("err"));
    expect(lastToast().text).toContain("remote ref does not exist");
  });

  it("03 deleteRemoteBranchFlow：本地同名分支已合入时提供「同时删除本地分支」，先删远程再删本地", async () => {
    withRepo();
    useRepo.setState({
      refs: [
        { name: "main", kind: "branch", tip: "abc1234", time: 0, upstream: "origin/main" },
        { name: "feat/login", kind: "branch", tip: "abc1234", time: 0, upstream: "origin/feat/login" },
        { name: "origin/feat/login", kind: "remote", tip: "abc1234", time: 0, upstream: null },
      ],
    });
    logOk();
    status();
    (ipc.deleteRemoteBranch as ReturnType<typeof vi.fn>).mockResolvedValue("");
    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(0);

    await useRepo.getState().deleteRemoteBranchFlow("origin", "feat/login");
    const d = useRepo.getState().dialog!;
    expect(d.checkbox?.label).toBe("同时删除本地分支 feat/login");
    d.actions[0].run("", true);
    await vi.waitFor(() => expect(ipc.deleteBranch).toHaveBeenCalledWith("feat/login", false));
    expect(ipc.deleteRemoteBranch).toHaveBeenCalledWith("origin", "feat/login");
    expect(
      (ipc.deleteRemoteBranch as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0],
    ).toBeLessThan((ipc.deleteBranch as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]);
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    expect(lastToast()).toMatchObject({
      kind: "ok",
      text: "已删除远程分支 origin/feat/login 与本地分支 feat/login",
    });
  });

  it("03 deleteRemoteBranchFlow：本地是当前分支或未合入时不给勾选，且不删本地", async () => {
    withRepo();
    logOk();
    status();
    // 当前分支 main 同名 → 不可删
    await useRepo.getState().deleteRemoteBranchFlow("origin", "main");
    let d = useRepo.getState().dialog!;
    expect(d.checkbox).toBeUndefined();
    expect(d.message).toContain("当前检出的分支 main 不会被删除");
    expect(ipc.branchUnmergedCount).not.toHaveBeenCalled();

    // 非当前分支但有未合入提交 → 不可删
    useRepo.setState({
      refs: [
        { name: "main", kind: "branch", tip: "abc1234", time: 0, upstream: "origin/main" },
        { name: "feat", kind: "branch", tip: "abc1234", time: 0, upstream: "origin/feat" },
      ],
    });
    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(2);
    await useRepo.getState().deleteRemoteBranchFlow("origin", "feat");
    d = useRepo.getState().dialog!;
    expect(d.checkbox).toBeUndefined();
    expect(d.message).toContain("有 2 个提交未合入，将保留");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.deleteRemoteBranch).toHaveBeenCalledWith("origin", "feat"));
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    expect(ipc.deleteBranch).not.toHaveBeenCalled();
  });

  it("03 deleteRemoteBranchFlow：本地删除失败时提示远程已删（部分完成）", async () => {
    withRepo();
    useRepo.setState({
      refs: [
        { name: "main", kind: "branch", tip: "abc1234", time: 0, upstream: "origin/main" },
        { name: "feat", kind: "branch", tip: "abc1234", time: 0, upstream: "origin/feat" },
      ],
    });
    logOk();
    status();
    (ipc.deleteRemoteBranch as ReturnType<typeof vi.fn>).mockResolvedValue("");
    (ipc.branchUnmergedCount as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    (ipc.deleteBranch as ReturnType<typeof vi.fn>).mockRejectedValueOnce({
      kind: "CommandFailed",
      message: "分支 feat 未完全合入",
    });

    await useRepo.getState().deleteRemoteBranchFlow("origin", "feat");
    useRepo.getState().dialog!.actions[0].run("", true);
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    const last = lastToast();
    expect(last.kind).toBe("err");
    expect(last.text).toContain("远程分支 origin/feat 已删除");
    expect(last.text).toContain("未完全合入");
  });

  it("04 setUpstreamFlow：非法远程分支即时拦截；合法值调 setUpstream", async () => {
    withRepo({ upstream: null });
    logOk();
    status();
    useRepo.setState({
      refs: [{ name: "origin/main", kind: "remote", tip: "abc1234", time: 0, upstream: null }],
    });
    useRepo.getState().setUpstreamFlow("feat");
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("feat");
    expect(d.input!.validate!("origin/nope")).toContain("远程分支");
    expect(d.input!.validate!("origin/main")).toBeNull();

    expect(await d.actions[0].run("origin/main", false)).toBeUndefined();
    expect(ipc.setUpstream).toHaveBeenCalledWith("feat", "origin/main");
    expect(useRepo.getState().toasts.some((t) => t.text.includes("origin/main"))).toBe(true);
  });

  it("04 unsetUpstream：直接取消并提示", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().unsetUpstream("feat");
    expect(ipc.unsetUpstream).toHaveBeenCalledWith("feat");
    expect(useRepo.getState().toasts.some((t) => t.text.includes("已取消"))).toBe(true);
  });

  it("04 pushBranchFlow：有上游推到上游远程同名分支；无上游走「建立上游关联并推送」", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().pushBranchFlow("main");
    expect(ipc.pushTo).toHaveBeenCalledWith("origin", "main");

    withRepo({ upstream: null });
    logOk();
    await useRepo.getState().pushBranchFlow("main");
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("建立上游关联");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.pushUpstream).toHaveBeenCalledWith("origin", "main"));
  });

  it("04 fetchForBranch：有上游只抓该远程；无上游全量抓取", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().fetchForBranch("main");
    expect(ipc.fetch).toHaveBeenCalledWith("origin");

    withRepo({ upstream: null });
    logOk();
    await useRepo.getState().fetchForBranch("main");
    expect(ipc.fetch).toHaveBeenLastCalledWith(undefined);
  });

  it("05 createTagFlow：非法名 / 重名即时拦截，轻量标签一次到位", async () => {
    withRepo();
    logOk();
    status();
    useRepo.setState({
      refs: [{ name: "v1.0.0", kind: "tag", tip: "abc1234", time: 0, upstream: null }],
    });
    useRepo.getState().createTagFlow("abc1234def");
    const d = useRepo.getState().dialog!;
    expect(d.title).toBe("新建标签");
    expect(d.input!.validate!("")).toContain("不能为空");
    expect(d.input!.validate!("v1.0.0")).toContain("已存在同名标签");
    expect(d.input!.validate!("v 1")).toContain("非法标签名");
    expect(d.input!.validate!("v2/")).toContain("非法标签名");
    expect(d.input!.validate!("v2//x")).toContain("非法标签名");
    expect(d.input!.validate!("v2.")).toContain("非法标签名");
    expect(d.input!.validate!("v2.0.0")).toBeNull();

    d.actions[0].run("v2.0.0", false);
    await vi.waitFor(() =>
      expect(ipc.createTag).toHaveBeenCalledWith("v2.0.0", "abc1234def", undefined),
    );
  });

  it("05 createTagFlow：勾选备注走两步，备注框不被宿主关掉（run 返回 false）", async () => {
    withRepo();
    logOk();
    status();
    useRepo.getState().createTagFlow("abc1234def");
    const first = useRepo.getState().dialog!;
    expect(first.actions[0].run("v1.0.0", true)).toBe(false);
    const second = useRepo.getState().dialog!;
    expect(second.title).toContain("备注");
    second.actions[0].run("首个可用版本", false);
    await vi.waitFor(() =>
      expect(ipc.createTag).toHaveBeenCalledWith("v1.0.0", "abc1234def", "首个可用版本"),
    );
  });

  it("06 checkoutCommitFlow：干净树检出并提示分离状态；脏树先拦截", async () => {
    withRepo();
    logOk();
    status();
    await useRepo.getState().checkoutCommitFlow("abc1234def");
    expect(ipc.checkoutCommit).toHaveBeenCalledWith("abc1234def");
    expect(useRepo.getState().toasts.map((t) => t.text).join(" ")).toContain("从此处新建分支");

    withRepo();
    logOk();
    status(dirty);
    await useRepo.getState().checkoutCommitFlow("abc1234def");
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("分离 HEAD");
    expect(ipc.checkoutCommit).toHaveBeenCalledTimes(1);
  });

  it("06 分离态提交：成功 toast 追加「把提交挂回分支」提示", async () => {
    withRepo({ branch: "(HEAD detached at abc1234)" });
    logOk();
    status({ branch: "(HEAD detached at abc1234)" });
    (ipc.commit as ReturnType<typeof vi.fn>).mockResolvedValue("abc1234");
    await useRepo.getState().commit("fix: 分离态提交");
    const texts = useRepo.getState().toasts.map((t) => t.text).join(" ");
    expect(texts).toContain("提交完成");
    expect(texts).toContain("提交未挂在任何分支上");
  });

  it("07 rebaseOntoFlow：确认后变基，历史被改写且已有上游时附 force push 说明", async () => {
    withRepo();
    status();
    // 变基前 HEAD = oldhead；refresh 重取日志后 HEAD 变成 newhead（历史被改写）
    useRepo.setState({ commits: [{ ...c("oldhead", "变基前 HEAD"), refs: ["HEAD", "main"] }] });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({
      commits: [{ ...c("newhead", "变基后 HEAD"), refs: ["HEAD", "main"] }],
      done: true,
    });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (ipc.listRemotes as ReturnType<typeof vi.fn>).mockResolvedValue(["origin"]);

    await useRepo.getState().rebaseOntoFlow("origin/main");
    const confirm = useRepo.getState().dialog!;
    expect(confirm.title).toContain("origin/main");
    confirm.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.rebase).toHaveBeenCalledWith("origin/main"));
    await vi.waitFor(() =>
      expect(useRepo.getState().toasts.map((t) => t.text).join(" ")).toContain("force push"),
    );
  });

  it("07 rebaseOntoFlow：目标已是祖先（HEAD 未变）时不误报 force push", async () => {
    withRepo();
    status();
    useRepo.setState({ commits: [{ ...c("samehead", "HEAD"), refs: ["HEAD", "main"] }] });
    (ipc.getLog as ReturnType<typeof vi.fn>).mockResolvedValue({
      commits: [{ ...c("samehead", "HEAD"), refs: ["HEAD", "main"] }],
      done: true,
    });
    (ipc.getBranchSummary as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    (ipc.listRefs as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (ipc.listRemotes as ReturnType<typeof vi.fn>).mockResolvedValue(["origin"]);

    await useRepo.getState().rebaseOntoFlow("origin/main");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(lastToast().text).toContain("已把 main 变基到"));
    // 流程尾部不追加新提示：最后一条仍是这次变基的 ok 结果
    await new Promise((r) => setTimeout(r, 25));
    expect(lastToast().text).toContain("已把 main 变基到");
    expect(useRepo.getState().toasts.map((t) => t.text).join(" ")).not.toContain("force push");
  });

  it("06 checkoutCommitFlow：检出失败时不补「不在任何分支上」的成功提示", async () => {
    withRepo();
    logOk();
    status();
    (ipc.checkoutCommit as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "工作区改动会与目标冲突",
    });
    await useRepo.getState().checkoutCommitFlow("abc1234def");
    const texts = useRepo.getState().toasts.map((t) => t.text).join(" ");
    expect(texts).toContain("工作区改动会与目标冲突");
    expect(texts).not.toContain("当前不在任何分支上");
  });

  it("07 rebaseOntoFlow：冲突时按 operation=rebase 给「跳过本次提交」出口提示", async () => {
    withRepo();
    logOk();
    (ipc.getStatus as ReturnType<typeof vi.fn>).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [{ path: "src/a.ts", old_path: null, status: "U" as const }],
      operation: "rebase",
      branch: "main",
    });
    await useRepo.getState().rebaseOntoFlow("origin/main");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.rebase).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(useRepo.getState().toasts.map((t) => t.text).join(" ")).toContain("跳过本次提交"),
    );
  });

  it("07 rebaseOntoFlow：分离 HEAD 与写忙时拒绝，不弹确认框", async () => {
    withRepo({ branch: "(HEAD detached at abc1234)" });
    logOk();
    status();
    await useRepo.getState().rebaseOntoFlow("origin/main");
    expect(useRepo.getState().dialog).toBeNull();
    expect(lastToast().text).toContain("先「从此处新建分支」");

    withRepo();
    useRepo.setState({ writeBusy: true });
    await useRepo.getState().rebaseOntoFlow("origin/main");
    expect(useRepo.getState().dialog).toBeNull();
    expect(lastToast().text).toContain("正在进行");
    useRepo.setState({ writeBusy: false });
  });

  it("07 skipOperationFlow：仅在 rebase 进行中可用", async () => {
    withRepo();
    logOk();
    useRepo.setState({
      status: {
        staged: [],
        unstaged: [],
        unmerged: [],
        operation: "merge",
        branch: "main",
      },
    });
    await useRepo.getState().skipOperationFlow();
    expect(ipc.continueOperation).not.toHaveBeenCalled();

    useRepo.setState({
      status: {
        staged: [],
        unstaged: [],
        unmerged: [{ path: "a.ts", old_path: null, status: "U" }],
        operation: "rebase",
        branch: "main",
      },
    });
    await useRepo.getState().skipOperationFlow();
    expect(ipc.continueOperation).toHaveBeenCalledWith("rebase", "skip");
  });

  it("07 rebaseOntoFlow：脏工作树先拦截，选项是「继续变基 / 贮藏后变基」", async () => {
    withRepo();
    logOk();
    status(dirty);
    await useRepo.getState().rebaseOntoFlow("origin/main");
    // 第一步是变基说明确认框，确认后才进脏树拦截
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(useRepo.getState().dialog?.files).toEqual(["src/a.ts"]));
    const guard = useRepo.getState().dialog!;
    expect(guard.actions.map((a) => a.label)).toEqual(["继续变基", "贮藏后变基"]);
    expect(ipc.rebase).not.toHaveBeenCalled();

    // 「贮藏后变基」= stash push → rebase（不自动 pop）
    guard.actions[1].run("", false);
    await vi.waitFor(() => expect(ipc.rebase).toHaveBeenCalledWith("origin/main"));
    expect(ipc.stashPush).toHaveBeenCalledWith("变基前自动贮藏");
  });
  it("08 compareWithHead：成功进比较模式（base=HEAD）；失败清空并报错", async () => {
    withRepo();
    const data = {
      base: { ...c("h1", "HEAD 提交"), refs: ["HEAD", "main"] },
      head: c("c2", "被比较的提交"),
      files: [],
      patch: "",
    };
    (ipc.getCompare as ReturnType<typeof vi.fn>).mockResolvedValue(data);
    await useRepo.getState().compareWithHead("c2");
    const cmp = useRepo.getState().compare!;
    expect(cmp.base).toBe("HEAD");
    expect(cmp.head).toBe("c2");
    expect(cmp.loading).toBe(false);
    expect(cmp.data?.patch).toBe("");
    expect(ipc.getCompare).toHaveBeenCalledWith("HEAD", "c2");

    (ipc.getCompare as ReturnType<typeof vi.fn>).mockRejectedValue({
      kind: "CommandFailed",
      message: "unknown revision",
    });
    await useRepo.getState().compareWithHead("bad");
    expect(useRepo.getState().compare).toBeNull();
    expect(lastToast().text).toContain("unknown revision");
  });


  it("08 进入比较模式会收起 stash 查看（右栏优先级里 stash 高于比较，留着会挡住比较面板）", async () => {
    withRepo();
    useRepo.setState({ stashView: { index: 0, patch: "diff", loading: false } });
    (ipc.getCompare as ReturnType<typeof vi.fn>).mockResolvedValue({
      base: c("h1", "HEAD 提交"),
      head: c("c2", "被比较的提交"),
      files: [],
      patch: null,
    });
    await useRepo.getState().compareWithHead("c2");
    expect(useRepo.getState().stashView).toBeNull();
    expect(useRepo.getState().mainTab).toBe("history");
    expect(useRepo.getState().compare?.loading).toBe(false);
  });
  it("08 比较模式退出：切换 tab / 选中提交 / 关闭右栏都退出", async () => {
    withRepo();
    const seed = { base: "HEAD", head: "c2", data: null, loading: false };

    useRepo.setState({ compare: seed });
    useRepo.getState().setMainTab("changes");
    expect(useRepo.getState().compare).toBeNull();

    useRepo.setState({ compare: seed });
    useRepo.getState().closeRightPane();
    expect(useRepo.getState().compare).toBeNull();

    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: c("c9", "另一个提交"),
      body: "",
      files: [],
      patch: null,
    });
    useRepo.setState({ compare: seed });
    await useRepo.getState().select("c9");
    expect(useRepo.getState().compare).toBeNull();
  });

  it("09 amendMessageFlow：非 HEAD（含未加载的行）拒绝；HEAD 预填完整信息并改写", async () => {
    withRepo();
    useRepo.setState({
      commits: [
        { ...c("h1", "HEAD 提交"), refs: ["HEAD", "main"] },
        { ...c("old1", "更早的提交"), refs: [] },
      ],
    });
    useRepo.getState().amendMessageFlow("old1");
    expect(ipc.getCommitDetail).not.toHaveBeenCalled();
    expect(lastToast().text).toContain("只能修改 HEAD");

    useRepo.getState().amendMessageFlow("未加载的提交");
    expect(ipc.getCommitDetail).not.toHaveBeenCalled();
    expect(useRepo.getState().dialog).toBeNull();

    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: c("h1", "HEAD 提交"),
      body: "详细说明",
      files: [],
      patch: null,
    });
    logOk();
    status();
    useRepo.getState().amendMessageFlow("h1");
    await vi.waitFor(() => expect(useRepo.getState().dialog).not.toBeNull());
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("h1");
    expect(d.input!.initial).toBe("HEAD 提交\n\n详细说明");
    expect(d.input!.multiline).toBe(true);
    expect(d.input!.validate!("   ")).toBe("提交信息不能为空");
    expect(d.message).toBe("只改写提交信息，不改动文件内容。");
    d.actions[0].run("新的提交信息", false);
    await vi.waitFor(() => expect(ipc.amendMessage).toHaveBeenCalledWith("新的提交信息"));

    // 暂存区非空：必须明确警告改动会一并并入（commit --amend 的固有行为）
    useRepo.setState({
      status: {
        staged: [{ path: "s.ts", old_path: null, status: "M" }],
        unstaged: [],
        unmerged: [],
        operation: null,
        branch: "main",
      },
    });
    useRepo.setState({ dialog: null });
    useRepo.getState().amendMessageFlow("h1");
    await vi.waitFor(() => expect(useRepo.getState().dialog).not.toBeNull());
    expect(useRepo.getState().dialog!.message).toContain("1 个已暂存文件");
    // 只有 subject（无 body）时预填不残留空行
    (ipc.getCommitDetail as ReturnType<typeof vi.fn>).mockResolvedValue({
      meta: c("h1", "HEAD 提交"),
      body: "",
      files: [],
      patch: null,
    });
    // 上一段 runWrite 的 refresh 已把 commits 刷空，这里补回 HEAD 行（amendMessageFlow 只认已加载的行）
    useRepo.setState({
      commits: [{ ...c("h1", "HEAD 提交"), refs: ["HEAD", "main"] }],
      status: null,
      dialog: null,
    });
    useRepo.getState().amendMessageFlow("h1");
    await vi.waitFor(() => expect(useRepo.getState().dialog).not.toBeNull());
    expect(useRepo.getState().dialog!.input!.initial).toBe("HEAD 提交");
  });

  it("撤销提交：非 HEAD 拒绝；HEAD 确认后软重置，结果文案取自后端", async () => {
    withRepo();
    logOk();
    status();
    useRepo.setState({
      commits: [
        { ...c("h1", "HEAD 提交"), parents: ["p0parent"], refs: ["HEAD", "main"] },
        { ...c("old1", "更早的提交"), refs: [] },
      ],
    });

    useRepo.getState().undoCommitFlow("old1");
    expect(ipc.undoCommit).not.toHaveBeenCalled();
    expect(useRepo.getState().dialog).toBeNull();
    expect(lastToast()).toMatchObject({ kind: "err" });
    expect(lastToast().text).toContain("只能撤销 HEAD");

    useRepo.setState({ toasts: [] });
    useRepo.getState().undoCommitFlow("h1");
    const d = useRepo.getState().dialog!;
    expect(d.title).toContain("h1");
    expect(d.message).toContain("p0paren"); // 说明退回到哪个提交
    expect(d.message).toContain("暂存区");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.undoCommit).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(lastToast()).toMatchObject({ kind: "ok" }));
    expect(lastToast().text).toBe("已撤销提交 abc1234（改动已退回暂存区）");
  });

  it("撤销提交：根提交给出「回到无提交状态」文案；操作进行中直接拒绝", async () => {
    withRepo();
    logOk();
    status();
    useRepo.setState({
      commits: [{ ...c("root1", "第一个提交"), refs: ["HEAD", "main"] }],
      dialog: null,
      toasts: [],
    });
    useRepo.getState().undoCommitFlow("root1");
    expect(useRepo.getState().dialog!.message).toContain("第一个提交");

    // 拣选进行中：HEAD 不是用户刚写的那次提交，不给入口
    useRepo.setState({
      dialog: null,
      toasts: [],
      status: {
        staged: [],
        unstaged: [],
        unmerged: [],
        operation: "cherry-pick",
        branch: "main",
      },
    });
    useRepo.getState().undoCommitFlow("root1");
    expect(useRepo.getState().dialog).toBeNull();
    expect(ipc.undoCommit).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ kind: "err" });
    expect(lastToast().text).toContain("请先完成或中止");
  });
});

describe("图谱筛选（打桩 IPC）", () => {
  const meta = { name: "demo", path: "D:/demo", branch: "main" };
  type Seed = Partial<ReturnType<typeof useRepo.getState>>;
  const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const seed = (commits: CommitEntry[], patch: Seed = {}) =>
    useRepo.setState({ meta, commits, logDone: true, ...patch });

  it("setLogFilter：带上筛选重取第一页，且保留已加载深度", async () => {
    const many = Array.from({ length: 300 }, (_, i) => c(`c${i}`, `s${i}`));
    seed(many);
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("x", "only")], done: true });

    await useRepo.getState().setLogFilter({ branch: "feat" });

    expect(useRepo.getState().logFilter.branch).toBe("feat");
    // 已加载 300 条 → limit = max(PAGE, 300)，换筛不该让列表缩回一页
    expect(ipc.getLog).toHaveBeenCalledWith(0, 300, { branch: "feat", author: null, since: null });
    expect(useRepo.getState().commits.map((x) => x.id)).toEqual(["x"]);
  });

  it("筛选把选中项筛掉时，选中态、详情与文件 tab 一并收起", async () => {
    seed([c("a", "first"), c("b", "second")], {
      selectedId: "a",
      detail: { meta: c("a", "first"), body: "", files: [], patch: null },
      openFiles: ["f.txt"],
      detailFile: "f.txt",
    });
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("b", "second")], done: true });

    await useRepo.getState().setLogFilter({ author: "kevin" });

    const s = useRepo.getState();
    expect(s.selectedId).toBeNull();
    expect(s.detail).toBeNull();
    expect(s.openFiles).toEqual([]);
    expect(s.detailFile).toBeNull();
  });

  it("loadMore 与 refresh 都带当前筛选，不被静默重置", async () => {
    const f = { branch: "feat", author: null, since: "week" as const };
    seed([c("a", "first")], { logFilter: { ...f }, logDone: false });
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("b", "second")], done: true });

    await useRepo.getState().loadMore();
    expect(ipc.getLog).toHaveBeenCalledWith(1, 200, f);

    asMock(ipc.getStatus).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
    asMock(ipc.getBranchSummary).mockResolvedValue({
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
    });
    await useRepo.getState().refresh();
    expect(ipc.getLog).toHaveBeenLastCalledWith(0, 200, f);
    expect(useRepo.getState().commits.map((x) => x.id)).toContain("b");
  });

  it("提交者筛选生效时作者统计保持上一份快照（仍能切到别人）", async () => {
    seed([c("a", "first", "kevin"), c("b", "second", "林一帆")]);
    asMock(ipc.getLog).mockResolvedValue({
      commits: [c("a", "first", "kevin"), c("b", "second", "林一帆")],
      done: true,
    });
    await useRepo.getState().reloadLog();
    expect(useRepo.getState().authorStats.map((s) => s.name).sort()).toEqual(
      ["kevin", "林一帆"].sort(),
    );

    // 按提交者过滤后：提交本身只剩一个人，但「最近提交者」列表不能被自己收窄
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("z", "kevin only", "kevin")], done: true });
    await useRepo.getState().setLogFilter({ author: "kevin" });
    expect(useRepo.getState().commits.map((x) => x.id)).toEqual(["z"]);
    expect(useRepo.getState().authorStats.map((s) => s.name).sort()).toEqual(
      ["kevin", "林一帆"].sort(),
    );
  });

  it("resetLogFilters：回到默认视角并重取第一页", async () => {
    seed([c("a", "first")], { logFilter: { branch: "feat", author: "kevin", since: "week" } });
    asMock(ipc.getLog).mockResolvedValue({
      commits: [c("a", "first"), c("b", "second")],
      done: true,
    });

    await useRepo.getState().resetLogFilters();

    expect(useRepo.getState().logFilter).toEqual(EMPTY_LOG_FILTER);
    expect(ipc.getLog).toHaveBeenCalledWith(0, 200, EMPTY_LOG_FILTER);
  });

  it("refresh 落下 git 身份，供「只看我的」使用", async () => {
    seed([c("a", "first")]);
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("a", "first")], done: true });
    asMock(ipc.getStatus).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
    asMock(ipc.getBranchSummary).mockResolvedValue({
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
    });
    asMock(ipc.getUserIdentity).mockResolvedValue({ name: "林一帆", email: "lin@x.dev" });

    await useRepo.getState().refresh();

    expect(useRepo.getState().identity).toEqual({ name: "林一帆", email: "lin@x.dev" });
    expect(authorPattern(useRepo.getState().identity)).toBe("lin@x.dev");
  });
});

describe("图谱筛选：请求竞态与失败自愈", () => {
  const meta = { name: "demo", path: "D:/demo", branch: "main" };
  type Seed = Partial<ReturnType<typeof useRepo.getState>>;
  const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const seed = (commits: CommitEntry[], patch: Seed = {}) =>
    useRepo.setState({ meta, commits, logDone: true, ...patch });

  it("连点筛选：慢的旧响应不会盖掉新结果", async () => {
    seed([c("a", "first")]);
    let release: (v: unknown) => void = () => {};
    const slow = new Promise((res) => {
      release = res;
    });
    asMock(ipc.getLog).mockReturnValueOnce(slow);
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("new", "newest")], done: true });

    const first = useRepo.getState().setLogFilter({ branch: "feat" });
    const second = useRepo.getState().setLogFilter({ since: "week" });
    release({ commits: [c("old", "stale")], done: true });
    await Promise.all([first, second]);

    expect(useRepo.getState().logFilter).toEqual({ branch: "feat", author: null, since: "week" });
    expect(useRepo.getState().commits.map((x) => x.id)).toEqual(["new"]);
  });

  it("换筛选期间落地的旧分页被丢弃（不把旧视角的提交灌进来）", async () => {
    seed([c("a", "first")], { logDone: false });
    let release: (v: unknown) => void = () => {};
    const slow = new Promise((res) => {
      release = res;
    });
    asMock(ipc.getLog).mockReturnValueOnce(slow);
    const more = useRepo.getState().loadMore();
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("f", "feat only")], done: true });

    await useRepo.getState().setLogFilter({ branch: "feat" });
    release({ commits: [c("a", "first"), c("old", "stale")], done: false });
    await more;

    expect(useRepo.getState().commits.map((x) => x.id)).toEqual(["f"]);
    expect(useRepo.getState().loadingMore).toBe(false);
  });

  it("筛中的分支已不存在：退回「所有分支」重试一次并提示", async () => {
    seed([c("a", "first")], { logFilter: { branch: "feat", author: null, since: null } });
    asMock(ipc.getLog)
      .mockRejectedValueOnce({ kind: "CommandFailed", message: "分支不存在：feat" })
      .mockResolvedValue({ commits: [c("a", "first"), c("b", "second")], done: true });

    await useRepo.getState().reloadLog();

    expect(useRepo.getState().logFilter.branch).toBeNull();
    expect(useRepo.getState().commits).toHaveLength(2);
    expect(useRepo.getState().toasts.some((t) => t.text.includes("已不存在"))).toBe(true);
  });

  it("refresh 的日志请求失败时其余数据面照常落地（不再被一项拖死）", async () => {
    seed([c("a", "first")]);
    asMock(ipc.getLog).mockRejectedValue(new Error("boom"));
    asMock(ipc.getStatus).mockResolvedValue({
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
      branch: "main",
    });
    asMock(ipc.getBranchSummary).mockResolvedValue({
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
    });
    asMock(ipc.listRefs).mockResolvedValue([
      { name: "other", kind: "branch", tip: "t", upstream: null, time: 0 },
    ]);

    await useRepo.getState().refresh();

    expect(useRepo.getState().refs.map((r) => r.name)).toEqual(["other"]);
    // 日志失败时保留现有列表，而不是清空
    expect(useRepo.getState().commits.map((x) => x.id)).toEqual(["a"]);
  });
});

describe("工作树管理（git linked worktree）", () => {
  const meta = { name: "demo", path: "D:/demo", branch: "main" };
  const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const wt = (over: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
    path: "D:/demo-feat",
    head: "abc1234",
    branch: "feat",
    detached: false,
    bare: false,
    locked: null,
    prunable: null,
    current: false,
    ...over,
  });
  const seed = (patch: Partial<ReturnType<typeof useRepo.getState>> = {}) =>
    useRepo.setState({
      meta,
      summary: { branch: "main", upstream: null, ahead: 0, behind: 0 },
      status: { staged: [], unstaged: [], unmerged: [], operation: null, branch: "main" },
      worktrees: [wt({ path: "D:/demo", branch: "main", current: true }), wt()],
      dialog: null,
      toasts: [],
      ...patch,
    });
  const logOk = () => {
    asMock(ipc.getLog).mockResolvedValue({ commits: [], done: true });
    asMock(ipc.getBranchSummary).mockResolvedValue(null);
    asMock(ipc.listRefs).mockResolvedValue([]);
    asMock(ipc.listRemotes).mockResolvedValue([]);
    asMock(ipc.listWorktrees).mockResolvedValue([]);
  };
  const lastToast = () => {
    const t = useRepo.getState().toasts;
    return t[t.length - 1];
  };

  it("refresh 把工作树列表拉进来（主工作树在首位）", async () => {
    seed({ worktrees: [] });
    logOk();
    asMock(ipc.listWorktrees).mockResolvedValue([
      wt({ path: "D:/demo", current: true }),
      wt({ path: "D:/demo-feat" }),
    ]);
    await useRepo.getState().refresh();
    const list = useRepo.getState().worktrees;
    expect(list).toHaveLength(2);
    expect(list[0].current).toBe(true);
  });

  it("refreshWorktrees：只重拉列表，不碰日志", async () => {
    seed();
    asMock(ipc.listWorktrees).mockResolvedValue([wt({ path: "D:/only" })]);
    asMock(ipc.getLog).mockClear();
    await useRepo.getState().refreshWorktrees();
    expect(useRepo.getState().worktrees.map((w) => w.path)).toEqual(["D:/only"]);
    expect(ipc.getLog).not.toHaveBeenCalled();
  });

  it("applyRepoChange：worktrees 分类只刷新工作树，不触发整轮刷新", async () => {
    seed();
    asMock(ipc.listWorktrees).mockResolvedValue([wt({ path: "D:/external" })]);
    asMock(ipc.getLog).mockClear();
    asMock(ipc.getStatus).mockClear();
    useRepo.getState().applyRepoChange({
      index: false,
      refs: false,
      head: false,
      worktree: false,
      worktrees: true,
    });
    await vi.waitFor(() => expect(useRepo.getState().worktrees[0].path).toBe("D:/external"));
    expect(ipc.getLog).not.toHaveBeenCalled();
  });

  it("openWorktree：当前工作树不重复打开；其它工作树走 openRepo", async () => {
    seed();
    asMock(ipc.openRepo).mockClear();
    await useRepo.getState().openWorktree("D:/demo");
    expect(ipc.openRepo).not.toHaveBeenCalled();

    asMock(ipc.openRepo).mockResolvedValue({ name: "demo-feat", path: "D:/demo-feat", branch: "feat" });
    logOk();
    await useRepo.getState().openWorktree("D:/demo-feat");
    expect(ipc.openRepo).toHaveBeenCalledWith("D:/demo-feat");
  });

  it("removeWorktreeFlow：干净时一次确认；脏时列出目标工作树的文件并强制移除", async () => {
    seed();
    logOk();
    asMock(ipc.worktreeDirtyFiles).mockResolvedValue([]);
    await useRepo.getState().removeWorktreeFlow(wt());
    let d = useRepo.getState().dialog!;
    expect(d.title).toContain("D:/demo-feat");
    expect(d.files).toBeUndefined();
    expect(d.actions[0]).toMatchObject({ label: "移除工作树", kind: "danger" });
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.worktreeRemove).toHaveBeenCalledWith("D:/demo-feat", false));
    // 上一轮 runWrite 的 refresh 落地后才允许下一次写（writeBusy 会拒绝并发写）
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));

    useRepo.setState({ dialog: null, toasts: [] });
    asMock(ipc.worktreeRemove).mockClear();
    asMock(ipc.worktreeDirtyFiles).mockResolvedValue(["a.txt", "new.txt"]);
    await useRepo.getState().removeWorktreeFlow(wt());
    d = useRepo.getState().dialog!;
    expect(d.files).toEqual(["a.txt", "new.txt"]);
    expect(d.actions[0].label).toBe("强制移除（丢弃改动）");
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.worktreeRemove).toHaveBeenCalledWith("D:/demo-feat", true));
  });

  it("removeWorktreeFlow：当前工作树直接拒绝；锁定工作树要求先解锁", async () => {
    seed();
    asMock(ipc.worktreeRemove).mockClear();
    await useRepo.getState().removeWorktreeFlow(wt({ current: true }));
    expect(ipc.worktreeRemove).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ kind: "err" });
    expect(lastToast().text).toContain("当前打开的工作树");

    useRepo.setState({ dialog: null, toasts: [] });
    asMock(ipc.worktreeDirtyFiles).mockClear();
    await useRepo.getState().removeWorktreeFlow(wt({ locked: "测试" }));
    const d = useRepo.getState().dialog!;
    expect(d.message).toContain("已锁定");
    expect(d.actions[0].label).toBe("解锁并移除");
    // 不查脏文件：先解锁这一步就够
    expect(ipc.worktreeDirtyFiles).not.toHaveBeenCalled();
  });

  it("lockWorktreeFlow：原因可留空；pruneWorktreesFlow 列出失效条目后清理", async () => {
    seed();
    logOk();
    useRepo.getState().lockWorktreeFlow(wt());
    let d = useRepo.getState().dialog!;
    expect(d.input).toBeDefined();
    d.actions[0].run("  维护中  ", false);
    await vi.waitFor(() => expect(ipc.worktreeLock).toHaveBeenCalledWith("D:/demo-feat", "维护中"));
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));

    useRepo.setState({ dialog: null, toasts: [] });
    useRepo.getState().lockWorktreeFlow(wt({ path: "D:/other" }));
    d = useRepo.getState().dialog!;
    asMock(ipc.worktreeLock).mockClear();
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.worktreeLock).toHaveBeenCalledWith("D:/other", undefined));
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));

    useRepo.setState({ dialog: null, toasts: [] });
    useRepo.getState().pruneWorktreesFlow();
    expect(lastToast()).toMatchObject({ kind: "ok", text: "没有失效的工作树" });

    useRepo.setState({
      worktrees: [wt({ path: "D:/gone", prunable: "missing" }), wt()],
      toasts: [],
    });
    useRepo.getState().pruneWorktreesFlow();
    d = useRepo.getState().dialog!;
    expect(d.files).toEqual(["D:/gone"]);
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.worktreePrune).toHaveBeenCalled());
  });

  it("createWorktreeFlow / closeWorktreeDialog 控制对话框开关与预填分支", () => {
    seed();
    useRepo.getState().createWorktreeFlow("feat/x");
    expect(useRepo.getState().worktreeDialog).toEqual({ prefillBranch: "feat/x" });
    useRepo.getState().closeWorktreeDialog();
    expect(useRepo.getState().worktreeDialog).toBeNull();
  });
});

describe("刷新编排：单飞合并 / 档位 / 分流 / 写后抑制（工单 03）", () => {
  const meta = { name: "demo", path: "D:/demo", branch: "main" };
  type Seed = Partial<ReturnType<typeof useRepo.getState>>;
  const asMock = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
  const clean = { staged: [], unstaged: [], unmerged: [], operation: null, branch: "main" };
  /** 让在飞的刷新链（打桩 IPC 全是立即 resolve）落地 */
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** 手动 resolve 的 deferred：把某一轮的第一个请求挂住，模拟慢请求 */
  const deferred = () => {
    let fire: (v: unknown) => void = () => {};
    const promise = new Promise((res) => {
      fire = res;
    });
    return { promise, release: (v: unknown) => fire(v) };
  };
  /** 默认打桩：一轮全量刷新的 7 个请求都成功返回 */
  const seed = (patch: Seed = {}) => {
    useRepo.setState({ meta, commits: [c("a", "first")], logDone: true, ...patch });
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("a", "first")], done: true });
    asMock(ipc.getStatus).mockResolvedValue(clean);
    asMock(ipc.getBranchSummary).mockResolvedValue(null);
    asMock(ipc.stashList).mockResolvedValue([]);
    asMock(ipc.listRemotes).mockResolvedValue(["origin"]);
    asMock(ipc.listRefs).mockResolvedValue([]);
    asMock(ipc.getUserIdentity).mockResolvedValue({ name: null, email: null });
  };

  afterEach(() => {
    vi.useRealTimers(); // 拆掉 setSystemTime 装的 Date 桩，别漏给后面的用例
  });

  it("单飞 + 合并：并发 3 次 refresh 只跑 2 轮，且都等到补跑那轮落地才 resolve", async () => {
    seed();
    const slow = deferred();
    asMock(ipc.getLog).mockReturnValueOnce(slow.promise); // 第一轮挂住
    asMock(ipc.getLog).mockResolvedValue({ commits: [c("fresh", "补跑结果")], done: true });

    const calls = [
      useRepo.getState().refresh(),
      useRepo.getState().refresh(),
      useRepo.getState().refresh(),
    ];
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // 后两次被闸门合并，没有各自发请求

    const settled = [false, false, false];
    const watched = calls.map((p, i) =>
      p.then(() => {
        settled[i] = true;
      }),
    );
    await flush();
    expect(settled).toEqual([false, false, false]); // 第一轮还没落地 → 谁都不许提前 resolve

    slow.release({ commits: [c("stale", "旧一轮结果")], done: true });
    await Promise.all(watched);

    expect(settled).toEqual([true, true, true]);
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(2); // 1 轮 + 1 轮补跑，不多不少
    expect(useRepo.getState().commits.map((x) => x.id)).toEqual(["fresh"]); // 补跑那轮是最终态
    expect(useRepo.getState().refreshBusy).toBe(false);
    expect(useRepo.getState().refreshWaiters).toEqual([]);
  });

  it("档位提升：轻档在飞时来全量请求 → 补跑那轮必须是全量（重拉 log）", async () => {
    seed();
    const slow = deferred();
    asMock(ipc.getStatus).mockReturnValueOnce(slow.promise); // 轻档第一轮挂在 getStatus 上

    const light = useRepo.getState().refreshLight();
    await flush();
    expect(asMock(ipc.getLog)).not.toHaveBeenCalled(); // 轻档本身不碰 log

    const heavy = useRepo.getState().refresh(); // 在飞期间来全量请求
    slow.release(clean);
    await Promise.all([light, heavy]);

    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // 补跑那轮是全量，log 不会陈旧
  });

  it("分流：index / worktree 事件只重拉 status（零 log），refs 事件才重拉 log", async () => {
    seed();

    useRepo.getState().applyRepoChange({ index: true, refs: false, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).not.toHaveBeenCalled();
    expect(asMock(ipc.getStatus)).toHaveBeenCalledTimes(1);
    // 轻档不碰其余数据面
    expect(asMock(ipc.getBranchSummary)).not.toHaveBeenCalled();
    expect(asMock(ipc.listRefs)).not.toHaveBeenCalled();
    expect(asMock(ipc.listRemotes)).not.toHaveBeenCalled();

    useRepo.getState().applyRepoChange({ index: false, refs: false, head: false, worktree: true, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).not.toHaveBeenCalled(); // 工作区文件变同样不重拉 log
    expect(asMock(ipc.getStatus)).toHaveBeenCalledTimes(2);

    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // refs 变才重拉 log
    expect(asMock(ipc.getStatus)).toHaveBeenCalledTimes(3); // 全量里也含 status
  });

  it("抑制窗口的起点是 git 操作落幕那一刻，不是刷新落地之后", async () => {
    seed();
    const slow = deferred();
    asMock(ipc.getLog).mockReturnValueOnce(slow.promise); // 写操作自带的刷新挂住

    const write = useRepo.getState().checkout("feat"); // 干净树 → 直接写 + 刷新
    await flush();
    expect(asMock(ipc.switchBranch)).toHaveBeenCalledWith("feat"); // git 操作已落幕
    expect(useRepo.getState().refreshBusy).toBe(true); // 而刷新还在飞
    expect(useRepo.getState().lastWriteAt).toBeGreaterThan(0); // 窗口已经开了

    slow.release({ commits: [c("a", "first")], done: true });
    await write;
  });

  it("写后抑制：写操作落幕后的 watcher 事件不触发额外一轮；窗口过期后才生效", async () => {
    seed();
    await useRepo.getState().checkout("feat"); // 写操作自带 1 轮全量刷新
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1);

    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // 抑制生效：没有第二轮

    vi.setSystemTime(Date.now() + REPO_CHANGE_SUPPRESS_MS + 1); // 推过抑制窗口
    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(2); // 窗口过后照常刷新
  });

  it("写后抑制覆盖非 runWrite 的写路径：commit 落幕后的 refs 事件不再触发第二轮", async () => {
    seed();
    asMock(ipc.commit).mockResolvedValue("abc123");
    await useRepo.getState().commit("feat: 提交"); // 不走 runWrite，自带 1 轮全量刷新
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1);
    expect(useRepo.getState().lastWriteAt).toBeGreaterThan(0); // 提交刚落幕就打戳了

    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // 抑制生效：没有第二轮

    vi.setSystemTime(Date.now() + REPO_CHANGE_SUPPRESS_MS + 1); // 推过抑制窗口
    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(2); // 窗口过后照常刷新
  });

  it("不自己刷新的写路径（stage）不打戳：watcher 那轮仍是它唯一的更新", async () => {
    seed();
    await useRepo.getState().stage(["a.txt"]); // stage 只 set(status)，从不 refresh
    expect(useRepo.getState().lastWriteAt).toBe(0); // 打戳会把唯一的刷新抑制掉 → 必须为 0

    asMock(ipc.getStatus).mockClear();
    useRepo.getState().applyRepoChange({ index: true, refs: false, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getStatus)).toHaveBeenCalledTimes(1); // 轻档照常跑，面板不会停在旧状态
  });

  it("写后抑制覆盖 mergeUpstreamFlow：合并落幕后的 refs 事件不再触发第二轮", async () => {
    seed();
    asMock(ipc.mergeRef).mockResolvedValue("merge ok");
    await useRepo.getState().mergeUpstreamFlow("origin/main"); // 分叉确认框
    const d = useRepo.getState().dialog!;
    d.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.mergeRef).toHaveBeenCalledWith("origin/main"));
    await flush(); // 让合并自己那轮刷新落地

    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1);
    expect(useRepo.getState().lastWriteAt).toBeGreaterThan(0); // 合并刚落幕就打戳了

    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // 抑制生效：没有第二轮

    vi.setSystemTime(Date.now() + REPO_CHANGE_SUPPRESS_MS + 1); // 推过抑制窗口
    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(2); // 窗口过后照常刷新
  });

  it("写后抑制也覆盖合并失败那支：catch 里的 refresh 之前同样打戳", async () => {
    seed();
    asMock(ipc.mergeRef).mockRejectedValue({ kind: "CommandFailed", message: "冲突" });
    await useRepo.getState().mergeUpstreamFlow("origin/main");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(ipc.mergeRef).toHaveBeenCalledWith("origin/main"));
    await flush();

    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // catch 里那次刷新
    expect(useRepo.getState().lastWriteAt).toBeGreaterThan(0); // 失败也打了戳

    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // 抑制生效：没有第二轮
  });

  it("换仓库清抑制窗口：A 仓库刚写完，开 B 仓库后的第一个事件不被压掉", async () => {
    seed();
    await useRepo.getState().commit("feat: 提交"); // 在 A 仓库打上窗口
    expect(useRepo.getState().lastWriteAt).toBeGreaterThan(0);

    asMock(ipc.openRepo).mockResolvedValue({ name: "other", path: "D:/other", branch: "main" });
    await useRepo.getState().openRepo("D:/other"); // 切到 B 仓库（openRepo 自己会 refresh 一轮）
    expect(useRepo.getState().lastWriteAt).toBe(0); // 窗口不得跨仓库泄漏

    asMock(ipc.getLog).mockClear();
    useRepo.getState().applyRepoChange({ index: false, refs: true, head: false, worktree: false, worktrees: false });
    await flush();
    expect(asMock(ipc.getLog)).toHaveBeenCalledTimes(1); // B 仓库的第一个事件照常刷新
  });
});

describe("写协调器与仓库会话统一（架构深化验证）", () => {
  const seedMeta = { name: "demo", path: "D:/demo", branch: "main" };
  const seed = () => {
    useRepo.setState({
      meta: seedMeta,
      openTabs: [{ ...seedMeta }],
      summary: { branch: "main", upstream: null, ahead: 0, behind: 0 },
      commits: [c("aaa1111", "feat: one")],
    });
    vi.mocked(ipc.getLog).mockResolvedValue({ commits: [c("aaa1111", "feat: one")], done: true });
    vi.mocked(ipc.getStatus).mockResolvedValue({ branch: "main", staged: [], unstaged: [], unmerged: [], operation: null });
    vi.mocked(ipc.getBranchSummary).mockResolvedValue({ branch: "main", upstream: null, ahead: 0, behind: 0 });
    vi.mocked(ipc.stashList).mockResolvedValue([]);
    vi.mocked(ipc.listRemotes).mockResolvedValue([]);
    vi.mocked(ipc.listRefs).mockResolvedValue([]);
    vi.mocked(ipc.listWorktrees).mockResolvedValue([]);
    vi.mocked(ipc.getConfig).mockResolvedValue({
      recent_repos: [],
      theme: "system",
      ui_font: null,
      mono_font: null,
      font_scale: 1,
      zoom: 1,
      ai: { enabled: false, provider: "anthropic", base_url: "", model: "", language: "auto" },
    });
  };

  it("revertFlow 冲突时只展示 err toast（不误发 ok toast）且仅刷新 1 次", async () => {
    seed();
    vi.mocked(ipc.revertCommit).mockRejectedValue({ kind: "CommandFailed", message: "conflict" });
    vi.mocked(ipc.getStatus)
      .mockResolvedValueOnce({ branch: "main", staged: [], unstaged: [], unmerged: [], operation: null }) // ensureCleanTree
      .mockResolvedValue({
        branch: "main",
        staged: [],
        unstaged: [],
        unmerged: [{ path: "a.ts", status: "U", old_path: null }],
        operation: "revert",
      });

    await useRepo.getState().revertFlow("aaa1111");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() => expect(useRepo.getState().writeBusy).toBe(false));
    await vi.waitFor(() =>
      expect(useRepo.getState().toasts.some((t) => t.kind === "err" && t.text.includes("反转提交产生冲突"))).toBe(
        true,
      ),
    );
    expect(useRepo.getState().toasts.some((t) => t.kind === "ok")).toBe(false);
    expect(ipc.getLog).toHaveBeenCalledTimes(1);
  });

  it("mergeBranchFlow 冲突时只展示 err toast（不误发 ok toast）且仅刷新 1 次", async () => {
    seed();
    vi.mocked(ipc.mergeRef).mockRejectedValue({ kind: "CommandFailed", message: "conflict" });
    vi.mocked(ipc.getStatus).mockResolvedValue({
      branch: "main",
      staged: [],
      unstaged: [],
      unmerged: [{ path: "b.ts", status: "U", old_path: null }],
      operation: "merge",
    });

    await useRepo.getState().mergeBranchFlow("feat");
    useRepo.getState().dialog!.actions[0].run("", false);
    await vi.waitFor(() =>
      expect(useRepo.getState().toasts.some((t) => t.kind === "err" && t.text.includes("合并产生冲突"))).toBe(
        true,
      ),
    );
    expect(useRepo.getState().toasts.some((t) => t.kind === "ok")).toBe(false);
    expect(ipc.getLog).toHaveBeenCalledTimes(1);
  });

  it("cloneRepo 与 closeRepo 统一清空全部会话字段，refresh 同步更新标签页分支名", async () => {
    seed();
    useRepo.setState({
      commitDraft: "wip",
      refs: [{ name: "main", kind: "branch", tip: "aaa1111", upstream: null, time: 0 }],
      fileHistoryPath: "a.ts",
      reflogOpen: true,
      remoteDialogOpen: true,
    });

    // refresh 后 summary.branch 变化 → openTabs[0].branch 同步更新
    vi.mocked(ipc.getBranchSummary).mockResolvedValue({ branch: "feat/new", upstream: null, ahead: 0, behind: 0 });
    await useRepo.getState().refresh();
    expect(useRepo.getState().openTabs[0].branch).toBe("feat/new");

    // cloneRepo 切换到新仓库：快照旧仓库、清空 refs / draft / 弹窗字段
    vi.mocked(ipc.cloneRepo).mockResolvedValue({ name: "cloned", path: "D:/cloned", branch: "main" });
    const err = await useRepo.getState().cloneRepo("https://example.com/a.git", "D:/cloned");
    expect(err).toBeNull();
    expect(useRepo.getState().tabSnapshots["D:/demo"]?.commitDraft).toBe("wip");
    expect(useRepo.getState().commitDraft).toBe("");
    expect(useRepo.getState().fileHistoryPath).toBeNull();
    expect(useRepo.getState().reflogOpen).toBe(false);
    expect(useRepo.getState().remoteDialogOpen).toBe(false);

    // closeRepo 彻底清零
    useRepo.setState({ fileHistoryPath: "x.ts", reflogOpen: true });
    useRepo.getState().closeRepo();
    expect(useRepo.getState().meta).toBeNull();
    expect(useRepo.getState().fileHistoryPath).toBeNull();
    expect(useRepo.getState().reflogOpen).toBe(false);
  });
});

describe("多仓库标签页：缓存秒切 + 按仓库隔离写锁 + 防串台", () => {
  const makeCommit = (id: string, subject: string): CommitEntry => ({
    id,
    short_id: id.slice(0, 7),
    parents: [],
    subject,
    author_name: "dev",
    author_email: "dev@example.com",
    time: 100,
    refs: [],
  });

  const setupTwoRepos = async () => {
    const repoA = { name: "repo-a", path: "D:/repo-a", branch: "main" };
    const repoB = { name: "repo-b", path: "D:/repo-b", branch: "dev" };
    const commitsA = [makeCommit("aaa1111", "feat: repo A commit")];
    const commitsB = [makeCommit("bbb2222", "fix: repo B commit")];

    vi.mocked(ipc.openRepo).mockImplementation(async (p) => (p === repoA.path ? repoA : repoB));
    vi.mocked(ipc.getLog).mockImplementation(async () => {
      const active = useRepo.getState().meta?.path;
      return { commits: active === repoA.path ? commitsA : commitsB, done: true };
    });
    vi.mocked(ipc.getStatus).mockResolvedValue({
      branch: "main",
      staged: [],
      unstaged: [],
      unmerged: [],
      operation: null,
    });
    vi.mocked(ipc.getBranchSummary).mockImplementation(async () => {
      const active = useRepo.getState().meta?.path;
      return { branch: active === repoA.path ? "main" : "dev", upstream: "origin/main", ahead: 1, behind: 0 };
    });

    await useRepo.getState().openRepo(repoA.path);
    await useRepo.getState().openRepo(repoB.path);
    return { repoA, repoB, commitsA, commitsB };
  };

  it("切回已有缓存的标签页时零清屏秒切，后台静默刷新", async () => {
    const { repoA } = await setupTwoRepos();

    // 让后续 getLog 处于挂起态，验证切回 A 时无需等待 refresh 完成即可看到缓存的 commits
    let resolveLog!: (v: { commits: CommitEntry[]; done: boolean }) => void;
    vi.mocked(ipc.getLog).mockImplementation(
      () => new Promise((r) => { resolveLog = r; }),
    );

    await useRepo.getState().switchTab(repoA.path);
    expect(useRepo.getState().meta?.path).toBe(repoA.path);
    expect(useRepo.getState().commits.map((c) => c.id)).toEqual(["aaa1111"]);

    // 后台刷新返回更新后的提交后无感替换
    resolveLog({ commits: [makeCommit("aaa9999", "new commit")], done: true });
    await vi.waitFor(() =>
      expect(useRepo.getState().commits.map((c) => c.id)).toEqual(["aaa9999"]),
    );
  });

  it("A 标签推送期间切到 B：B 不被写锁阻塞且可并行写操作；A 后台完成后不误刷 B 并带仓库名提示", async () => {
    const { repoA, repoB } = await setupTwoRepos();
    await useRepo.getState().switchTab(repoA.path);
    await vi.waitFor(() => expect(useRepo.getState().refreshBusy).toBe(false));

    // A 发起一个慢推送（挂起）
    let resolvePush!: (v: string) => void;
    vi.mocked(ipc.push).mockImplementation(() => new Promise((r) => { resolvePush = r; }));
    const pushPromise = useRepo.getState().remote("push");
    expect(useRepo.getState().writeBusy).toBe(true);
    expect(useRepo.getState().busyRepos[repoA.path]).toBeTruthy();

    // 切到 B：B 的 writeBusy 为 false，可以正常执行 stage 写操作
    await useRepo.getState().switchTab(repoB.path);
    await vi.waitFor(() => expect(useRepo.getState().refreshBusy).toBe(false));
    expect(useRepo.getState().writeBusy).toBe(false);
    expect(useRepo.getState().busyRepos[repoA.path]).toBeTruthy();

    await useRepo.getState().stage(["b.ts"]);
    expect(ipc.stage).toHaveBeenCalledWith(["b.ts"]);

    // 记录 B 当前 getLog 次数，验证 A 推送完成后不会误刷 B
    const logCallsBefore = vi.mocked(ipc.getLog).mock.calls.length;
    resolvePush("推送成功");
    await pushPromise;

    expect(useRepo.getState().busyRepos[repoA.path]).toBeUndefined();
    expect(vi.mocked(ipc.getLog).mock.calls.length).toBe(logCallsBefore);
    expect(
      useRepo.getState().toasts.some((t) => t.kind === "ok" && t.text.includes("[repo-a]")),
    ).toBe(true);
  });

  it("A 标签后台推送失败时不向当前 B 标签弹出 A 的交互对话框", async () => {
    const { repoA, repoB } = await setupTwoRepos();
    await useRepo.getState().switchTab(repoA.path);

    let rejectPush!: (e: unknown) => void;
    vi.mocked(ipc.push).mockImplementation(() => new Promise((_, rej) => { rejectPush = rej; }));
    const pushPromise = useRepo.getState().remote("push");

    // 切到 B 后，A 推送因无上游失败
    await useRepo.getState().switchTab(repoB.path);
    rejectPush({ kind: "NoUpstream", message: "no upstream" });
    await pushPromise;

    expect(useRepo.getState().dialog).toBeNull();
    expect(
      useRepo.getState().toasts.some((t) => t.kind === "err" && t.text.includes("[repo-a]")),
    ).toBe(true);
  });

  it("closeTab 会调用 closeRepoSession 释放后端会话，applyRepoChange 忽略非当前仓库事件", async () => {
    const { repoA, repoB } = await setupTwoRepos();
    const logCalls = vi.mocked(ipc.getLog).mock.calls.length;

    // 当前在 B，收到 A 的滞后 watcher 事件 → 直接忽略
    useRepo.getState().applyRepoChange({
      repo_path: repoA.path,
      index: false,
      refs: true,
      head: true,
      worktree: false,
      worktrees: false,
    });
    expect(vi.mocked(ipc.getLog).mock.calls.length).toBe(logCalls);

    await useRepo.getState().closeTab(repoA.path);
    expect(ipc.closeRepoSession).toHaveBeenCalledWith(repoA.path);
    expect(useRepo.getState().openTabs.map((t) => t.path)).toEqual([repoB.path]);
  });
});
