<p align="center">
  <img src="src/assets/app-icon-new.png" width="96" height="96" alt="butter-manager 应用图标" />
</p>

<h1 align="center">butter-manager</h1>

<p align="center">本地游戏，一处整理。</p>
<p align="center">Windows x64 游戏库、启动器与存档编辑器</p>

<p align="center">
  <img src="https://img.shields.io/github/v/release/Zhehao-w/butter-manager?label=release&amp;color=ed91b2" alt="最新正式版本" />
  <a href="https://github.com/Zhehao-w/butter-manager/actions/workflows/check.yml"><img src="https://github.com/Zhehao-w/butter-manager/actions/workflows/check.yml/badge.svg?branch=main" alt="Linux / Windows CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Zhehao-w/butter-manager?color=5b8def" alt="开源许可" /></a>
</p>

<p align="center">
  <a href="https://github.com/Zhehao-w/butter-manager/releases/latest"><strong>下载 Windows 版</strong></a> ·
  <a href="#开始使用">快速开始</a> ·
  <a href="#存档编辑">支持的存档</a> ·
  <a href="#界面反馈">界面反馈</a> ·
  <a href="https://github.com/Zhehao-w/butter-manager/issues">反馈问题</a>
</p>

扫描已有游戏，管理收藏与进度，导入新版时处理目录、存档和旧版本。游戏库资料保存在程序旁的 `data/`。

| 你可以                 | 操作                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| 整理游戏库             | 在列表和卡片间切换，按名称、别名或路径搜索，使用收藏、标签和组合筛选，批量修改标签、收藏和游玩状态    |
| 配置并启动游戏         | 使用 EXE、BAT、Windows 默认应用、公共 MTool 或本地 QSP。直接 EXE 支持启动参数，Bakin 支持专用启动策略 |
| 导入新游戏或更新版本   | 在预览中核对关联、目标和存档处理。可记住人工关联，恢复中断任务，或在旧版仍在回收站时回退              |
| 处理重复文件和路径变更 | 查看重复推荐、回收随包 MTool、重命名游戏目录或批量迁移库路径                                          |
| 定位和编辑存档         | 查找本地或 AppData 存档，按名称、路径或值搜索受支持的字段                                             |

> **1.9.3 · 游戏图标预加载与导入引擎识别修复**
>
> 游戏库滚动时提前加载相邻行的图标。导入时改选 HTML 启动文件后，管理器会重新识别引擎。[完整变更](CHANGELOG.md)

## 开始使用

1. **下载并解压。** 下载 Windows x64 Portable ZIP，将 `butter-manager.exe` 放在可写的专用目录。
2. **设置游戏库。** 启动管理器，在「设置」中选择游戏库根目录并保存。首次运行会在程序旁创建 `data/`。
3. **添加游戏。** 用「扫描目录」登记已经整理好的游戏，原文件保持原位。新下载的游戏从「导入」添加，核对预览后执行。
4. **开始游玩。** 从游戏库启动，或打开详情调整启动程序、工作目录和参数。成功启动会更新「正在玩」，保留手动设置的「已通关」。

