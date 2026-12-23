(() => {
  const html = document.documentElement;

  /* 1. Theme Mode & 6 Accent Presets (live interactive studio preview) */
  const STORAGE_MODE = "fumigit-site-mode";
  const STORAGE_ACCENT = "fumigit-site-accent";

  const screenMeta = {
    dark: {
      tag: "REAL CAPTURE · DARK WORKBENCH",
      caption:
        "三栏工作台同屏：左侧分支与工作树导航，中央 ZCode 式 Canvas 提交图谱，右侧上下文自适应的提交详情与语法高亮多标签 Diff。",
      src: "./assets/screen-dark.png",
      title: "FumiGit 深色工作台 — 提交图谱、提交详情与文件 Diff",
    },
    light: {
      tag: "REAL CAPTURE · PORCELAIN LIGHT",
      caption:
        "瓷白高对比浅色主题：深色 / 浅色 / 跟随系统三态切换，搭配 6 套强调色预设与 WebView 无损界面缩放。",
      src: "./assets/screen-light.png",
      title: "FumiGit 浅色主题 — 瓷白高对比工作台",
    },
    log: {
      tag: "REAL CAPTURE · GIT COMMAND LOG",
      caption:
        "底部 Git 命令日志抽屉（Ctrl+`）：透明记录每次由 Rust 后端 spawn 的真实 git 命令、毫秒耗时、退出码与 stderr。",
      src: "./assets/screen-log.png",
      title: "FumiGit 实时 Git 命令日志抽屉",
    },
  };

  let activeScreen = "dark";

  function applyMode(mode, syncScreen = false) {
    const next = mode === "light" ? "light" : "dark";
    html.classList.add("theme-switching");
    html.setAttribute("data-mode", next);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", next === "light" ? "#ffffff" : "#09090b");
    }
    try {
      localStorage.setItem(STORAGE_MODE, next);
    } catch {
      // ignore storage quota errors
    }
    if (syncScreen && (activeScreen === "dark" || activeScreen === "light")) {
      setShowcaseScreen(next);
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => html.classList.remove("theme-switching"));
    });
  }

  function applyAccent(accent) {
    const valid = ["mono", "blue", "emerald", "amber", "vermilion", "violet"];
    const next = valid.includes(accent) ? accent : "mono";
    html.setAttribute("data-accent", next);
    document.querySelectorAll("[data-accent-pick]").forEach((btn) => {
      const selected = btn.getAttribute("data-accent-pick") === next;
      btn.classList.toggle("is-active", selected);
      btn.setAttribute("aria-checked", String(selected));
    });
    try {
      localStorage.setItem(STORAGE_ACCENT, next);
    } catch {
      // ignore
    }
  }

  // Hydrate saved preferences
  try {
    const savedMode = localStorage.getItem(STORAGE_MODE);
    if (savedMode === "light" || savedMode === "dark") {
      applyMode(savedMode, false);
    }
    const savedAccent = localStorage.getItem(STORAGE_ACCENT);
    if (savedAccent) {
      applyAccent(savedAccent);
    }
  } catch {
    // ignore
  }

  const themeToggle = document.getElementById("theme-toggle");
  themeToggle?.addEventListener("click", () => {
    const current = html.getAttribute("data-mode") === "light" ? "light" : "dark";
    applyMode(current === "dark" ? "light" : "dark", true);
  });

  document.querySelectorAll("[data-accent-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const accent = btn.getAttribute("data-accent-pick");
      if (accent) applyAccent(accent);
    });
  });

  /* 2. Showcase Screen Switcher + Lightbox */
  const screenTagEl = document.getElementById("screen-tag");
  const screenCaptionEl = document.getElementById("screen-caption");
  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxTitle = document.getElementById("lightbox-title");

  function setShowcaseScreen(key) {
    if (!screenMeta[key]) return;
    activeScreen = key;

    document.querySelectorAll("[data-screen]").forEach((tab) => {
      const match = tab.getAttribute("data-screen") === key;
      tab.classList.toggle("is-active", match);
      tab.setAttribute("aria-selected", String(match));
    });

    document.querySelectorAll("[data-screen-img]").forEach((img) => {
      const match = img.getAttribute("data-screen-img") === key;
      img.classList.toggle("is-active", match);
    });

    if (screenTagEl) screenTagEl.textContent = screenMeta[key].tag;
    if (screenCaptionEl) screenCaptionEl.textContent = screenMeta[key].caption;
  }

  document.querySelectorAll("[data-screen]").forEach((tab) => {
    tab.addEventListener("click", () => {
      const key = tab.getAttribute("data-screen");
      if (key) setShowcaseScreen(key);
    });
  });

  // Sync initial screen to saved theme if light
  if (html.getAttribute("data-mode") === "light") {
    setShowcaseScreen("light");
  }

  function openLightbox() {
    if (!lightbox || !lightboxImg) return;
    const meta = screenMeta[activeScreen] || screenMeta.dark;
    lightboxImg.src = meta.src;
    lightboxImg.alt = meta.title;
    if (lightboxTitle) lightboxTitle.textContent = meta.title;
    lightbox.hidden = false;
    document.body.style.overflow = "hidden";
  }

  function closeLightbox() {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    document.body.style.overflow = "";
  }

  document.getElementById("open-lightbox")?.addEventListener("click", openLightbox);
  document.querySelector(".window-viewport")?.addEventListener("click", openLightbox);
  document.querySelectorAll("[data-close-lightbox]").forEach((el) => {
    el.addEventListener("click", closeLightbox);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeLightbox();
  });

  /* 3. Interactive Real Git Command Log Simulator */
  const commandScenes = {
    graph: [
      {
        time: "22:51:01",
        cmd: "git for-each-ref --format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(symref)%1f%(creatordate:unix)%1f%(upstream:short) refs/heads refs/tags refs/remotes",
        ms: "121ms",
      },
      {
        time: "22:51:01",
        cmd: "git log --date-order --skip=0 --max-count=200 --format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%D%x1e --branches --remotes --tags HEAD",
        ms: "111ms",
      },
      {
        time: "22:51:01",
        cmd: "git status --porcelain=v2 --branch -z --untracked-files=all",
        ms: "64ms",
      },
      {
        time: "22:51:02",
        cmd: "git config --get --default= user.email",
        ms: "42ms",
      },
    ],
    worktree: [
      {
        time: "22:52:14",
        cmd: "git worktree list --porcelain",
        ms: "98ms",
      },
      {
        time: "22:52:15",
        cmd: "git rev-parse --git-dir --git-common-dir --show-toplevel",
        ms: "48ms",
      },
      {
        time: "22:52:18",
        cmd: "git worktree add ../fumi-git-feat-graph -b feat/graph HEAD",
        ms: "142ms",
      },
      {
        time: "22:52:19",
        cmd: "git -C ../fumi-git-feat-graph status --porcelain=v2 -z",
        ms: "59ms",
      },
    ],
    diff: [
      {
        time: "22:53:04",
        cmd: "git show -s --format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1f%b%x1f%G?%x1f%GS%x1f%GK ae734b3",
        ms: "76ms",
      },
      {
        time: "22:53:04",
        cmd: "git show --format= --raw --numstat -M --patch ae734b3",
        ms: "87ms",
      },
      {
        time: "22:53:08",
        cmd: "git diff --cached --unified=3 -- src-tauri/src/git.rs",
        ms: "54ms",
      },
      {
        time: "22:53:12",
        cmd: "git log --follow --date-order --max-count=100 -- src/graph/layoutAlgorithm.ts",
        ms: "92ms",
      },
    ],
    write: [
      {
        time: "22:54:02",
        cmd: "git apply --cached --unidiff-zero -  # 局部按行暂存 patch",
        ms: "68ms",
      },
      {
        time: "22:54:10",
        cmd: "git commit -F -  # 完整继承用户 pre-commit / commit-msg hooks",
        ms: "186ms",
      },
      {
        time: "22:54:16",
        cmd: "git push origin main:main  # 走系统 credential helper 与 SSH agent",
        ms: "420ms",
      },
      {
        time: "22:54:21",
        cmd: "git reflog --max-count=80 --format=%H%x1f%gD%x1f%gs%x1f%gt",
        ms: "53ms",
      },
    ],
  };

  const logListEl = document.getElementById("terminal-log-list");

  function renderCommandScene(sceneKey) {
    if (!logListEl || !commandScenes[sceneKey]) return;
    logListEl.innerHTML = "";
    commandScenes[sceneKey].forEach((entry, index) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "cmd-row";
      row.style.animationDelay = `${index * 45}ms`;
      row.title = "点击复制完整命令";

      const dot = document.createElement("span");
      dot.className = "cmd-dot";

      const time = document.createElement("span");
      time.className = "cmd-time";
      time.textContent = entry.time;

      const text = document.createElement("span");
      text.className = "cmd-text";
      text.textContent = entry.cmd;

      const ms = document.createElement("span");
      ms.className = "cmd-ms";
      ms.textContent = entry.ms;

      row.append(dot, time, text, ms);
      row.addEventListener("click", () => {
        copyText(entry.cmd.replace(/\s+#.*$/, "")).then((ok) => {
          if (!ok) return;
          row.classList.add("is-copied");
          ms.textContent = "已复制";
          setTimeout(() => {
            row.classList.remove("is-copied");
            ms.textContent = entry.ms;
          }, 1400);
        });
      });

      logListEl.appendChild(row);
    });
  }

  document.querySelectorAll("[data-cmd-scene]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-cmd-scene");
      if (!key) return;
      document.querySelectorAll("[data-cmd-scene]").forEach((b) => {
        b.classList.toggle("is-active", b === btn);
      });
      renderCommandScene(key);
    });
  });

  renderCommandScene("graph");

  /* 4. Interactive Long-Edge Folding Demo Toggle */
  const foldToggle = document.getElementById("edge-fold-toggle");
  const foldLabel = document.getElementById("edge-fold-label");
  const miniGraphDemo = document.getElementById("mini-graph-demo");

  foldToggle?.addEventListener("click", () => {
    if (!miniGraphDemo) return;
    const isFolded = miniGraphDemo.getAttribute("data-folded") === "true";
    const next = !isFolded;
    miniGraphDemo.setAttribute("data-folded", String(next));
    foldToggle.setAttribute("aria-pressed", String(next));
    if (foldLabel) {
      foldLabel.textContent = next
        ? "长边折叠：已开启（≥30 行）"
        : "长边折叠：已展开（对比长竖线）";
    }
  });

  /* 5. Copy-to-Clipboard Helpers */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(area);
      return ok;
    }
  }

  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const text = btn.getAttribute("data-copy");
      const label = btn.querySelector(".copy-state");
      if (!text || !label) return;
      const original = label.textContent;
      copyText(text).then((ok) => {
        if (!ok) return;
        label.textContent = "已复制 ✓";
        setTimeout(() => {
          label.textContent = original;
        }, 1600);
      });
    });
  });

  /* 6. Detect Visitor OS & Hydrate Latest GitHub Release */
  function detectOS() {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return "windows";
    if (ua.includes("mac")) return "macos";
    if (ua.includes("linux")) return "linux";
    return "windows";
  }

  const userOS = detectOS();
  const osLabelMap = {
    windows: "下载 Windows 版",
    macos: "获取 macOS 版",
    linux: "获取 Linux 版",
  };
  const heroDlLabel = document.getElementById("hero-download-label");
  if (heroDlLabel && osLabelMap[userOS]) {
    heroDlLabel.textContent = osLabelMap[userOS];
  }
  document.querySelectorAll(".platform-card").forEach((card) => {
    card.classList.toggle("is-recommended", card.getAttribute("data-os") === userOS);
  });

  // Gracefully query GitHub latest release API (falls back silently if unreleased or rate-limited)
  fetch("https://api.github.com/repos/kfumi/fumi-git/releases/latest", {
    headers: { Accept: "application/vnd.github+json" },
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((release) => {
      if (!release || !release.tag_name) return;
      const navVersion = document.getElementById("nav-version");
      const releaseVersion = document.getElementById("release-version");
      if (navVersion) navVersion.textContent = release.tag_name;
      if (releaseVersion) releaseVersion.textContent = release.tag_name;

      const assets = Array.isArray(release.assets) ? release.assets : [];
      const winAsset =
        assets.find((a) => /setup\.exe$/i.test(a.name)) ||
        assets.find((a) => /\.msi$/i.test(a.name));
      const macAsset = assets.find((a) => /\.dmg$/i.test(a.name));
      const linuxAsset =
        assets.find((a) => /\.AppImage$/i.test(a.name)) ||
        assets.find((a) => /\.deb$/i.test(a.name));

      const dlWin = document.getElementById("dl-windows");
      const dlMac = document.getElementById("dl-macos");
      const dlLinux = document.getElementById("dl-linux");

      if (winAsset && dlWin) dlWin.href = winAsset.browser_download_url;
      if (macAsset && dlMac) dlMac.href = macAsset.browser_download_url;
      if (linuxAsset && dlLinux) dlLinux.href = linuxAsset.browser_download_url;
    })
    .catch(() => {
      // Static fallback links to /releases/latest remain intact
    });

  /* 7. Keep all sections immediately crisp and readable on load & anchor jumps */
})();
