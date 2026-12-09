use crate::domain::{Error, Game, LaunchConfiguration, MToolLaunchPreview, Result, Settings};
use crate::paths::contained_file;
use std::path::Path;
use std::process::Command;

/// A one-time launch keeps the library identity and directory; it never saves the draft.
pub fn with_configuration(mut game: Game, config: LaunchConfiguration) -> Game {
    if let Some(engine) = config.engine {
        game.engine = engine;
    }
    if let Some(arguments) = config.launch_arguments {
        game.launch_arguments = arguments;
    }
    if let Some(strategy) = config.mtool_strategy {
        game.mtool_strategy = strategy;
    }
    game.main_executable = config.main_executable;
    game.working_directory = config.working_directory;
    game.launch_type = config.launch_type;
    game.external_player = config.external_player;
    game.mtool_target_exe = config.mtool_target_exe;
    game.mtool_loader = config.mtool_loader;
    game
}

pub fn direct_file(game: &Game) -> Result<std::path::PathBuf> {
    let executable = game
        .main_executable
        .as_deref()
        .ok_or_else(|| Error::Validation("请先配置启动文件".into()))?;
    crate::paths::launch_file(Path::new(&game.install_path), executable)
}

/// A direct EXE is the only launch mode that receives the user parameter field.
pub(crate) fn direct_command(game: &Game) -> Result<Command> {
    if game.launch_type != "DIRECT" {
        return Err(Error::Validation("启动参数仅用于直接启动 EXE".into()));
    }
    let file = direct_file(game)?;
    if !file
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err(Error::Validation("启动参数仅用于直接启动 EXE".into()));
    }
    let mut command = Command::new(file);
    command
        .args(crate::launch_arguments::parse(&game.launch_arguments)?)
        .current_dir(crate::paths::working_directory(
            Path::new(&game.install_path),
            &game.working_directory,
        )?);
    Ok(command)
}

fn launch_observed(
    game: &Game,
    settings: &Settings,
    running: &crate::runtime::RunningGames,
) -> Result<()> {
    if !cfg!(windows) {
        return Err(Error::Validation("游戏启动仅支持 Windows".into()));
    }
    let working =
        crate::paths::working_directory(Path::new(&game.install_path), &game.working_directory)?;
    match game.launch_type.as_str() {
        "DIRECT" => {
            let file = direct_file(game)?;
            if file
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("exe"))
            {
                let child = direct_command(game)?.spawn()?;
                running.observe(&game.id, crate::runtime::ProcessLease::from_child(child)?)?;
            } else if file
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("bat"))
            {
                // Rust's Windows Command handles the batch file path and disables cmd AutoRun.
                // The EXE argument field is never passed to the command interpreter.
                let mut command = Command::new(file);
                command.current_dir(working);
                spawn_game_tree(&game.id, &mut command, running, 0)?;
            } else {
                if file
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("qsp"))
                {
                    return Err(Error::Validation(
                        "QSP 游戏需要配置本地播放器，请在详情中选择 QSP / 外部播放器".into(),
                    ));
                }
                if let Some(process) = crate::association::open_file_tracked(&file, &working)? {
                    running.observe(&game.id, process)?;
                }
            }
            Ok(())
        }
        "EXTERNAL_PLAYER" => {
            let child = crate::external_player::command(game)?.spawn()?;
            running.observe(&game.id, crate::runtime::ProcessLease::from_child(child)?)?;
            Ok(())
        }
        "MTOOL" => {
            let (mut injector, mut runtime) = mtool_commands(game, settings)?;
            launch_mtool(
                &game.id,
                &mut injector,
                &mut runtime,
                running,
                game.mtool_strategy,
            )
            .map(|_| ())
        }
        _ => Err(Error::Validation(
            "CUSTOM_BAT 暂不支持；下载 BAT 不会被执行".into(),
        )),
    }
}

fn spawn_game_tree(
    id: &str,
    command: &mut Command,
    running: &crate::runtime::RunningGames,
    flags: u32,
) -> Result<std::process::Child> {
    #[cfg(windows)]
    {
        let (child, lease) = crate::runtime::ProcessLease::spawn_tree(command, flags)?;
        running.observe(id, lease)?;
        Ok(child)
    }
    #[cfg(not(windows))]
    {
        let _ = (id, command, running, flags);
        Err(Error::Validation("游戏启动仅支持 Windows".into()))
    }
}

