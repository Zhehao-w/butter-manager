# Ren’Py 的公共 MTool 启动

从 butter-manager 1.7.0 起，已识别为 Ren’Py 的游戏使用公共 MTool 启动时，可按游戏 EXE 位数自动选择专用 Loader。公共工具目录仍在侧边栏的「MTool」页设置。[MTool 支持的游戏引擎](https://mtool.app/?lang=en)

1. 打开游戏详情，确认引擎是「Ren’Py」，启动文件是游戏自身的 EXE。
2. 在「启动配置」选择「公共 MTool」，保留普通注入策略，将「游戏位数 / Loader」设为「自动识别（推荐）」。
3. 预览应显示 32 位的 `loaders/PythonHook.dll` 或 64 位的 `loaders/PythonHook64.dll`。保存资料后从游戏库启动。

详情里修改引擎时，Loader 预览和详情的临时启动会立即使用当前草稿。游戏库的快捷启动使用已保存的配置。

以前手选过 Loader 的记录继续使用所选 DLL。要切回按引擎和位数自动选择，改为「自动识别（推荐）」并保存。如果预览提示文件缺失，请检查当前公共 MTool 目录中的对应组件。

启动使用库中当前游戏的 EXE 和工作目录，以及公共 MTool 的配置。已有 Ren’Py 记录若已经选择公共 MTool 和自动 Loader，升级后会直接应用新规则。1.7.0 沿用数据库 schema 15。
