# butter-manager 功能概览

butter-manager 是 Windows x64 本地游戏库、启动器与存档编辑器。应用和资料可放在同一个 Portable 目录，游戏文件保存在用户选择的位置。[快速开始](../README.md)

## 已交付能力

- **游戏库整理**　支持列表和卡片、搜索、组合筛选、收藏、标签和批量标记。标签支持搜索、全部或任一匹配、排除与无标签筛选，批量编辑可查看部分关联状态。导入和扫描从文件夹名提取发行标签，已有游戏可通过完整扫描补齐。导入可搜索已有标签、手动增删并预览变化，更新按新包替换自动标签，记住每个游戏移除的标记。扫描时保存详情会保留未手动修改的识别结果。点击游玩状态可直接修改标记，正在玩的游戏可置顶，并单独选择排序。「管理标签」显示关联游戏数，支持重命名和删除。[游戏库整理](library-organization.md)
- **游戏图标**　列表和卡片按需读取 RPG Maker MV/MZ 窗口图标或启动程序图标。优先显示可见项，虚拟滚动时提前加载相邻行。在详情页可单独更换图片，更新、回退或移动游戏目录后保留自定义图标。[识别与更换](library-organization.md#游戏图标)
- **游戏启动**　支持 EXE、BAT、Windows 默认应用、公共 MTool 和本地 QSP。扫描和导入时，结合引擎、数据目录和运行时文件识别启动程序，多个候选同分时提示选择，其他项目可正常入库。更换启动文件保留手填版本，试选 QSP 后可恢复原入口。公共 MTool 可自动选择 Ren’Py 专用 Loader。可设置工作目录、直接 EXE 参数与 Bakin 启动策略。[启动参数](launch-arguments.md) · [Ren’Py](mtool-renpy.md) · [Bakin](mtool-bakin.md) · [QSP](qsp-support.md)
- **导入、更新与回退**　批量添加目录，确认目标、游戏关联和存档处理后执行。切换已有游戏时继承目标的启动配置，改为新游戏时保留手填参数。执行更新前复查标签变化，超大导入计划会提示分批处理。更换启动文件或恢复预览时，按所选文件识别引擎，保留手动指定的引擎、版本和 MTool 策略。更新时提示同版本、版本未知或可能降级。支持中断后继续或撤回。更新和回退前检查目标目录占用，回退保留用户修改的显示名称。更新保留游戏身份与资料，回退前检查最近一次已提交更新、当前配置和回收站中的旧版启动文件。导入和回退后重新检查受影响游戏的路径。[导入与恢复](v0.3-implementation.md) · [关联记忆](import-association-memory.md)
- **存档发现与编辑**　可查找或手动关联游戏目录和 AppData 中的存档，支持通过游戏内保存定位。编辑器支持 RPG Maker MV / MZ、Ren’Py、ES3、Naninovel、VNEM/NGAM v1 和 Godot 4 FileAccess 存档。支持只读对比同格式槽位，按变化量筛选并逐次缩小候选范围，取消切换槽位时保留当前对比结果。可从差异定位到当前存档字段或只看对比结果继续编辑。搜索时高亮匹配内容，编辑时可对照新旧值、编辑多行文本和逐项撤销。[存档发现](save-detection.md) · [编辑范围](save-editor-lite.md)
- **文件维护**　支持库内查重、随包 MTool 回收、Ren’Py AppData 手动清理、目录重命名、重新关联和批量路径迁移。目录改名中断后可从应用内重试恢复。[查重](library-duplicates.md) · [MTool 清理](import-mtool-cleanup.md) · [路径迁移](portable.md)
- **界面反馈**　窄窗口下保留游戏图标，空间不足时将多个标签合并显示为数量。详情页按窗口高度调整布局并标记未保存的标签页，短请求保持操作按钮稳定。导航、收藏和弹窗提供过渡效果。系统启用「减少动态效果」时减少界面动画。[界面说明](../README.md#界面反馈)

## 版本与开发

正式发布提供 Windows Portable ZIP 和 SHA-256 校验文件，独立 EXE 通过 GitHub Actions artifact 提供。升级时保留程序旁的完整 `data/`。[正式下载](https://github.com/Zhehao-w/butter-manager/releases) · [Portable 使用说明](portable.md)

版本历史集中记录在 [CHANGELOG](../CHANGELOG.md)。开发检查与发布流程见 [云端开发](cloud-development.md)，历次测试结果见 [验证记录](validation.md)。