fn launch_mtool(
    id: &str,
    injector: &mut Command,
    runtime: &mut Command,
    running: &crate::runtime::RunningGames,
    strategy: crate::domain::MToolStrategy,
) -> Result<std::process::Child> {
    let label = if strategy == crate::domain::MToolStrategy::Bakin {
        "BakinLauncher"
    } else {
        "injector"
    };
    // Observe the injector's tree before waiting: a failed launch can leave a live game.
    // The shared runtime is independent and must not keep this game's mutation guard active.
    let status = spawn_game_tree(id, injector, running, 0x0800_0000)?.wait()?;
    if !status.success() {
        return Err(Error::Validation(format!("{label} 退出状态：{status}")));
    }
    runtime.spawn().map_err(|error| {
        Error::Validation(format!(
            "{label} 已启动，但 MTool runtime 启动失败：{error}"
        ))
    })
}

fn mtool_commands(game: &Game, settings: &Settings) -> Result<(Command, Command)> {
    let (injector, target, loader, runtime) = mtool_files(game, settings)?;
    let working = mtool_working_directory(game)?;
    let mut inject_command = Command::new(injector);
    inject_command.arg(target).current_dir(&working);
    if let Some(loader) = loader {
        inject_command.arg(loader);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        inject_command.creation_flags(0x0800_0000);
    }
    let mut runtime_command = Command::new(runtime);
    runtime_command
        .arg(Path::new(&settings.mtool_root))
        .current_dir(Path::new(&settings.mtool_root));
    Ok((inject_command, runtime_command))
}

/// Launch first, then persist the successful request without holding a database lock during launch.
pub fn launch_with_runtime<T>(
    game: &Game,
    settings: &Settings,
    running: &crate::runtime::RunningGames,
    record: impl FnOnce() -> Result<T>,
) -> Result<T> {
    launch_observed(game, settings, running)?;
    record().map_err(|e| Error::Validation(format!("启动请求已发送，但运行记录保存失败：{e}")))
}

pub(crate) fn bakin_launcher_file(settings: &Settings) -> Result<std::path::PathBuf> {
    if settings.mtool_root.is_empty() {
        return Err(Error::Validation(
            "请先设置共享 MTool Root（BakinLauncher.exe）".into(),
        ));
    }
    contained_file(
        Path::new(&settings.mtool_root),
        "loaders/BakinLauncher.exe",
        "exe",
    )
    .map_err(|error| {
        Error::Validation(format!(
            "Bakin 专用启动器不可用，请检查公共 MTool 的 loaders/BakinLauncher.exe：{error}"
        ))
    })
}

fn mtool_files(
    game: &Game,
    settings: &Settings,
) -> Result<(
    std::path::PathBuf,
    std::path::PathBuf,
    Option<std::path::PathBuf>,
    std::path::PathBuf,
)> {
    if settings.mtool_root.is_empty() {
        return Err(Error::Validation("请先设置共享 MTool Root".into()));
    }
    let root = Path::new(&settings.mtool_root);
    let target = game
        .mtool_target_exe
        .as_deref()
        .or(game.main_executable.as_deref())
        .ok_or_else(|| Error::Validation("未配置 MTool target".into()))?;
    let target_file = contained_file(Path::new(&game.install_path), target, "exe")?;
    let (launcher, loader) = if game.mtool_strategy == crate::domain::MToolStrategy::Bakin {
        if crate::scanner::helper(
            target_file
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(""),
        ) {
            return Err(Error::Validation(
                "Bakin 需要游戏启动器，不能选择内部播放器或工具".into(),
            ));
        }
        let launcher = bakin_launcher_file(settings)?;
        (launcher, None)
    } else {
        let loader = resolve_loader(game, &target_file)?;
        let loader_file = contained_file(root, &loader, "dll").map_err(|error| {
            Error::Validation(format!("公共 MTool Loader {loader} 不可用：{error}"))
        })?;
        (
            contained_file(root, &settings.mtool_injector, "exe")?,
            Some(loader_file),
        )
    };
    Ok((
        launcher,
        target_file,
        loader,
        contained_file(root, &settings.mtool_runtime, "exe")?,
    ))
}

fn mtool_working_directory(game: &Game) -> Result<std::path::PathBuf> {
    crate::paths::working_directory(
        Path::new(&game.install_path),
        if game.mtool_strategy == crate::domain::MToolStrategy::Bakin {
            "."
        } else {
            &game.working_directory
        },
    )
}

fn resolve_loader(game: &Game, target: &Path) -> Result<String> {
    if let Some(loader) = &game.mtool_loader {
        return Ok(loader.clone());
    }
    match (
        game.engine.as_str(),
        crate::scanner::architecture(target).as_str(),
    ) {
        ("Ren'Py", "x86") => Ok("loaders/PythonHook.dll".into()),
        ("Ren'Py", "x64") => Ok("loaders/PythonHook64.dll".into()),
        (_, "x86") => Ok("loaders/mzHook32.dll".into()),
        (_, "x64") => Ok("loaders/mzHook.dll".into()),
        _ => Err(Error::Validation(
            "无法自动选择游戏的 Loader，请在详情中选择对应引擎和位数的 Loader".into(),
        )),
    }
}