导入和扫描会从游戏文件夹名提取常见发行标签并整理标题。导入时可在「基本信息」编辑标签。更新时重新识别自动标签，保留手动标签。已有游戏点击一次 **扫描目录** 即可补齐，保留手动名称和原目录。[自动标签规则](docs/library-organization.md#从文件夹名提取标签)

游戏库会为可见游戏自动读取本地图标，无需重新扫描。点击「游戏详情 → 基础信息」中名称左侧的图标，可以更换图片或恢复默认。[游戏图标](docs/library-organization.md#游戏图标)

Windows 需要 WebView2 Runtime。发布页提供 Portable ZIP 和同名 `.zip.sha256`，独立 EXE 可从 CI artifact 下载。若未签名程序触发 SmartScreen，可先核对下载来源和 SHA-256。[WebView2 Runtime](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)

```text
butter-manager/
├── butter-manager.exe
└── data/                 # 游戏库、设置、恢复记录与 WebView2 用户资料
```

**升级时关闭管理器，只替换 EXE，保留完整的 `data/`。** 1.9.3 沿用 schema 17，从 1.9.2 升级无需迁移。更早版本的游戏库会在首次打开时自动迁移。1.9.1 及更早正式版无法打开迁移后的库，请勿直接降级。「设置 → 关于应用」显示版本和构建提交。[旧版升级与数据目录](docs/portable.md)

迁移时先完成或撤回文件任务，再关闭程序并复制程序和游戏目录。游戏路径有变化时，在「设置 → 高级维护」预览并确认新旧根目录的映射。[便携迁移步骤](docs/portable.md)

## 存档编辑

在 **游戏详情 → 存档位置 → 编辑存档** 选择槽位，搜索字段名、路径或值。匹配的名称和值会高亮，修改后可对照原值和新值。保存前可用「只看已修改」核对当前槽位各分类的待保存字段。保存后回游戏重新读档。找不到位置时，可用「快速查找存档」选择候选，或点击「开始定位」、切回游戏存档，再点击「完成定位」。[存档发现规则](docs/save-detection.md)

| 格式                             | 可编辑内容                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| Godot 4 `FileAccess.store_var()` | 单条或多条 Variant 记录，按路径编辑字典与数组中的数字、布尔值和文本                |
| RPG Maker MV / MZ                | 标准存档中的简单变量、开关、金钱、道具 / 武器 / 防具数量；角色信息只读             |
| Ren’Py `.save` / `persistent`    | 简单字段、受支持的字典 / 列表 / 元组、None 初始化和标准 `RevertableSet` 字符串成员 |
| Unity ES3 `.es3`                 | 明文 / GZip 与标准 AES（需已知密码）的已有简单数值、布尔、文本；保留原类型         |
| Naninovel `.nson` / `.json`      | 已识别状态结构中的标准本地 / 全局自定义变量，保留原始封装                          |
| VNEM/NGAM v1 `.save`             | 按路径编辑进度 JSON 中已有的数值、布尔值和文本，支持对象与数组内字段               |

同一游戏有两个同格式槽位时，点击「对比存档」查看发生变化的共有字段，可按增减、变化量或原值与目标值筛选，再限定结果继续查找。点击差异行右侧的定位按钮可跳到当前槽位的对应字段，「仅看对比结果」可集中编辑筛选出的字段。[对比方法与范围](docs/save-editor-lite.md#对比存档)

**每次只保存选中的槽位文件。** Naninovel 的 `Global` 是独立槽位，可能影响多个存档。Ren’Py 优先打开游戏目录内的存档，现有记录可用「分析游戏配置」补全 AppData 路径。各格式的字段范围、已知密码要求和 Ren’Py 本机重签见 [存档编辑说明](docs/save-editor-lite.md)。

## 启动文件选择

扫描与导入优先参考可验证的启动入口、与 EXE 同名的引擎资源和完整的游戏包结构。多个程序并列时，请在「更改启动文件」中指定入口。扫描时试选 QSP 后，可点击「恢复原启动文件」返回。手动选择其他 EXE 后，管理器会检查该程序所在目录的引擎特征。

已有游戏可在详情页点击「分析游戏配置」。有效的手动配置会保留，可在「启动配置」查看并填入推荐值。BAT 只应手动选择可信脚本，游戏库会显示「BAT 启动」。

## 界面反馈

- 在列表或卡片点击游玩状态，选择新状态即可保存。窗口较窄时，「更多」中可找到需处理、批量选择和正在玩优先排序。
- 筛选里可以搜索标签、匹配全部或任一、排除指定标签或只看无标签游戏。进入「批量选择 → 标签」可一次修改多款游戏。[标签与批量操作](docs/library-organization.md#标签)
- 详情页标签上的圆点表示该页有未保存的修改。点击底部的目录路径可复制完整路径。
- 打开详情、筛选、存档编辑或确认框时，弹窗和背景分别平滑过渡。叠在下面的弹窗使用同样的遮罩规则。
- 保存结果在原提示位置显示。短操作会立即防止重复提交，耗时较长时再显示忙碌反馈。
- 侧栏和详情标签的选中标记随切换滑动。高级启动选项平滑展开，游戏卡片悬停时轻微上浮。关闭详情、筛选或存档编辑时会短暂淡出。界面遵循 Windows 的「减少动态效果」设置。
- 游戏详情随窗口高度调整顶部布局，记住各标签页的滚动位置。扫描期间保存资料会保留未手动修改的引擎、启动配置和存档位置。存档树的展开箭头、收藏星标和批量选中状态提供局部过渡，选择计数变动时保持操作区对齐。
- 游戏库「正在玩」下拉框提供「不优先」「跟随主排序」和独立排序。独立排序时，正在玩的一组排在前面，其余游戏按右侧主排序排列。

## 导入、回退与回收

- 更换启动文件或 QSP 主游戏文件时会重新识别版本，手动填写的版本保持不变。重启后从预览返回调整，也会保留手填版本和手动选择的 MTool 策略。在「新的导入」核对游戏后，点击「预览导入与更新」。确认弹窗列出新增和更新项、目标目录及存档处理方式。版本相同、未知或可判断为降级时会额外提示。点击「确认并执行」才开始导入。
- 导入更新时可保留旧版内部存档或使用新包存档。外部存档留在原路径，手动别名和运行历史随原记录保留。已通关的游戏成功更新后会自动标记为「正在玩」。
- 完成项进入「导入记录」，中断项可从「恢复未完成导入」继续。回退需要回收站中仍有旧版原目录和对应的启动文件。
- 「从库中移除」只删记录。「移入回收站」会列出游戏、已关联存档和归属明确的 Ren’Py AppData 存档，确认前可查看实际范围。

## 文档

| 想了解什么       | 入口                                                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 安装、升级与迁移 | [Portable 与数据目录](docs/portable.md)                                                                                                                                                    |
| 导入更新与回退   | [更新与恢复说明](docs/v0.3-implementation.md) · [人工关联记忆](docs/import-association-memory.md)                                                                                          |
| 启动与翻译工具   | [EXE 参数](docs/launch-arguments.md) · [Ren’Py](docs/mtool-renpy.md) · [Bakin](docs/mtool-bakin.md) · [外置 MTool 翻译包](docs/mtool-external-translation.md) · [QSP](docs/qsp-support.md) |
| 游戏整理         | [收藏、标签与批量操作](docs/library-organization.md) · [游戏库查重](docs/library-duplicates.md) · [随包 MTool 清理](docs/import-mtool-cleanup.md)                                          |
| 存档支持         | [存档编辑器](docs/save-editor-lite.md) · [存档识别](docs/save-detection.md)                                                                                                                |
| 开发与交付       | [云端开发](docs/cloud-development.md) · [贡献与测试](CONTRIBUTING.md)                                                                                                                      |
| 版本与功能       | [更新记录](CHANGELOG.md) · [已交付功能](docs/roadmap.md) · [验证记录](docs/validation.md)                                                                                                  |

## 开发

技术栈为 **Tauri · Rust · React · SQLite**。默认流程：**Codex Cloud Linux 开发 → GitHub Windows CI 构建 → 本机下载 EXE 使用和验收**。

固定工具链：Node.js **24.19.0**、pnpm **11.25.0**、Rust **1.99.0**。依赖由锁文件固定，SQLite 使用 bundled C 源码。Linux 安装这些工具、rustfmt / clippy 和基础 C 编译工具后，在仓库根目录执行：

```bash
bash scripts/Check-Cloud.sh
```

入口安装锁定依赖，执行格式、完整前端测试、TypeScript / Vite 和 Rust 核心回归，无需 GTK / WebKit。Windows 本地开发另需 Visual Studio 2026 C++ Build Tools、Windows SDK、WebView2 及 Rust MSVC 工具链；安装锁定依赖后可用 `pnpm tauri dev` 启动开发模式。

```powershell
. ./scripts/Use-Toolchain.ps1
./scripts/Build-PortableRelease.ps1
```

默认输出 `artifacts/windows/butter-manager.exe`，正式打包可加 `-PortableZip`。开发使用独立 `data-dev/`；浏览器前端不能执行桌面文件操作。

CI 保留 Linux 核心检查与 Windows 全部桌面目标 Clippy、原生回归和 Release 构建。main / PR / 普通手动构建保留 EXE artifact **14 天**；推送与源码版本一致的 `vX.Y.Z` Tag 后，检查及资产校验通过会自动发布 Release。Linux 结果不能替代 Windows 检查与实机验收。

测试只使用隔离临时数据库、目录与合成存档。真实游戏、存档、数据库、私钥和 `data/` 不上传到仓库或 CI；开发与升级不备份正式数据库、WAL、SHM 或导出可恢复记录。

## 许可

由 **Zhehao-w** 开发，采用 MIT 许可。通用图标来自 Lucide；应用图标与插画由 Zhehao-w 使用 GPT 生成并授权随项目发布，详见 [第三方许可](THIRD_PARTY_NOTICES.md)。

反馈时请附应用版本、构建提交、复现步骤与脱敏错误信息。
