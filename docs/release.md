# FumiGit 发布与签名指南

本文档说明如何配置 FumiGit 的多平台自动打包（GitHub Actions）与基于 `tauri-plugin-updater` 的签名自动更新。

---

## 1. 生成更新签名密钥对（首次发布前执行一次）

```bash
pnpm tauri signer generate -w ~/.tauri/fumigit.key
```

命令会生成一对 minisign 密钥：

1. **公钥（`.pub` 内容）**：填入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` 字段（可安全提交进仓库）。
2. **私钥（`~/.tauri/fumigit.key` 全文）**：**严禁提交到仓库**，将其写入 GitHub 仓库的 Actions Secrets：
   - `TAURI_SIGNING_PRIVATE_KEY`：私钥文件完整内容
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码（若为空则留空）

---

## 2. 触发多平台打包发布

1. 同步更新版本号：
   - `package.json` → `version`
   - `src-tauri/tauri.conf.json` → `version`
   - `src-tauri/Cargo.toml` → `package.version`
2. 提交并推送版本标签：
   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```
3. GitHub Actions（`.github/workflows/release.yml`）将并行构建四个目标：
   - **Windows (x64)**：NSIS 安装包（附带 `src-tauri/windows/hooks.nsh` 资源管理器右键集成钩子）与 MSI
   - **macOS (Apple Silicon / Intel)**：`.dmg` 与 `.app.tar.gz` 更新包
   - **Linux (x64)**：`.AppImage` 与 `.deb`
4. 四端构建全部成功并合并签名文件与 `latest.json` 后，`publish-release` 任务会自动将草稿 Release 转为正式版并标记为 Latest，无需人工点击；已安装客户端在启动静默检查或「设置 → 关于 → 检查更新」时即可自动检测并升级。若任一平台构建失败，Release 会保留在草稿态，不会向用户放出残缺版本。

> 本地无私钥开发构建直接运行 `pnpm tauri build` 即可（默认不要求签名私钥）；若需本地验证签名更新包，可设置 `TAURI_SIGNING_PRIVATE_KEY` 后运行 `pnpm tauri build --config src-tauri/tauri.release.conf.json`。

---

## 3. Windows 资源管理器右键集成

FumiGit 提供两种互补的集成方式（均写入当前用户 `HKCU\Software\Classes`，**无需管理员权限**）：

- **安装包自动维护**：通过 NSIS 钩子（`src-tauri/windows/hooks.nsh`）在安装时注册、卸载时彻底清理。
- **应用内即时开关**：在「设置 → 常规 → 系统集成」中可随时开启或关闭「Windows 资源管理器右键『用 FumiGit 打开』」，对免安装/开发态同样生效。