pub fn preview_mtool(game: &Game, settings: &Settings) -> Result<MToolLaunchPreview> {
    let target = game
        .mtool_target_exe
        .as_deref()
        .or(game.main_executable.as_deref())
        .ok_or_else(|| Error::Validation("请选择游戏启动 EXE".into()))?;
    let file = contained_file(Path::new(&game.install_path), target, "exe")?;
    let (_, _, _, _) = mtool_files(game, settings)?;
    let loader = if game.mtool_strategy == crate::domain::MToolStrategy::Bakin {
        String::new()
    } else {
        resolve_loader(game, &file)?
    };
    let work = mtool_working_directory(game)?;
    Ok(MToolLaunchPreview {
        mtool_strategy: game.mtool_strategy,
        launcher: if game.mtool_strategy == crate::domain::MToolStrategy::Bakin {
            "loaders/BakinLauncher.exe".into()
        } else {
            settings.mtool_injector.clone()
        },
        shared_root: settings.mtool_root.clone(),
        target_exe: target.into(),
        architecture: crate::scanner::architecture(&file),
        loader,
        runtime: settings.mtool_runtime.clone(),
        working_directory: work.display().to_string(),
    })
}

pub fn debug_bat(game: &Game, settings: &Settings) -> Result<String> {
    let (injector, target, loader, runtime) = mtool_files(game, settings)?;
    fn quoted(path: &Path) -> Result<String> {
        let value = path
            .to_str()
            .ok_or_else(|| Error::Validation("路径编码不支持".into()))?
            .strip_prefix("\\\\?\\")
            .unwrap_or_else(|| path.to_str().unwrap());
        if value.chars().any(|c| {
            matches!(
                c,
                '"' | '%' | '!' | '^' | '&' | '|' | '<' | '>' | '\r' | '\n'
            )
        }) {
            return Err(Error::Validation(
                "路径含 BAT 特殊字符；请使用直接进程启动".into(),
            ));
        }
        Ok(format!("\"{value}\""))
    }
    let launcher_line = match loader {
        Some(loader) => format!(
            "{} {} {}",
            quoted(&injector)?,
            quoted(&target)?,
            quoted(&loader)?
        ),
        None => format!("{} {}", quoted(&injector)?, quoted(&target)?),
    };
    Ok(format!(
        "@chcp 65001\r\n@cd /d {}\r\n{launcher_line}\r\nstart \"\" /d {} {} {}\r\n",
        quoted(&mtool_working_directory(game)?)?,
        quoted(Path::new(&settings.mtool_root))?,
        quoted(&runtime)?,
        quoted(Path::new(&settings.mtool_root))?
    ))
}

pub fn open_folder(game: &Game) -> Result<()> {
    open_directory(Path::new(&game.install_path))
}

fn directory_path(path: &Path) -> Result<std::path::PathBuf> {
    let path = dunce::canonicalize(path)?;
    if !path.is_dir() {
        return Err(Error::Validation("目录不存在或不是文件夹".into()));
    }
    Ok(path)
}

pub fn open_directory(path: &Path) -> Result<()> {
    if !cfg!(windows) {
        return Err(Error::Validation("打开文件夹仅支持 Windows".into()));
    }
    let root = directory_path(path)?;
    Command::new("explorer.exe").arg(root).spawn()?;
    Ok(())
}

/// A configured save may be a directory or an individual save file.
/// Files are browsed through their containing directory, never executed.
pub fn save_folder(game: &Game, configured: &str) -> Result<std::path::PathBuf> {
    let path = crate::deletion::resolve_save(game, configured)?;
    if path.is_dir() {
        return Ok(path);
    }
    if path.is_file() {
        if let Some(parent) = path.parent() {
            return Ok(parent.to_owned());
        }
    }
    Err(Error::Validation(format!(
        "存档位置不存在：{}",
        path.display()
    )))
}

pub fn open_save_folder(game: &Game, configured: &str) -> Result<()> {
    let folder = save_folder(game, configured)?;
    if !cfg!(windows) {
        return Err(Error::Validation("打开文件夹仅支持 Windows".into()));
    }
    Command::new("explorer.exe").arg(folder).spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::Database, scanner::analyze_directory};
    #[test]
    fn direct_exe_process_receives_argument_vector_and_clearing_removes_it() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let source = root.join("fixture.rs");
        let executable = root.join("synthetic game.exe");
        std::fs::write(
            &source,
            r#"fn main() { println!("{:?}", std::env::args().skip(1).collect::<Vec<_>>()); }"#,
        )
        .unwrap();
        assert!(Command::new("rustc")
            .arg(&source)
            .arg("--crate-name")
            .arg("launch_args_fixture")
            .arg("-o")
            .arg(&executable)
            .status()
            .unwrap()
            .success());
        let mut game = crate::maintenance::tests::fixture_game(&root);
        game.main_executable = Some("synthetic game.exe".into());
        for (text, expected) in [
            (
                r#"-dx11 --profile "含空格 名称" "" & %PATH% a\"b"#,
                vec![
                    "-dx11",
                    "--profile",
                    "含空格 名称",
                    "",
                    "&",
                    "%PATH%",
                    "a\"b",
                ],
            ),
            ("-dx11", vec!["-dx11"]),
            ("", vec![]),
        ] {
            game.launch_arguments = text.into();
            let mut command = direct_command(&game).unwrap();
            assert_eq!(command.get_program(), executable.as_os_str());
            assert_eq!(command.get_current_dir(), Some(root.as_path()));
            let output = command.output().unwrap();
            assert!(output.status.success());
            assert_eq!(
                String::from_utf8(output.stdout).unwrap().trim(),
                format!("{expected:?}")
            );
        }
        game.launch_arguments = "\"unfinished".into();
        assert!(direct_command(&game).is_err());
        for mode in ["MTOOL", "EXTERNAL_PLAYER"] {
            game.launch_type = mode.into();
            assert!(direct_command(&game).is_err());
        }
        game.launch_type = "DIRECT".into();
        std::fs::write(root.join("game.html"), b"synthetic document").unwrap();
        game.main_executable = Some("game.html".into());
        assert!(direct_command(&game).is_err());
    }

    #[test]
    fn directory_browsing_accepts_only_existing_folders_without_modifying_contents() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("ゲーム 中文 spaces");
        std::fs::create_dir(&folder).unwrap();
        let file = folder.join("fixture.exe");
        std::fs::write(&file, b"never executed").unwrap();
        assert_eq!(
            directory_path(&folder).unwrap(),
            dunce::canonicalize(&folder).unwrap()
        );
        assert!(directory_path(&file).is_err());
        assert!(directory_path(&temp.path().join("missing")).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"never executed");
    }
    #[cfg(windows)]
    #[test]
    fn launches_selected_batch_from_configured_directory_without_exe_arguments() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let working = root.join("工作 目录");
        std::fs::create_dir(&working).unwrap();
        let batch = "游戏 & [1].BAT";
        let marker = working.join("launched.txt");
        std::fs::write(
            root.join(batch),
            b"@echo off\r\nif not \"%~1\"==\"\" exit /b 1\r\n>launched.txt echo launched\r\n",
        )
        .unwrap();
        let mut game = crate::maintenance::tests::fixture_game(root);
        game.main_executable = Some(batch.into());
        game.working_directory = "工作 目录".into();
        game.launch_arguments = "-dx11".into();
        let running = crate::runtime::RunningGames::default();
        launch_with_runtime(&game, &Settings::default(), &running, || Ok(())).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline
            && !std::fs::read_to_string(&marker).is_ok_and(|value| value.trim() == "launched")
        {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(std::fs::read_to_string(marker).unwrap().trim(), "launched");
    }
    #[cfg(windows)]
    #[test]
    fn mtool_tracks_game_tree_but_not_shared_runtime_including_partial_launch_failures() {
        use std::process::Stdio;
        for mode in [
            "runtime",
            "descendants",
            "bakin_descendants",
            "bakin_failure",
            "runtime_failure",
            "injector_failure",
        ] {
            let temp = tempfile::tempdir().unwrap();
            let root = dunce::canonicalize(temp.path()).unwrap();
            let game_root = root.join("game");
            let shared_root = root.join("shared MTool");
            std::fs::create_dir_all(&game_root).unwrap();
            std::fs::create_dir_all(&shared_root).unwrap();
            let mut game = crate::maintenance::tests::fixture_game(&game_root);
            if mode.starts_with("bakin_") {
                game.mtool_strategy = crate::domain::MToolStrategy::Bakin;
            }
            let game_signal = root.join("game-running");
            let runtime_signal = root.join("runtime-running");
            for signal in [&game_signal, &runtime_signal] {
                std::fs::write(signal, b"fixture").unwrap();
            }
            // Tiny cmd fixtures avoid PowerShell's slow first startup on cold CI runners.
            // These isolated scripts are test processes, never downloaded game launchers.
            for (directory, script, signal) in [
                (&game_root, "game-loop.cmd", &game_signal),
                (&shared_root, "runtime-loop.cmd", &runtime_signal),
            ] {
                std::fs::write(directory.join(script), format!("@echo off\r\n:wait\r\nif not exist \"{}\" exit /b 0\r\nping.exe -n 2 127.0.0.1 >nul 2>&1\r\ngoto wait\r\n", signal.display())).unwrap();
            }
            let mut injector = Command::new(std::env::var_os("ComSpec").unwrap());
            let script = if mode == "runtime" {
                "exit /b 0".into()
            } else {
                format!(
                    "start \"\" /b \"%ComSpec%\" /d /q /c game-loop.cmd\r\nexit /b {}",
                    if mode == "injector_failure" || mode == "bakin_failure" {
                        7
                    } else {
                        0
                    }
                )
            };
            std::fs::write(game_root.join("injector.cmd"), script).unwrap();
            injector
                .args(["/d", "/q", "/c", "injector.cmd"])
                .current_dir(&game_root)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let mut runtime = if mode == "runtime_failure" {
                Command::new(shared_root.join("missing-runtime.exe"))
            } else {
                Command::new(std::env::var_os("ComSpec").unwrap())
            };
            runtime
                .args(["/d", "/q", "/c", "runtime-loop.cmd"])
                .current_dir(&shared_root)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let running = crate::runtime::RunningGames::default();
            let result = launch_mtool(
                &game.id,
                &mut injector,
                &mut runtime,
                &running,
                game.mtool_strategy,
            );
            assert_eq!(result.is_err(), mode.ends_with("failure"), "{mode}");
            let mut runtime_child = match result {
                Ok(child) => Some(child),
                Err(error) => {
                    if mode == "bakin_failure" {
                        assert!(error.to_string().contains("BakinLauncher"));
                    }
                    None
                }
            };
            if mode != "runtime" {
                assert!(running.ensure_tracked_idle(&game).is_err(), "{mode}");
                assert!(running.ensure_idle(&game).is_err(), "{mode}");
            }
            let mut other = game.clone();
            other.id = "another-game".into();
            running.ensure_tracked_idle(&other).unwrap();
            std::fs::remove_file(&game_signal).unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while running.ensure_tracked_idle(&game).is_err() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "{mode}: fixture process did not exit"
                );
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            // File operations are allowed after the game exits, while the shared runtime lives.
            running.ensure_idle(&game).unwrap();
            if let Some(child) = runtime_child.as_mut() {
                assert!(child.try_wait().unwrap().is_none(), "{mode}");
                let renamed = root.join("renamed game");
                std::fs::rename(&game_root, &renamed).unwrap();
                std::fs::rename(&renamed, &game_root).unwrap();
            }
            std::fs::remove_file(&runtime_signal).unwrap();
            if let Some(mut child) = runtime_child {
                assert!(child.wait().unwrap().success(), "{mode}");
            }
        }
    }
    #[test]
    fn one_time_configuration_uses_draft_paths_but_records_only_the_saved_game() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let game_root = root.join("game");
        let tools = root.join("shared");
        std::fs::create_dir_all(game_root.join("新版")).unwrap();
        std::fs::create_dir_all(tools.join("loaders")).unwrap();
        for file in [
            game_root.join("old.exe"),
            game_root.join("新版/new.exe"),
            game_root.join("新版/player.exe"),
            game_root.join("新版/story.qsp"),
            tools.join("loaders/inject.exe"),
            tools.join("loaders/custom.dll"),
            tools.join("MTool.exe"),
        ] {
            std::fs::write(file, b"fixture-not-executed").unwrap();
        }
        let mut db = Database::open(&root.join("test.db")).unwrap();
        let id = db
            .register(&[analyze_directory(&game_root).unwrap()])
            .unwrap()
            .remove(0);
        let saved = db.game(&id).unwrap();
        let settings = Settings {
            mtool_root: tools.display().to_string(),
            mtool_injector: "loaders/inject.exe".into(),
            mtool_runtime: "MTool.exe".into(),
            ..Settings::default()
        };
        for mode in ["DIRECT", "MTOOL", "EXTERNAL_PLAYER"] {
            let draft = with_configuration(
                saved.clone(),
                LaunchConfiguration {
                    engine: Some("Ren'Py".into()),
                    mtool_strategy: None,
                    launch_type: mode.into(),
                    main_executable: Some(
                        if mode == "EXTERNAL_PLAYER" {
                            "新版/player.exe"
                        } else {
                            "新版/new.exe"
                        }
                        .into(),
                    ),
                    working_directory: "新版".into(),
                    mtool_target_exe: Some("新版/new.exe".into()),
                    mtool_loader: Some("loaders/custom.dll".into()),
                    launch_arguments: Some("-dx11".into()),
                    external_player: Some(crate::domain::ExternalPlayer {
                        player_type: "QSP".into(),
                        scope: "GAME_LOCAL".into(),
                        game_file: Some("新版/story.qsp".into()),
                    }),
                },
            );
            assert_eq!(draft.id, saved.id);
            assert_eq!(draft.engine, "Ren'Py");
            assert_eq!(draft.install_path, saved.install_path);
            assert_eq!(draft.display_title, saved.display_title);
            assert_eq!(draft.aliases, saved.aliases);
            assert_eq!(draft.save_paths, saved.save_paths);
            match mode {
                "DIRECT" => {
                    assert_eq!(direct_file(&draft).unwrap(), game_root.join("新版/new.exe"));
                    assert_eq!(
                        crate::paths::working_directory(&game_root, &draft.working_directory)
                            .unwrap(),
                        game_root.join("新版")
                    );
                }
                "MTOOL" => {
                    let (injector, _) = mtool_commands(&draft, &settings).unwrap();
                    assert!(!injector.get_args().any(|arg| arg == "-dx11"));
                    assert_eq!(
                        injector.get_args().collect::<Vec<_>>(),
                        vec![
                            game_root.join("新版").join("new.exe").as_os_str(),
                            tools.join("loaders").join("custom.dll").as_os_str()
                        ]
                    );
                    assert_eq!(
                        injector.get_current_dir(),
                        Some(game_root.join("新版").as_path())
                    );
                    let mut invalid = draft.clone();
                    invalid.mtool_loader = Some("../escape.dll".into());
                    assert!(mtool_commands(&invalid, &settings).is_err());
                }
                _ => {
                    let command = crate::external_player::command(&draft).unwrap();
                    assert!(!command.get_args().any(|arg| arg == "-dx11"));
                    assert_eq!(
                        command.get_program(),
                        game_root.join("新版").join("player.exe").as_os_str()
                    );
                    assert_eq!(
                        command.get_args().collect::<Vec<_>>(),
                        vec![game_root.join("新版").join("story.qsp").as_os_str()]
                    );
                    assert_eq!(
                        command.get_current_dir(),
                        Some(game_root.join("新版").as_path())
                    );
                }
            }
            let mut invalid = draft.clone();
            invalid.main_executable = Some("../escape.exe".into());
            assert!(direct_file(&invalid).is_err());
            assert!(crate::paths::working_directory(&game_root, "../shared").is_err());
            // The same history callback used after a successful launch returns persisted config.
            let recorded = db.record_launch(&draft.id).unwrap();
            assert_eq!(recorded.engine, saved.engine);
            assert_eq!(recorded.main_executable, saved.main_executable);
            assert_eq!(recorded.working_directory, saved.working_directory);
            assert_eq!(recorded.launch_type, saved.launch_type);
            assert_eq!(recorded.external_player, saved.external_player);
            assert_eq!(recorded.mtool_target_exe, saved.mtool_target_exe);
            assert_eq!(recorded.mtool_loader, saved.mtool_loader);
            assert!(recorded.last_launched_at.is_some());
        }
        assert_eq!(db.launch_history(&id).unwrap().len(), 3);
    }
    #[test]
    fn save_browsing_resolves_game_relative_unicode_directories_and_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("ゲーム 中文 with spaces");
        let save = root.join("www/save");
        std::fs::create_dir_all(&save).unwrap();
        std::fs::write(save.join("存档.rpgsave"), b"fixture").unwrap();
        let game = crate::maintenance::tests::fixture_game(&root);
        let expected = dunce::canonicalize(&save).unwrap();
        for path in [
            "<GAME>/www/save",
            "www\\save",
            "<GAME>/www/save/存档.rpgsave",
        ] {
            assert_eq!(save_folder(&game, path).unwrap(), expected);
        }
        assert_eq!(
            save_folder(&game, save.to_str().unwrap()).unwrap(),
            expected
        );
        assert!(save_folder(&game, "<GAME>/missing").is_err());
        assert!(save_folder(&game, "<GAME>/../escape").is_err());
        assert!(save_folder(&game, "").is_err());
    }
    fn write_pe(path: &Path, machine: u16) {
        let mut bytes = vec![0u8; 134];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60..64].copy_from_slice(&128u32.to_le_bytes());
        bytes[128..132].copy_from_slice(b"PE\0\0");
        bytes[132..134].copy_from_slice(&machine.to_le_bytes());
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn automatic_loader_and_commands_follow_engine_and_architecture_and_only_use_shared_tools() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let tool = root.join("shared tools");
        let game_dir = root.join("游戏 & spaces");
        std::fs::create_dir_all(tool.join("loaders")).unwrap();
        std::fs::create_dir_all(game_dir.join("Tool/loaders")).unwrap();
        for path in [
            tool.join("loaders/inject.exe"),
            tool.join("loaders/mzHook32.dll"),
            tool.join("loaders/mzHook.dll"),
            tool.join("loaders/PythonHook.dll"),
            tool.join("loaders/PythonHook64.dll"),
            tool.join("MTool.exe"),
            game_dir.join("Tool/loaders/mzHook32.dll"),
        ] {
            std::fs::write(path, b"fixture-not-executed").unwrap();
        }
        let settings = Settings {
            mtool_root: tool.display().to_string(),
            mtool_injector: "loaders/inject.exe".into(),
            mtool_runtime: "MTool.exe".into(),
            ..Settings::default()
        };
        let mut game = crate::maintenance::tests::fixture_game(&game_dir);
        game.launch_type = "MTOOL".into();
        game.main_executable = Some("任意游戏.exe".into());
        for (engine, machine, expected, arch) in [
            ("RPG Maker MZ", 0x14c, "loaders/mzHook32.dll", "x86"),
            ("RPG Maker MZ", 0x8664, "loaders/mzHook.dll", "x64"),
            ("Ren'Py", 0x14c, "loaders/PythonHook.dll", "x86"),
            ("Ren'Py", 0x8664, "loaders/PythonHook64.dll", "x64"),
        ] {
            game.engine = engine.into();
            write_pe(&game_dir.join("任意游戏.exe"), machine);
            let preview = preview_mtool(&game, &settings).unwrap();
            assert_eq!(preview.loader, expected);
            assert_eq!(preview.architecture, arch);
            let (inject, runtime) = mtool_commands(&game, &settings).unwrap();
            assert_eq!(
                inject.get_program(),
                tool.join("loaders").join("inject.exe").as_os_str()
            );
            assert_eq!(
                inject.get_args().collect::<Vec<_>>(),
                vec![
                    game_dir.join("任意游戏.exe").as_os_str(),
                    expected
                        .split('/')
                        .fold(tool.clone(), |path, part| path.join(part))
                        .as_os_str()
                ]
            );
            assert_eq!(inject.get_current_dir(), Some(game_dir.as_path()));
            assert_eq!(runtime.get_program(), tool.join("MTool.exe").as_os_str());
            assert_eq!(
                runtime.get_args().collect::<Vec<_>>(),
                vec![tool.as_os_str()]
            );
            assert_eq!(runtime.get_current_dir(), Some(tool.as_path()));
        }
        std::fs::remove_file(tool.join("loaders/PythonHook64.dll")).unwrap();
        assert!(preview_mtool(&game, &settings)
            .unwrap_err()
            .to_string()
            .contains("PythonHook64.dll"));
        assert!(mtool_commands(&game, &settings).is_err());
        write_pe(&game_dir.join("任意游戏.exe"), 0xaa64);
        assert!(preview_mtool(&game, &settings).is_err());
        game.mtool_loader = Some("loaders/mzHook32.dll".into());
        assert!(preview_mtool(&game, &settings).is_ok());
        std::fs::remove_file(tool.join("loaders/mzHook32.dll")).unwrap();
        assert!(preview_mtool(&game, &settings).is_err());
        // A bundled loader cannot substitute for a missing shared loader.
        assert!(game_dir.join("Tool/loaders/mzHook32.dll").exists());
    }
    #[test]
    fn bakin_uses_only_shared_dedicated_launcher_and_current_target_without_injection() {
        use crate::domain::MToolStrategy;
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let tool = root.join("shared tools");
        let directory = root.join("ゲーム spaces");
        std::fs::create_dir_all(tool.join("loaders")).unwrap();
        std::fs::create_dir_all(directory.join("data")).unwrap();
        for file in [
            tool.join("loaders/BakinLauncher.exe"),
            tool.join("MTool.exe"),
            directory.join("みゆつれ.exe"),
            directory.join("data/bakinplayer.exe"),
        ] {
            std::fs::write(file, b"synthetic-not-executed").unwrap();
        }
        let settings = Settings {
            mtool_root: tool.display().to_string(),
            mtool_injector: "missing-global-injector.exe".into(),
            mtool_runtime: "MTool.exe".into(),
            ..Settings::default()
        };
        let mut game = crate::maintenance::tests::fixture_game(&directory);
        game.launch_type = "MTOOL".into();
        game.main_executable = Some("みゆつれ.exe".into());
        game.mtool_strategy = MToolStrategy::Bakin;
        game.mtool_loader = Some("missing-ordinary-loader.dll".into());
        game.launch_arguments = "-dx11".into(); // Direct EXE arguments never reach either MTool process.
        game.working_directory = "data".into();
        let saved = game.clone();
        let mut configuration = crate::domain::LaunchConfiguration {
            engine: None,
            launch_type: game.launch_type.clone(),
            main_executable: game.main_executable.clone(),
            working_directory: game.working_directory.clone(),
            external_player: None,
            mtool_target_exe: None,
            mtool_loader: game.mtool_loader.clone(),
            launch_arguments: None,
            mtool_strategy: None,
        };
        assert_eq!(
            with_configuration(game.clone(), configuration.clone()).mtool_strategy,
            MToolStrategy::Bakin
        );
        configuration.mtool_strategy = Some(MToolStrategy::Inject);
        assert!(
            mtool_commands(&with_configuration(game.clone(), configuration), &settings).is_err()
        );
        let (launch, runtime) = mtool_commands(&game, &settings).unwrap();
        assert_eq!(
            launch.get_program(),
            tool.join("loaders").join("BakinLauncher.exe").as_os_str()
        );
        assert_eq!(
            launch.get_args().collect::<Vec<_>>(),
            vec![directory.join("みゆつれ.exe").as_os_str()]
        );
        assert_eq!(launch.get_current_dir(), Some(directory.as_path()));
        assert_eq!(runtime.get_program(), tool.join("MTool.exe").as_os_str());
        assert_eq!(
            runtime.get_args().collect::<Vec<_>>(),
            vec![tool.as_os_str()]
        );
        assert_eq!(runtime.get_current_dir(), Some(tool.as_path()));
        let preview = preview_mtool(&game, &settings).unwrap();
        assert_eq!(preview.mtool_strategy, MToolStrategy::Bakin);
        assert_eq!(preview.launcher, "loaders/BakinLauncher.exe");
        assert!(preview.loader.is_empty());
        let debug = debug_bat(&game, &settings).unwrap();
        assert!(debug.contains("BakinLauncher.exe"));
        assert!(debug.contains(&format!(r#"start "" /d "{}" "#, tool.display())));
        assert!(debug.contains("みゆつれ.exe"));
        assert!(!debug.contains("injector"));
        assert!(!debug.contains("mzHook"));
        assert!(!debug.contains("missing-ordinary-loader"));
        assert!(!debug.contains("-dx11"));
        assert_eq!(
            serde_json::to_value(game.clone()).unwrap(),
            serde_json::to_value(saved).unwrap()
        );
        game.main_executable = Some("data/bakinplayer.exe".into());
        assert!(mtool_commands(&game, &settings)
            .unwrap_err()
            .to_string()
            .contains("内部播放器"));
        game.main_executable = Some("../outside.exe".into());
        assert!(mtool_commands(&game, &settings).is_err());
        game.main_executable = Some("みゆつれ.exe".into());
        std::fs::remove_file(tool.join("loaders/BakinLauncher.exe")).unwrap();
        assert!(mtool_commands(&game, &settings)
            .unwrap_err()
            .to_string()
            .contains("BakinLauncher.exe"));
        assert!(debug_bat(&game, &settings).is_err());
    }

    #[test]
    fn failed_launch_does_not_record_a_run() {
        let root = tempfile::tempdir().unwrap();
        let mut db = crate::db::Database::open(&root.path().join("library.db")).unwrap();
        let id = db
            .register(&[crate::scanner::analyze_directory(root.path()).unwrap()])
            .unwrap()
            .remove(0);
        let game = with_configuration(
            db.game(&id).unwrap(),
            LaunchConfiguration {
                engine: None,
                mtool_strategy: None,
                launch_type: "DIRECT".into(),
                main_executable: Some("missing.exe".into()),
                working_directory: ".".into(),
                external_player: None,
                mtool_target_exe: None,
                mtool_loader: None,
                launch_arguments: Some("-dx11".into()),
            },
        );
        assert!(launch_with_runtime(
            &game,
            &db.settings().unwrap(),
            &crate::runtime::RunningGames::default(),
            || db.record_launch(&id)
        )
        .is_err());
        assert!(db.game(&id).unwrap().last_launched_at.is_none());
        assert!(db.launch_history(&id).unwrap().is_empty());
    }
    #[test]
    fn validates_every_mtool_file_before_launch_and_produces_debug_text() {
        let root = tempfile::tempdir().unwrap();
        let tool = root.path().join("shared tool");
        let game_dir = root.path().join("游戏");
        std::fs::create_dir_all(tool.join("loaders")).unwrap();
        std::fs::create_dir(&game_dir).unwrap();
        for path in [
            tool.join("loaders/inject.exe"),
            tool.join("loaders/mzHook32.dll"),
            tool.join("nw.exe"),
            game_dir.join("任意名.exe"),
        ] {
            std::fs::write(path, b"fixture").unwrap();
        }
        let mut db = Database::open(&root.path().join("test.db")).unwrap();
        let id = db
            .register(&[analyze_directory(&game_dir).unwrap()])
            .unwrap()
            .remove(0);
        let mut game = db.game(&id).unwrap();
        let settings = Settings {
            game_root: String::new(),
            mtool_root: tool.to_str().unwrap().into(),
            mtool_injector: "loaders/inject.exe".into(),
            mtool_runtime: "nw.exe".into(),
            scan_workers: 2,
        };
        assert!(debug_bat(&game, &settings).is_err());
        game.mtool_target_exe = Some("任意名.exe".into());
        game.mtool_loader = Some("loaders/mzHook32.dll".into());
        let text = debug_bat(&game, &settings).unwrap();
        assert!(text.contains("任意名.exe"));
        assert!(text.contains("mzHook32.dll"));
        game.mtool_target_exe = Some("../else.exe".into());
        assert!(debug_bat(&game, &settings).is_err());
    }
}
