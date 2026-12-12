use crate::domain::{BatAnalysis, Error, ExeCandidate, Result, ScanCandidate, ScanReport};
use crate::paths::{executable_directory, path_text};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::path::PathBuf;
use std::time::{Duration, Instant, UNIX_EPOCH};

const MAX_ENTRIES: usize = 20_000;
const MAX_BAT_BYTES: u64 = 256 * 1024;

pub fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

pub(crate) fn helper(name: &str) -> bool {
    let name = name.to_lowercase();
    let stem = Path::new(&name)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy();
    // Exact tool stems only: a game title containing "config" is still selectable.
    [
        "bakinplayer",
        "bakinlauncher",
        "keyconfig",
        "key_config",
        "config",
        "configuration",
        "settings",
        "setting",
        "option",
        "options",
        "configure",
        "configtool",
        "キー設定",
        "環境設定",
        "按键设置",
        "键位设置",
    ]
    .contains(&stem.as_ref())
        || [
            "unitycrashhandler",
            "unins0",
            "vc_redist",
            "vcredist",
            "dxsetup",
            "crashreport",
            "crashhandler",
            "crashpad",
            "easyanticheat",
        ]
        .iter()
        .any(|prefix| stem.starts_with(prefix))
        || stem.split(|c: char| !c.is_alphanumeric()).any(|part| {
            matches!(
                part,
                "unins"
                    | "uninstall"
                    | "uninstaller"
                    | "setup"
                    | "install"
                    | "installer"
                    | "update"
                    | "updater"
                    | "patcher"
                    | "anticheat"
                    | "inject"
                    | "mtool"
                    | "helper"
            )
        })
        || stem == "crash"
}

pub(crate) fn excluded_name(name: &str) -> bool {
    name.starts_with('.')
        || ["$recycle.bin", "system volume information"].contains(&name.to_lowercase().as_str())
}

pub(crate) fn hidden_or_system(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & (0x2 | 0x4) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}
pub(crate) fn resource_directory(name: &str) -> bool {
    name.ends_with("_data")
        || crate::save_detection::save_name(name)
        || [
            "tool",
            "save",
            "saves",
            "node_modules",
            "redist",
            "_commonredist",
            "data",
            "www",
            "js",
            "img",
            "audio",
            "video",
            "images",
            "sounds",
            "movies",
            "assets",
            "textures",
            "content",
            "fonts",
            "locales",
            "renpy",
            "system",
            "resources",
            "tyrano",
        ]
        .contains(&name)
}

#[cfg(test)]
pub(crate) fn write_pe(path: &Path, machine: u16) {
    let mut bytes = vec![0u8; 70];
    bytes[..2].copy_from_slice(b"MZ");
    bytes[60..64].copy_from_slice(&64u32.to_le_bytes());
    bytes[64..68].copy_from_slice(b"PE\0\0");
    bytes[68..70].copy_from_slice(&machine.to_le_bytes());
    fs::write(path, bytes).unwrap();
}

pub fn architecture(path: &Path) -> String {
    fn read_machine(path: &Path) -> std::io::Result<u16> {
        let mut file = fs::File::open(path)?;
        let mut dos = [0u8; 64];
        file.read_exact(&mut dos)?;
        if &dos[0..2] != b"MZ" {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        let offset = u32::from_le_bytes(dos[60..64].try_into().unwrap());
        file.seek(SeekFrom::Start(u64::from(offset)))?;
        let mut pe = [0u8; 6];
        file.read_exact(&mut pe)?;
        if &pe[0..4] != b"PE\0\0" {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok(u16::from_le_bytes([pe[4], pe[5]]))
    }
    match read_machine(path) {
        Ok(0x14c) => "x86",
        Ok(0x8664) => "x64",
        Ok(0xaa64) => "arm64",
        _ => "Unknown",
    }
    .into()
}

pub(crate) fn analyze_bat(path: &Path, relative: String) -> BatAnalysis {
    let result = (|| -> std::result::Result<String, String> {
        let metadata = fs::metadata(path).map_err(|e| e.to_string())?;
        if metadata.len() > MAX_BAT_BYTES {
            return Err("BAT 超过 256 KiB，不自动解析".into());
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .map_err(|e| e.to_string())?
            .take(MAX_BAT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() as u64 > MAX_BAT_BYTES {
            return Err("BAT 超过读取上限".into());
        }
        if bytes.starts_with(&[0xff, 0xfe]) {
            if bytes.len() % 2 != 0 {
                return Err("损坏的 UTF-16 BAT".into());
            }
            let words: Vec<u16> = bytes[2..]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| u16::from_le_bytes([b[0], b[1]]))
                .collect();
            return String::from_utf16(&words).map_err(|e| e.to_string());
        }
        String::from_utf8(bytes)
            .map_err(|_| "BAT 非 UTF-8 / UTF-16 LE；编码不确定，需人工检查".into())
    })();
    match result {
        Ok(content) => {
            crate::mtool::parse_bat_in(&relative, &content, path.parent().unwrap_or(Path::new(".")))
        }
        Err(reason) => BatAnalysis {
            path: relative,
            status: "unsupported".into(),
            recipe: None,
            messages: vec![reason],
        },
    }
}

pub fn pending_candidate(path: &Path) -> Result<ScanCandidate> {
    Ok(ScanCandidate {
        recommended_launch: None,
        review_launch: false,
        save_hints: vec![],
        install_path: path_text(path)?,
        import_source_id: None,
        directory_modified_ms: fs::symlink_metadata(path)
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis()),
        suggested_title: path
            .file_name()
            .and_then(|p| p.to_str())
            .unwrap_or("Unknown")
            .into(),
        engine: "Unknown".into(),
        save_paths: vec![],
        qsp: None,
        executables: vec![],
        bats: vec![],
        bundled_tool: false,
        bundled_mtool: vec![],
        mtool_detected: false,
        external_mtool_translation: false,
        warnings: vec![],
        registered_id: None,
        suggested_version: "Unknown".into(),
        version_source: "unknown".into(),
        working_directory: ".".into(),
        status: "pending".into(),
        entries_scanned: 0,
        elapsed_ms: 0,
    })
}

pub fn discover_root(
    path: &Path,
    stop: &dyn Fn() -> bool,
    publish: &mut dyn FnMut(&Path),
) -> Result<(Vec<PathBuf>, Vec<String>)> {
    let root = dunce::canonicalize(path)?;
    let mut directories = vec![];
    let mut warnings = vec![];
    for (index, entry) in fs::read_dir(root)?.enumerate() {
        if stop() {
            break;
        }
        if index >= MAX_ENTRIES || directories.len() >= 5000 {
            warnings.push("达到目录发现上限，部分目录尚未扫描".into());
            break;
        }
        let entry = match entry {
            Ok(v) => v,
            Err(e) => {
                if warnings.len() < 20 {
                    warnings.push(e.to_string());
                }
                continue;
            }
        };
        if excluded_name(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let metadata = match fs::symlink_metadata(entry.path()) {
            Ok(v) => v,
            Err(e) => {
                if warnings.len() < 20 {
                    warnings.push(e.to_string());
                }
                continue;
            }
        };
        if stop() {
            break;
        }
        if metadata.is_dir()
            && !is_link(&metadata)
            && !hidden_or_system(&metadata)
            && !entry.file_name().eq_ignore_ascii_case("Tool")
            && !entry
                .file_name()
                .to_string_lossy()
                .starts_with(".butter-import-")
            && !entry.file_name().to_string_lossy().starts_with(".bm-")
        {
            let path = entry.path();
            publish(&path);
            directories.push(path);
        }
    }
    Ok((directories, warnings))
}

pub fn analyze_controlled(
    path: &Path,
    deep: bool,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&Path),
) -> Result<ScanCandidate> {
    analyze_inner(path, deep, ScanMode::Install, None, stop, progress)
        .map(|(candidate, _)| candidate)
}

pub fn analyze_selected_controlled(
    path: &Path,
    executable: Option<&str>,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&Path),
) -> Result<ScanCandidate> {
    analyze_inner(path, false, ScanMode::Install, executable, stop, progress)
        .map(|(candidate, _)| candidate)
}

/// Inspect only the explicitly selected program's own directory.
pub fn selected_engine(root: &Path, relative: &str) -> Result<String> {
    let file = crate::paths::launch_file(root, relative)?;
    let base = file
        .parent()
        .ok_or_else(|| Error::Validation("无效启动目录".into()))?;
    let name = file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    let names = fs::read_dir(base)?
        .take(2000)
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_lowercase())
        .collect();
    let mut evidence = crate::engine_detection::for_executable(
        base,
        &names,
        name,
        crate::engine_detection::quick(base, &names),
    );
    if evidence.engines.is_empty() && name.to_ascii_lowercase().ends_with(".exe") {
        crate::engine_detection::detailed(base, name, &names, &mut evidence, &|| false);
    }
    Ok(evidence.engine())
}

fn is_patch_for_player(file: &str, player: &str) -> bool {
    let file = file.replace('\\', "/").to_lowercase();
    let player = player.replace('\\', "/").to_lowercase();
    let Some((file, player)) = file.strip_suffix(".exe").zip(player.strip_suffix(".exe")) else {
        return false;
    };
    let separator = |c: char| c.is_whitespace() || "-_.()[]".contains(c);
    file.strip_prefix(player).is_some_and(|suffix| {
        !suffix.contains('/')
            && suffix.starts_with(separator)
            && suffix.rsplit(separator).find(|word| !word.is_empty()) == Some("patch")
    })
}

fn root_exe(file: &str) -> bool {
    !file.contains(['\\', '/'])
        && Path::new(file)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
}

/// Recheck an existing game's saved launcher instead of trusting a moved/misidentified path.
pub fn analyze_game_controlled(
    game: &crate::domain::Game,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&Path),
) -> Result<ScanCandidate> {
    let root = Path::new(&game.install_path);
    let saved = game.game_executable();
    let preferred = saved.filter(|value| {
        crate::paths::launch_file(root, value).is_ok()
            && !helper(value.replace('\\', "/").rsplit('/').next().unwrap_or(value))
    });
    let (mut candidate, selected) =
        analyze_inner(root, false, ScanMode::GameDetail, preferred, stop, progress)?;
    if saved.is_some() && selected.is_none() {
        candidate.warnings.push(
            if preferred.is_some() {
                "原启动文件与检测到的游戏入口不匹配，已重新推荐启动文件"
            } else {
                "原启动文件不存在或属于配置工具，已重新寻找游戏启动文件"
            }
            .into(),
        );
    }
    let preferred = selected;
    if let Some(index) = preferred.and_then(|file| {
        candidate.executables.iter().position(|exe| {
            exe.relative_path
                .replace('\\', "/")
                .eq_ignore_ascii_case(&file.replace('\\', "/"))
        })
    }) {
        let selected = candidate.executables.remove(index);
        candidate.executables.insert(0, selected);
    }
    if candidate.qsp.is_none() && candidate.status == "ready" {
        let ambiguous = preferred.is_none()
            && candidate.engine == "Unknown"
            && candidate.executables.len() > 1
            && candidate.executables[0].score == candidate.executables[1].score;
        let mut executable = if let Some(file) = preferred {
            Some(file.to_owned())
        } else if ambiguous {
            None
        } else {
            candidate
                .executables
                .first()
                .map(|exe| exe.relative_path.clone())
        };
        let mut working = candidate.working_directory.clone();
        let mut loader = None;
        if preferred.is_some() {
            if crate::paths::working_directory(root, &game.working_directory).is_ok() {
                working.clone_from(&game.working_directory);
            }
            if game.launch_type == "MTOOL" {
                loader.clone_from(&game.mtool_loader);
            }
        }
        let mut strategy =
            crate::domain::MToolStrategy::from_evidence(&candidate, executable.as_deref())
                .unwrap_or(game.mtool_strategy);
        let mut fallback = false;
        if executable.is_none() {
            let usable: Vec<_> = candidate
                .bats
                .iter()
                .filter_map(|bat| {
                    let recipe = bat.recipe.as_ref()?;
                    let file =
                        crate::paths::contained_file(root, &recipe.target_exe, "exe").ok()?;
                    if helper(file.file_name()?.to_str()?) {
                        return None;
                    }
                    Some((bat, recipe, file))
                })
                .collect();
            let unique: std::collections::HashSet<_> = usable
                .iter()
                .map(|(_, recipe, _)| {
                    (
                        recipe.target_exe.replace('\\', "/").to_lowercase(),
                        recipe.loader.to_lowercase(),
                        recipe.mtool_strategy,
                    )
                })
                .collect();
            if unique.len() == 1 {
                let (bat, recipe, file) = &usable[0];
                executable = Some(recipe.target_exe.clone());
                working = executable_directory(Some(&bat.path))?;
                strategy = recipe.mtool_strategy;
                if strategy == crate::domain::MToolStrategy::Inject
                    && architecture(file) == "Unknown"
                {
                    loader = Some(recipe.loader.clone());
                }
                fallback = true;
                candidate.warnings.push("未能确定唯一游戏启动文件，已回退到 BAT 中经路径验证的 MTool 配置；请检查后保存".into());
            }
        }
        if let Some(exe) = executable {
            let mtool = exe.to_ascii_lowercase().ends_with(".exe")
                && (fallback
                    || candidate.mtool_detected
                    || candidate.bats.iter().any(|bat| bat.recipe.is_some())
                    || game.launch_type == "MTOOL");
            candidate.recommended_launch = Some(crate::domain::LaunchConfiguration {
                engine: None,
                mtool_strategy: Some(strategy),
                main_executable: Some(exe.clone()),
                working_directory: working,
                launch_type: if mtool { "MTOOL" } else { "DIRECT" }.into(),
                external_player: None,
                mtool_target_exe: mtool.then_some(exe),
                mtool_loader: loader,
                launch_arguments: None,
            });
        }
    }
    if !stop() {
        let selected = preferred.filter(|_| candidate.status == "ready");
        let work = selected.map_or(candidate.working_directory.as_str(), |_| {
            game.working_directory.as_str()
        });
        let engine = if selected.is_some() && game.engine != "Unknown" {
            &game.engine
        } else {
            &candidate.engine
        };
        let exe = selected
            .or_else(|| {
                candidate
                    .recommended_launch
                    .as_ref()?
                    .main_executable
                    .as_deref()
            })
            .or_else(|| {
                candidate
                    .executables
                    .first()
                    .map(|e| e.relative_path.as_str())
            });
        if candidate.status == "ready" {
            (candidate.save_paths, candidate.save_hints) =
                crate::save_detection::detect_detail(root, work, engine, exe, stop);
        } else {
            candidate.save_paths =
                crate::save_detection::detect_for_engine(root, work, engine, exe);
        }
    }
    Ok(candidate)
}

pub fn analyze_quick_controlled(
    path: &Path,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&Path),
) -> Result<ScanCandidate> {
    analyze_inner(path, false, ScanMode::Quick, None, stop, progress)
        .map(|(candidate, _)| candidate)
}

#[derive(PartialEq, Eq)]
enum ScanMode {
    Quick,
    Install,
    GameDetail,
}

fn analyze_inner<'a>(
    path: &Path,
    deep: bool,
    mode: ScanMode,
    preferred_executable: Option<&'a str>,
    stop: &dyn Fn() -> bool,
    progress: &dyn Fn(&Path),
) -> Result<(ScanCandidate, Option<&'a str>)> {
    let inspect_files = mode != ScanMode::Quick;
    let started = Instant::now();
    if is_link(&fs::symlink_metadata(path)?) {
        return Err(Error::Validation("游戏目录是链接，请选择实际目录".into()));
    }
    let root = dunce::canonicalize(path)?;
    if !root.is_dir() {
        return Err(Error::Validation("游戏路径不是目录".into()));
    }
    let mut candidate = pending_candidate(&root)?;
    candidate.status = "ready".into();
    let max_entries = if deep { 20_000 } else { 2000 };
    let budget = if deep {
        Duration::from_secs(30)
    } else {
        Duration::from_secs(5)
    };
    let mut signals = std::collections::HashMap::new();
    let mut qsp_files = vec![];
    let mut html_files = vec![];
    let mut stack = vec![(root.clone(), 0)];
    while let Some((directory, depth)) = stack.pop() {
        if stop() {
            candidate.status = "skipped".into();
            break;
        }
        if candidate.entries_scanned >= max_entries || started.elapsed() >= budget {
            candidate.status = "incomplete".into();
            candidate
                .warnings
                .push("已达到分析预算，可手工选择 EXE 或单独重试".into());
            break;
        }
        progress(&directory);
        if is_link(&fs::symlink_metadata(&directory)?)
            || !dunce::canonicalize(&directory)?.starts_with(&root)
        {
            candidate.status = "incomplete".into();
            continue;
        }
        let entries = match fs::read_dir(&directory) {
            Ok(v) => v,
            Err(e) => {
                candidate.status = "incomplete".into();
                if candidate.warnings.len() < 20 {
                    candidate.warnings.push(format!("目录不可访问：{e}"));
                }
                continue;
            }
        };
        let mut children = vec![];
        let mut names = std::collections::HashSet::new();
        for entry in entries {
            if stop() {
                candidate.status = "skipped".into();
                break;
            }
            if candidate.entries_scanned >= max_entries || started.elapsed() >= budget {
                candidate.status = "incomplete".into();
                break;
            }
            candidate.entries_scanned += 1;
            let entry = match entry {
                Ok(v) => v,
                Err(_) => {
                    candidate.status = "incomplete".into();
                    continue;
                }
            };
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if excluded_name(&name) {
                continue;
            }
            // read_dir already provides type information on Windows. Ignore resource files
            // before asking for metadata; keep the checks for directories and files we read.
            let file_type = match entry.file_type() {
                Ok(value) => value,
                Err(_) => {
                    candidate.status = "incomplete".into();
                    continue;
                }
            };
            if file_type.is_symlink() {
                continue;
            }
            let generated_launcher =
                depth == 0 && file_type.is_file() && crate::mtool::generated_launcher_name(&name);
            if file_type.is_file()
                && !generated_launcher
                && ((!name.ends_with(".exe")
                    && !name.ends_with(".qsp")
                    && !name.ends_with(".html")
                    && !name.ends_with(".htm")
                    && (!name.ends_with(".bat") || !inspect_files))
                    || (name.ends_with(".exe") && helper(&name)))
            {
                names.insert(name.clone());
                continue;
            }
            let metadata = match fs::symlink_metadata(&path) {
                Ok(v) => v,
                Err(_) => {
                    candidate.status = "incomplete".into();
                    continue;
                }
            };
            if stop() {
                candidate.status = "skipped".into();
                break;
            }
            if is_link(&metadata) || hidden_or_system(&metadata) {
                continue;
            }
            if generated_launcher {
                candidate.mtool_detected = true;
            }
            names.insert(name.clone());
            if metadata.is_dir() {
                if name == "tool" {
                    candidate.bundled_tool = true;
                    continue;
                }
                if resource_directory(&name) {
                    continue;
                }
                if depth < if deep { 4 } else { 1 } {
                    if children.len() < 64 {
                        children.push((path, depth + 1));
                    } else {
                        candidate.status = "incomplete".into();
                    }
                }
            } else if metadata.is_file() {
                let relative = path_text(
                    path.strip_prefix(&root)
                        .map_err(|e| Error::Validation(e.to_string()))?,
                )?;
                if name.ends_with(".exe") && !helper(&name) {
                    candidate.executables.push(ExeCandidate {
                        relative_path: relative,
                        architecture: "Unknown".into(),
                        score: if depth == 0 { 100 } else { 70 - depth },
                        size_bytes: metadata.len(),
                        modified_ms: metadata
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_millis())
                            .unwrap_or(0),
                    });
                } else if name.ends_with(".qsp") {
                    if qsp_files.len() < 64 {
                        qsp_files.push(relative);
                    } else {
                        candidate.status = "incomplete".into();
                    }
                } else if (name.ends_with(".html") || name.ends_with(".htm"))
                    && html_files.len() < 8
                {
                    html_files.push(ExeCandidate {
                        relative_path: relative,
                        architecture: "Unknown".into(),
                        score: 60 - depth,
                        size_bytes: metadata.len(),
                        modified_ms: metadata
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_millis())
                            .unwrap_or(0),
                    });
                } else if inspect_files && name.ends_with(".bat") && candidate.bats.len() < 8 {
                    let file = crate::paths::contained_file(&root, &relative, "bat")?;
                    let mut bat = analyze_bat(&file, relative);
                    if let Some(recipe) = &mut bat.recipe {
                        if directory != root {
                            let prefix = directory
                                .strip_prefix(&root)
                                .map_err(|e| Error::Validation(e.to_string()))?;
                            recipe.target_exe = path_text(
                                &prefix.join(crate::paths::relative_path(&recipe.target_exe)?),
                            )?;
                        }
                    }
                    candidate.bats.push(bat);
                }
            }
        }
        if stop() {
            candidate.status = "skipped".into();
            break;
        }
        // Ren'Py's game directory is a resource tree, not a wrapper.
        if names.contains("renpy") {
            children.retain(|(p, _)| {
                !p.file_name()
                    .is_some_and(|s| s.eq_ignore_ascii_case("game"))
            });
        }
        signals.insert(directory, names);
        stack.extend(children);
    }
    let stopped = || stop() || started.elapsed() >= budget;
    let mut evidence = std::collections::HashMap::new();
    for (directory, names) in &signals {
        if stopped() {
            break;
        }
        evidence.insert(
            directory.clone(),
            crate::engine_detection::quick(directory, names),
        );
    }
    // A lone, complete NW.js game one level down is stronger evidence than
    // arbitrary root EXEs. Prefer a verified forwarding launcher over the runtime.
    let mut nw_packages = evidence.iter().filter(|(directory, package)| {
        directory.parent() == Some(root.as_path())
            && package.nw_package
            && package.engines.len() == 1
            && package
                .engines
                .iter()
                .any(|engine| matches!(*engine, "RPG Maker MV" | "RPG Maker MZ" | "TyranoScript"))
    });
    let nw_package = nw_packages.next().filter(|_| {
        nw_packages.next().is_none()
            && evidence
                .get(&root)
                .is_some_and(|base| base.main.is_none() && base.engines.is_empty())
    });
    let nw_launcher = nw_package.and_then(|(directory, _)| {
        let directory = directory.file_name()?.to_str()?;
        let mut matching = candidate
            .executables
            .iter()
            .map(|exe| exe.relative_path.as_str())
            .take_while(|_| !stopped())
            .filter(|exe| {
                root_exe(exe) && crate::engine_detection::launches_nw_runtime(&root, exe, directory)
            });
        let launcher = matching.next()?;
        (!stopped() && matching.next().is_none()).then(|| launcher.to_owned())
    });
    // HTML is a launch recommendation only when it contains a Twine runtime declaration.
    // Do not suggest readmes, arbitrary web pages, or Electron/NW.js internal pages.
    let mut executable_evidence = std::collections::HashMap::new();
    for html in html_files {
        if stopped() {
            break;
        }
        let path = root.join(crate::paths::relative_path(&html.relative_path)?);
        let directory = path.parent().unwrap_or(&root);
        // A packaged browser game should launch its wrapper EXE, not its internal HTML.
        if signals.get(directory).is_some_and(|names| {
            ["nw.dll", "nw.exe", "electron.exe", "resources"]
                .iter()
                .any(|name| names.contains(*name))
        }) && candidate
            .executables
            .iter()
            .any(|exe| root.join(&exe.relative_path).parent() == Some(directory))
        {
            continue;
        }
        if crate::engine_detection::html_engine(
            path.parent().unwrap_or(&root),
            path.file_name().unwrap().to_str().unwrap_or(""),
        )
        .is_some()
        {
            // The runtime check already read this HTML. Reuse its evidence during ranking
            // and selected-engine resolution instead of reading the same file again.
            let mut detected = evidence.get(directory).cloned().unwrap_or_default();
            if detected.engines.is_empty() {
                detected.engines.insert("HTML");
            }
            executable_evidence.insert(html.relative_path.clone(), detected);
            candidate.executables.push(html);
        }
    }
    // Bakin's packaged player is a resource, never a root launcher recommendation.
    for executable in &mut candidate.executables {
        if stopped() {
            break;
        }
        let file = root.join(crate::paths::relative_path(&executable.relative_path)?);
        let directory = file.parent().unwrap_or(&root);
        if let Some(names) = signals.get(directory) {
            let sole = names
                .iter()
                .filter(|name| name.ends_with(".exe") && !helper(name))
                .count()
                == 1;
            if inspect_files
                && !stopped()
                && crate::engine_detection::bakin_launcher(
                    directory,
                    file.file_name().and_then(|n| n.to_str()).unwrap_or(""),
                    sole,
                )
            {
                executable.score += 100;
                let detected = executable_evidence
                    .entry(executable.relative_path.clone())
                    .or_insert_with(|| evidence.get(directory).cloned().unwrap_or_default());
                detected.engines.insert("RPG Developer Bakin");
            }
        }
    }
    let title = candidate.suggested_title.to_lowercase();
    for executable in &mut candidate.executables {
        if stopped() {
            break;
        }
        let path = root.join(crate::paths::relative_path(&executable.relative_path)?);
        let directory = path.parent().unwrap_or(&root);
        let filename = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let stem = path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .to_lowercase();
        if stem.chars().count() >= 4 && title.contains(&stem) {
            // Localized game titles outrank unrelated launchers without reading EXE contents.
            executable.score += 20;
        }
        if let (Some(names), Some(base)) = (signals.get(directory), evidence.get(directory)) {
            let detected = executable_evidence
                .entry(executable.relative_path.clone())
                .or_insert_with(|| {
                    crate::engine_detection::for_executable(
                        directory,
                        names,
                        filename,
                        base.clone(),
                    )
                });
            if let Some((runtime, package)) = nw_package {
                if nw_launcher.as_deref() == Some(executable.relative_path.as_str())
                    || (directory == runtime && filename.eq_ignore_ascii_case("nw.exe"))
                {
                    detected.nw_package = true;
                    detected.engines.extend(&package.engines);
                    detected.main = Some(filename.into());
                }
            }
            if detected.engines.len() == 1 {
                // File-specific evidence wins over shared directory evidence and location.
                executable.score +=
                    if detected.engines.contains("Unity") || detected.engines.contains("Godot") {
                        140
                    } else if detected.engines.contains("Ren'Py") || detected.nw_package {
                        70
                    } else {
                        // A script marker alone does not establish a complete package.
                        30
                    };
                if detected.engines.contains("Ren'Py") && names.contains(&format!("{stem}.py")) {
                    executable.score += 60;
                }
            }
            if stem
                .split(|c: char| !c.is_alphanumeric())
                .any(|word| matches!(word, "patch" | "补丁" | "パッチ"))
                && !detected.engines.contains("Unity")
                && !detected.engines.contains("Godot")
            {
                executable.score -= 55;
            }
            if detected
                .main
                .as_deref()
                .is_some_and(|main| main.eq_ignore_ascii_case(filename))
            {
                executable.score += 220;
            }
        }
        if evidence
            .get(&root)
            .and_then(|e| e.main.as_deref())
            .is_some_and(|main| {
                main.replace('\\', "/")
                    .eq_ignore_ascii_case(&executable.relative_path.replace('\\', "/"))
            })
            && directory != root
        {
            executable.score += 220;
        }
    }
    candidate.executables.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then(a.relative_path.cmp(&b.relative_path))
    });
    // Bound the returned list and PE reads after ranking, independent of read_dir order.
    candidate.executables.truncate(32);
    for executable in &mut candidate.executables {
        if !inspect_files {
            break;
        }
        if stop() {
            candidate.status = "skipped".into();
            break;
        }
        if started.elapsed() >= budget {
            candidate.status = "incomplete".into();
            break;
        }
        match crate::paths::launch_file(&root, &executable.relative_path) {
            Ok(file)
                if executable
                    .relative_path
                    .to_ascii_lowercase()
                    .ends_with(".exe") =>
            {
                executable.architecture = architecture(&file)
            }
            Ok(_) => {}
            Err(_) => candidate.status = "incomplete".into(),
        }
    }
    let executable = candidate
        .executables
        .first()
        .map(|v| v.relative_path.as_str());
    let preferred_executable = preferred_executable.filter(|preferred| {
        // An explicit import selection stays explicit. Game detail can correct
        // a saved EXE if there is structural evidence for another game entry.
        let Some(player) = executable.filter(|_| mode == ScanMode::GameDetail) else {
            return true;
        };
        let has_unity_layout = |file: &str| {
            executable_evidence
                .get(file)
                .is_some_and(|e| e.engines.len() == 1 && e.engines.contains("Unity"))
        };
        let preferred = preferred.replace('\\', "/");
        let unity_patch = has_unity_layout(player)
            && is_patch_for_player(&preferred, player)
            && !executable_evidence.keys().any(|file| {
                has_unity_layout(file) && file.replace('\\', "/").eq_ignore_ascii_case(&preferred)
            });
        let unrelated_root_exe = nw_launcher.as_deref() == Some(player)
            && root_exe(&preferred)
            && !preferred.eq_ignore_ascii_case(player)
            && !executable_evidence.iter().any(|(file, detected)| {
                file.eq_ignore_ascii_case(&preferred) && !detected.engines.is_empty()
            });
        !unity_patch && !unrelated_root_exe
    });
    candidate.working_directory = executable_directory(preferred_executable.or(executable))?;
    let mut engine_conflict = false;
    if let Some(exe) = preferred_executable.or(executable) {
        let file = root.join(crate::paths::relative_path(exe)?);
        let directory = file.parent().unwrap_or(&root);
        if let Some(names) = signals.get(directory) {
            let filename = file.file_name().and_then(|n| n.to_str()).unwrap_or("");
            let mut detected = executable_evidence.get(exe).cloned().unwrap_or_else(|| {
                crate::engine_detection::for_executable(
                    directory,
                    names,
                    filename,
                    evidence.get(directory).cloned().unwrap_or_default(),
                )
            });
            if inspect_files
                && detected.engines.is_empty()
                && filename.to_ascii_lowercase().ends_with(".exe")
            {
                progress(&file);
                crate::engine_detection::detailed(
                    directory,
                    filename,
                    names,
                    &mut detected,
                    &stopped,
                );
            }
            if detected.conflicting() {
                engine_conflict = true;
                candidate
                    .warnings
                    .push("发现多个引擎特征，保留未识别；请核对启动文件或手动填写引擎".into());
            }
            candidate.engine = detected.engine();
        }
    }
    (candidate.suggested_version, candidate.version_source) = crate::version::suggest(
        &candidate.suggested_title,
        preferred_executable.or(executable),
    );
    if !qsp_files.is_empty() {
        (candidate.suggested_version, candidate.version_source) = crate::version::suggest(
            &candidate.suggested_title,
            if qsp_files.len() == 1 {
                qsp_files.first().map(String::as_str)
            } else {
                None
            },
        );
        // Ranking is a recommendation only. Multiple game files are never auto-selected.
        qsp_files.sort_by_key(|file| {
            let path = Path::new(file);
            let stem = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            (
                path.components().count(),
                !["game", "start"].contains(&stem.as_str()),
                file.clone(),
            )
        });
        let mut players = candidate.executables.iter().collect::<Vec<_>>();
        players.sort_by_key(|exe| {
            (
                std::cmp::Reverse(qsp_player_rank(&exe.relative_path)),
                std::cmp::Reverse(exe.score),
                exe.relative_path.clone(),
            )
        });
        let recognized = players
            .iter()
            .filter(|exe| qsp_player_rank(&exe.relative_path) > 0)
            .collect::<Vec<_>>();
        let recommended_player = if candidate.status == "ready" && recognized.len() == 1 {
            Some(recognized[0].relative_path.clone())
        } else {
            None
        };
        candidate.qsp = Some(crate::domain::QspDetection {
            game_files: qsp_files,
            players: players
                .iter()
                .map(|exe| exe.relative_path.clone())
                .collect(),
            recommended_player,
        });
        if candidate.engine != "Unknown" && candidate.engine != "QSP" {
            candidate
                .warnings
                .push("QSP 文件与其他引擎特征冲突，保留未识别".into());
            candidate.engine = "Unknown".into();
        } else if !engine_conflict {
            candidate.engine = "QSP".into();
        }
        candidate.working_directory = ".".into();
    }
    if mode != ScanMode::GameDetail && !stop() {
        candidate.save_paths = crate::save_detection::detect_for_engine(
            &root,
            &candidate.working_directory,
            &candidate.engine,
            preferred_executable.or(executable),
        );
    }
    if candidate.status == "ready"
        && !stopped()
        && candidate.qsp.is_none()
        && !engine_conflict
        && candidate.engine != "WOLF RPG Editor"
    {
        if let Some(executable) = preferred_executable.or(executable) {
            candidate.external_mtool_translation =
                crate::mtool_translation::detect(&root, executable, &stopped);
        }
    }
    candidate.elapsed_ms = started.elapsed().as_millis() as u64;
    if started.elapsed() >= budget && candidate.status == "ready" {
        candidate.status = "incomplete".into();
        candidate
            .warnings
            .push("已达到分析预算，保留已有结果；可单独重试或手动配置".into());
    }
    if stop() {
        candidate.status = "skipped".into();
    }
    candidate.external_mtool_translation &= candidate.status == "ready";
    Ok((candidate, preferred_executable))
}

fn qsp_player_rank(file: &str) -> i32 {
    let name = Path::new(file)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    if name.contains("qsp") || name.contains("questnavigator") || name.contains("questplayer") {
        100
    } else if name.contains("player") || name.contains("播放器") || name.contains("プレイヤー")
    {
        50
    } else {
        0
    }
}

pub fn analyze_directory(path: &Path) -> Result<ScanCandidate> {
    analyze_controlled(path, false, &|| false, &|_| {})
}

pub fn scan_root(path: &Path) -> Result<ScanReport> {
    let (directories, warnings) = discover_root(path, &|| false, &mut |_| {})?;
    let candidates = directories
        .iter()
        .map(|path| analyze_quick_controlled(path, &|| false, &|_| {}))
        .collect::<Result<Vec<_>>>()?;
    Ok(ScanReport {
        candidates,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn bakin_analysis_prefers_root_target_and_only_falls_back_to_verified_bat_when_ambiguous() {
        use crate::domain::MToolStrategy;
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        fs::create_dir(root.join("data")).unwrap();
        for file in [
            "みゆつれ.exe",
            "data/bakinplayer.exe",
            "data/bakinengine.dll",
            "data/data.rbpack",
        ] {
            fs::write(root.join(file), b"synthetic").unwrap();
        }
        let mut game = crate::maintenance::tests::fixture_game(&root);
        game.launch_type = "MTOOL".into();
        game.main_executable = Some("data/bakinplayer.exe".into());
        let launch = analyze_game_controlled(&game, &|| false, &|_| {})
            .unwrap()
            .recommended_launch
            .unwrap();
        assert_eq!(launch.main_executable.as_deref(), Some("みゆつれ.exe"));
        assert_eq!(launch.mtool_strategy, Some(MToolStrategy::Bakin));
        assert_eq!(launch.working_directory, ".");
        assert!(launch.mtool_loader.is_none());
        fs::write(root.join("Other.exe"), b"synthetic").unwrap();
        fs::remove_file(root.join("data/data.rbpack")).unwrap();
        let bat = format!(
            r#"chcp 65001
@cd /d "%~dp0"
"F:\Old Tool\loaders\BakinLauncher.exe" "{}"
start "" "F:\Old Tool\MTool.exe" "F:\Old Tool""#,
            root.join("みゆつれ.exe").display()
        );
        fs::write(root.join("StartWithTool.bat"), bat).unwrap();
        game.main_executable = None;
        let fallback = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
        assert!(fallback
            .warnings
            .iter()
            .any(|warning| warning.contains("回退到 BAT")));
        let launch = fallback.recommended_launch.unwrap();
        assert_eq!(launch.main_executable.as_deref(), Some("みゆつれ.exe"));
        assert_eq!(launch.mtool_strategy, Some(MToolStrategy::Bakin));
        // A unique analyzed target still uses matching BAT strategy evidence without a target fallback.
        fs::remove_file(root.join("Other.exe")).unwrap();
        let unambiguous = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
        assert_eq!(
            unambiguous.recommended_launch.unwrap().mtool_strategy,
            Some(MToolStrategy::Bakin)
        );
        assert!(!unambiguous
            .warnings
            .iter()
            .any(|warning| warning.contains("回退到 BAT")));
        fs::write(root.join("Other.exe"), b"synthetic").unwrap();
        game.main_executable = Some("Other.exe".into());
        let preferred = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
        assert_eq!(
            preferred
                .recommended_launch
                .unwrap()
                .main_executable
                .as_deref(),
            Some("Other.exe")
        );
        assert!(!preferred
            .warnings
            .iter()
            .any(|warning| warning.contains("回退到 BAT")));
    }
    #[test]
    fn game_analysis_detects_saves_with_the_saved_engine_and_working_directory() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("Actual/game/saves")).unwrap();
        fs::write(temp.path().join("Game.exe"), b"fixture").unwrap();
        let mut game = crate::maintenance::tests::fixture_game(temp.path());
        game.main_executable = Some("Game.exe".into());
        game.working_directory = "Actual".into();
        game.engine = "Ren'Py".into();
        game.save_paths.clear();
        let candidate = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
        assert_eq!(candidate.save_paths, vec!["<GAME>/Actual/game/saves"]);
        assert_eq!(
            candidate
                .recommended_launch
                .as_ref()
                .unwrap()
                .working_directory,
            "Actual"
        );
        assert_eq!(
            candidate.save_paths,
            crate::save_detection::detect_for_engine(
                temp.path(),
                &game.working_directory,
                &game.engine,
                game.main_executable.as_deref()
            )
        );
    }
    #[test]
    fn game_analysis_replaces_missing_or_helper_launchers_and_uses_bat_as_indicator_first() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("www/js")).unwrap();
        fs::write(temp.path().join("www/js/rpg_core.js"), b"").unwrap();
        fs::write(temp.path().join("Game.exe"), b"fixture").unwrap();
        fs::write(temp.path().join("Config.exe"), b"fixture").unwrap();
        fs::write(temp.path().join("StartWithTool.bat"), "@cd /d \"%~dp0\"\r\n\"F:\\OldTool\\loaders\\inject.exe\" \"%~dp0\\wrong.exe\" \"F:\\OldTool\\loaders\\mzHook.dll\"\r\nstart \"\" \"F:\\OldTool\\nw.exe\" \"F:\\OldTool\"").unwrap();
        let mut game = crate::maintenance::tests::fixture_game(temp.path());
        for old in ["Game Data\\Game.exe", "Config.exe"] {
            game.main_executable = Some(old.into());
            let candidate = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
            assert_eq!(candidate.engine, "RPG Maker MV");
            assert_eq!(candidate.executables.len(), 1);
            let launch = candidate.recommended_launch.unwrap();
            assert_eq!(launch.main_executable.as_deref(), Some("Game.exe"));
            assert_eq!(launch.mtool_target_exe.as_deref(), Some("Game.exe"));
            assert_eq!(launch.launch_type, "MTOOL");
            assert_eq!(launch.working_directory, ".");
            assert!(launch.mtool_loader.is_none());
        }
        game.main_executable = Some("StartWithTool.bat".into());
        game.launch_type = "DIRECT".into();
        let bat = analyze_game_controlled(&game, &|| false, &|_| {})
            .unwrap()
            .recommended_launch
            .unwrap();
        assert_eq!(bat.launch_type, "DIRECT");
        assert_eq!(bat.main_executable, game.main_executable);
        let other = temp.path().join("legacy");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("Config.exe"), b"fixture").unwrap();
        fs::write(other.join("魔女の遺産.exe"), b"fixture").unwrap();
        game.install_path = path_text(&other).unwrap();
        let result = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
        assert_eq!(
            result
                .recommended_launch
                .unwrap()
                .main_executable
                .as_deref(),
            Some("魔女の遺産.exe")
        );
    }

    #[test]
    fn unity_player_in_wrapper_outranks_outer_patch_on_initial_scan_and_import() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("Package/Game_Data")).unwrap();
        for file in [
            "Game JP patch.exe",
            "Package/Game.exe",
            "Package/UnityPlayer.dll",
        ] {
            fs::write(root.join(file), b"fixture").unwrap();
        }
        for scan in [
            analyze_quick_controlled(root, &|| false, &|_| {}),
            analyze_directory(root),
        ] {
            let candidate = scan.unwrap();
            assert_eq!(candidate.engine, "Unity");
            assert_eq!(candidate.working_directory, "Package");
            assert_eq!(
                candidate.executables[0].relative_path.replace('\\', "/"),
                "Package/Game.exe"
            );
        }
    }

    #[test]
    fn game_analysis_replaces_a_saved_patch_only_when_a_matching_unity_player_exists() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Kurone's Feelings");
        fs::create_dir(&root).unwrap();
        let player = "Kurone's Feelings.exe";
        let patch = "Kurone's Feelings JP patch.exe";
        for file in [player, patch, "UnityPlayer.dll", "UnityCrashHandler64.exe"] {
            fs::write(root.join(file), b"fixture").unwrap();
        }
        let mut game = crate::maintenance::tests::fixture_game(&root);
        game.main_executable = Some(patch.into());
        let recommend = || {
            let candidate = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
            (
                candidate.engine,
                candidate
                    .recommended_launch
                    .unwrap()
                    .main_executable
                    .unwrap(),
            )
        };
        assert_eq!(recommend(), ("Unknown".into(), patch.into()));

        fs::create_dir(root.join("Kurone's Feelings_Data")).unwrap();
        let import = analyze_directory(&root).unwrap();
        assert_eq!(import.executables[0].relative_path, player);
        assert_eq!(import.engine, "Unity");
        assert_eq!(recommend(), ("Unity".into(), player.into()));

        fs::create_dir(root.join("Kurone's Feelings JP patch_Data")).unwrap();
        assert_eq!(recommend(), ("Unity".into(), patch.into()));
    }

    #[test]
    fn game_analysis_bat_fallback_requires_ambiguous_analysis_and_valid_unique_game_target() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("A.exe"), b"fixture").unwrap();
        fs::write(temp.path().join("B.exe"), b"fixture").unwrap();
        fs::write(temp.path().join("Config.exe"), b"fixture").unwrap();
        let game = crate::maintenance::tests::fixture_game(temp.path());
        let text = |target: &str| {
            format!("@cd /d \"%~dp0\"\r\n\"F:\\Tool\\loaders\\inject.exe\" \"%~dp0\\{target}\" \"F:\\Tool\\loaders\\mzHook32.dll\"\r\nstart \"\" \"F:\\Tool\\MTool.exe\" \"F:\\Tool\"")
        };
        assert!(analyze_game_controlled(&game, &|| false, &|_| {})
            .unwrap()
            .recommended_launch
            .is_none());
        for target in ["missing.exe", "Config.exe"] {
            fs::write(temp.path().join("StartWithTool.bat"), text(target)).unwrap();
            assert!(analyze_game_controlled(&game, &|| false, &|_| {})
                .unwrap()
                .recommended_launch
                .is_none());
        }
        fs::write(temp.path().join("StartWithTool.bat"), text("B.exe")).unwrap();
        let result = analyze_game_controlled(&game, &|| false, &|_| {}).unwrap();
        assert!(result.warnings.iter().any(|s| s.contains("回退到 BAT")));
        let launch = result.recommended_launch.unwrap();
        assert_eq!(launch.main_executable.as_deref(), Some("B.exe"));
        assert_eq!(launch.mtool_loader.as_deref(), Some("loaders/mzHook32.dll"));
        fs::write(temp.path().join("与工具一同启动.bat"), text("A.exe")).unwrap();
        assert!(analyze_game_controlled(&game, &|| false, &|_| {})
            .unwrap()
            .recommended_launch
            .is_none());
        let mut explicit = game;
        explicit.main_executable = Some("B.exe".into());
        assert_eq!(
            analyze_game_controlled(&explicit, &|| false, &|_| {})
                .unwrap()
                .recommended_launch
                .unwrap()
                .main_executable
                .as_deref(),
            Some("B.exe")
        );
    }
    use super::*;
    #[test]
    fn qsp_detection_recommends_single_file_and_local_player_without_reading_or_running_it() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("彼女の冒険.qsp"), b"game").unwrap();
        fs::write(temp.path().join("qspgui.exe"), b"not executable").unwrap();
        fs::write(temp.path().join("start with tool.bat"), b"never run").unwrap();
        let candidate = analyze_quick_controlled(temp.path(), &|| false, &|_| {}).unwrap();
        assert_eq!(candidate.engine, "QSP");
        assert_eq!(candidate.working_directory, ".");
        assert_eq!(
            candidate
                .qsp
                .as_ref()
                .unwrap()
                .recommended_player
                .as_deref(),
            Some("qspgui.exe")
        );
        assert_eq!(
            crate::external_player::qsp_config(&candidate)
                .unwrap()
                .game_file
                .as_deref(),
            Some("彼女の冒険.qsp")
        );
    }
    #[test]
    fn multiple_qsp_files_and_players_only_return_ranked_candidates() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("standalone_content")).unwrap();
        for file in [
            "game.qsp",
            "mod.qsp",
            "standalone_content/test.qsp",
            "QuestNavigator.exe",
            "customQspPlayer.exe",
            "other.exe",
        ] {
            fs::write(temp.path().join(file), b"fixture").unwrap();
        }
        let candidate = analyze_directory(temp.path()).unwrap();
        let qsp = candidate.qsp.as_ref().unwrap();
        assert_eq!(qsp.game_files.len(), 3);
        assert_eq!(qsp.players.len(), 3);
        assert!(qsp.recommended_player.is_none());
        assert!(crate::external_player::qsp_config(&candidate)
            .unwrap()
            .game_file
            .is_none());
    }
    #[test]
    fn unknown_unicode_executable_is_selectable_but_not_guessed_as_player() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("game.qsp"), b"fixture").unwrap();
        fs::write(temp.path().join("独自の実行程序.exe"), b"fixture").unwrap();
        let candidate = analyze_directory(temp.path()).unwrap();
        let qsp = candidate.qsp.unwrap();
        assert_eq!(qsp.players, vec!["独自の実行程序.exe"]);
        assert!(qsp.recommended_player.is_none());
    }
    #[test]
    fn qsp_version_comes_from_game_not_player_runtime() {
        let temp = tempfile::tempdir().unwrap();
        // The directory name is a version input too; random temp names can contain V<digit>.
        let root = temp.path().join("QSP fixture");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("game-v1.2.qsp"), b"fixture").unwrap();
        fs::write(root.join("qspgui-v9.9.exe"), b"fixture").unwrap();
        let candidate = analyze_directory(&root).unwrap();
        assert_eq!(candidate.engine, "QSP");
        assert_eq!(candidate.suggested_version, "v1.2");
        assert_eq!(candidate.version_source, "file_name");
    }
    #[test]
    fn qsp_root_with_mods_and_wrapped_qqsp_player_stays_ambiguous() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("mod")).unwrap();
        fs::create_dir_all(temp.path().join("Qqsp-1.9.0-win64")).unwrap();
        for file in [
            "Girls Life 0.9.5.QSP",
            "mod/addedflavour.qsp",
            "Qqsp-1.9.0-win64/Qqsp.exe",
            "Qqsp-1.9.0-win64/QtWebEngineProcess.exe",
        ] {
            fs::write(temp.path().join(file), b"fixture").unwrap();
        }
        let candidate = analyze_quick_controlled(temp.path(), &|| false, &|_| {}).unwrap();
        assert_eq!(candidate.engine, "QSP");
        let qsp = candidate.qsp.as_ref().unwrap();
        assert_eq!(qsp.game_files.len(), 2);
        assert_eq!(
            qsp.recommended_player
                .as_ref()
                .map(|path| path.replace('\\', "/")),
            Some("Qqsp-1.9.0-win64/Qqsp.exe".into())
        );
        assert!(crate::external_player::qsp_config(&candidate)
            .unwrap()
            .game_file
            .is_none());
    }
    #[test]
    fn quick_scan_detects_generated_root_bat_names_without_reading_scripts_or_pe() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("wrapper")).unwrap();
        std::fs::write(temp.path().join("wrapper/arbitrary.exe"), b"not-a-pe").unwrap();
        std::fs::write(
            temp.path().join("wrapper/与工具一同启动.bat"),
            b"never-executed",
        )
        .unwrap();
        let nested = analyze_quick_controlled(temp.path(), &|| false, &|_| {}).unwrap();
        assert!(!nested.mtool_detected);
        std::fs::write(
            temp.path().join("Start With Tool.bat"),
            b"unread-unsupported-script",
        )
        .unwrap();
        let detected = analyze_quick_controlled(temp.path(), &|| false, &|_| {}).unwrap();
        assert!(detected.mtool_detected);
        assert!(detected.bats.is_empty());
        assert_eq!(detected.executables[0].architecture, "Unknown");
        assert_eq!(
            detected.executables[0].relative_path.replace('\\', "/"),
            "wrapper/arbitrary.exe"
        );
    }
    #[test]
    fn folder_modified_time_is_independent_of_executable_time_and_old_snapshots_deserialize() {
        let temp = tempfile::tempdir().unwrap();
        let game = temp.path().join("Game.exe");
        fs::write(&game, b"fixture").unwrap();
        fs::File::options()
            .write(true)
            .open(&game)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(10)))
            .unwrap();
        let candidate = analyze_directory(temp.path()).unwrap();
        assert!(candidate.directory_modified_ms.unwrap() > 10_000);
        assert_eq!(candidate.executables[0].modified_ms, 10_000);
        let mut old = serde_json::to_value(&candidate).unwrap();
        old.as_object_mut().unwrap().remove("directory_modified_ms");
        old.as_object_mut()
            .unwrap()
            .remove("external_mtool_translation");
        let decoded: ScanCandidate = serde_json::from_value(old).unwrap();
        assert!(decoded.directory_modified_ms.is_none());
        assert!(!decoded.external_mtool_translation);
        assert_eq!(decoded.install_path, candidate.install_path);
    }
    #[test]
    fn external_translation_supports_other_engines_without_marking_tools_or_loaders() {
        for (marker, expected) in [
            ("js/rpg_core.js", "RPG Maker MV"),
            ("js/rmmz_core.js", "RPG Maker MZ"),
            ("Data/BasicData/Game.dat", "WOLF RPG Editor"),
            ("UnityPlayer.dll", "Unity"),
            ("unrecognized.bin", "Unknown"),
            ("game.qsp", "QSP"),
            ("data/bakinplayer.exe", "RPG Developer Bakin"),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            fs::create_dir_all(root.join(marker).parent().unwrap()).unwrap();
            fs::write(root.join(marker), b"synthetic").unwrap();
            if expected == "WOLF RPG Editor" {
                fs::write(root.join("Data/BasicData/CDatabase.dat"), b"synthetic").unwrap();
            }
            if expected == "Unity" {
                fs::create_dir(root.join("Game_Data")).unwrap();
            }
            if expected == "RPG Developer Bakin" {
                fs::write(root.join("data/bakinengine.dll"), b"synthetic").unwrap();
                fs::write(root.join("data/data.rbpack"), b"synthetic").unwrap();
            }
            let mut pe = vec![0u8; 128];
            pe[..2].copy_from_slice(b"MZ");
            pe[60..64].copy_from_slice(&64u32.to_le_bytes());
            pe[64..68].copy_from_slice(b"PE\0\0");
            pe[68..70].copy_from_slice(&0x8664u16.to_le_bytes());
            fs::write(root.join("Game.exe"), &pe).unwrap();
            fs::write(
                root.join("MTool挂载翻译(翻译说明).txt"),
                "不附带工具，使用已有 MTool 打开游戏及翻译文件。https://mtool.app/?lang=chs",
            )
            .unwrap();
            let dictionary = br#"{"Start":"Begin","Continue":"Resume","EV001":"EV001","10":"10"}"#;
            fs::write(root.join("Game_translation_v2.json"), dictionary).unwrap();
            for candidate in [
                analyze_quick_controlled(root, &|| false, &|_| {}).unwrap(),
                analyze_directory(root).unwrap(),
            ] {
                assert_eq!(candidate.engine, expected);
                assert_eq!(
                    candidate.external_mtool_translation,
                    !["WOLF RPG Editor", "QSP"].contains(&expected),
                    "{expected}"
                );
                assert!(!candidate.mtool_detected);
                assert!(candidate.bundled_mtool.is_empty());
                assert!(!candidate.bundled_tool);
                assert!(candidate.bats.is_empty());
            }
            let full = analyze_directory(root).unwrap();
            assert_eq!(full.executables[0].architecture, "x64");
            assert_eq!(fs::read(root.join("Game.exe")).unwrap(), pe);
            assert_eq!(
                fs::read(root.join("Game_translation_v2.json")).unwrap(),
                dictionary
            );
            if expected == "RPG Maker MZ" {
                fs::write(root.join("js/rpg_core.js"), b"conflicting engine").unwrap();
                let conflict = analyze_directory(root).unwrap();
                assert_eq!(conflict.engine, "Unknown");
                assert!(!conflict.external_mtool_translation);
            }
        }
    }
    #[test]
    fn engine_signatures_follow_executable_context_and_reject_weak_or_conflicting_markers() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("Game.exe"), b"fixture").unwrap();
        fs::create_dir(temp.path().join("random_Data")).unwrap();
        fs::write(temp.path().join("unrelated.pck"), b"fixture").unwrap();
        fs::create_dir_all(temp.path().join("other/www/js")).unwrap();
        fs::write(temp.path().join("other/www/js/rpg_core.js"), b"").unwrap();
        fs::write(temp.path().join("other/Launcher.exe"), b"fixture").unwrap();
        assert_eq!(
            analyze_selected_controlled(
                temp.path(),
                Some("other/Launcher.exe"),
                &|| false,
                &|_| {}
            )
            .unwrap()
            .engine,
            "RPG Maker MV"
        );
        assert_eq!(analyze_directory(temp.path()).unwrap().engine, "Unknown");
        fs::create_dir(temp.path().join("Game_Data")).unwrap();
        fs::write(temp.path().join("UnityPlayer.dll"), b"fixture").unwrap();
        assert_eq!(
            analyze_quick_controlled(temp.path(), &|| false, &|_| {})
                .unwrap()
                .engine,
            "Unity"
        );
        fs::create_dir(temp.path().join("renpy")).unwrap();
        fs::create_dir(temp.path().join("game")).unwrap();
        assert_eq!(analyze_directory(temp.path()).unwrap().engine, "Unknown");
        let renpy = temp.path().join("renpy-fixture");
        fs::create_dir_all(renpy.join("renpy")).unwrap();
        fs::create_dir(renpy.join("game")).unwrap();
        fs::write(renpy.join("Start.exe"), b"fixture").unwrap();
        assert_eq!(analyze_directory(&renpy).unwrap().engine, "Ren'Py");
        let godot = temp.path().join("godot-fixture");
        fs::create_dir(&godot).unwrap();
        fs::write(godot.join("Start.exe"), b"fixture").unwrap();
        fs::write(
            godot.join("Start.pck"),
            [
                b"GDPC".as_slice(),
                &2u32.to_le_bytes(),
                &4u32.to_le_bytes(),
                &[0u8; 8],
            ]
            .concat(),
        )
        .unwrap();
        assert_eq!(analyze_directory(&godot).unwrap().engine, "Godot");
    }
    #[test]
    fn wrapper_layout_avoids_assets_and_deep_scan_is_explicit() {
        let temp = tempfile::tempdir().unwrap();
        let game = temp.path().join("游戏 v1.2.3");
        fs::create_dir_all(game.join("包装/www/js")).unwrap();
        fs::create_dir_all(game.join("包装/www/img")).unwrap();
        fs::create_dir_all(game.join("extra/bin")).unwrap();
        fs::write(game.join("包装/启动.exe"), b"fixture").unwrap();
        fs::write(game.join("包装/www/js/rmmz_core.js"), b"").unwrap();
        fs::write(game.join("extra/bin/深层.exe"), b"fixture").unwrap();
        for i in 0..1000 {
            fs::write(game.join(format!("包装/www/img/{i}.png")), b"asset").unwrap();
        }
        let shallow = analyze_directory(&game).unwrap();
        assert_eq!(shallow.executables.len(), 1);
        assert_eq!(shallow.working_directory, "包装");
        assert_eq!(shallow.suggested_version, "v1.2.3");
        assert_eq!(shallow.engine, "RPG Maker MZ");
        assert!(shallow.entries_scanned < 15);
        let deep = analyze_controlled(&game, true, &|| false, &|_| {}).unwrap();
        assert_eq!(deep.executables.len(), 2);
        assert!(deep.entries_scanned < 20);
        assert!(game.join("包装/www/img/999.png").is_file());
    }
    #[test]
    fn cancellation_during_directory_visit_returns_partial_state() {
        let temp = tempfile::tempdir().unwrap();
        fs::write(temp.path().join("game.exe"), b"fixture").unwrap();
        let cancelled = std::cell::Cell::new(false);
        let result = analyze_controlled(temp.path(), false, &|| cancelled.get(), &|_| {
            cancelled.set(true)
        })
        .unwrap();
        assert_eq!(result.status, "skipped");
        assert!(result.executables.is_empty());
        assert_eq!(result.entries_scanned, 0);
    }
    #[test]
    fn child_bat_target_is_rebased_to_registered_directory() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("包装")).unwrap();
        let bat = "@echo off\ncd /d \"%~dp0\"\n\"E:\\Butter\\Tool\\loaders\\inject.exe\" \"%~dp0任意.exe\" \"E:\\Butter\\Tool\\loaders\\mzHook.dll\"\nstart \"\" \"E:\\Butter\\Tool\\MTool.exe\" \"E:\\Butter\\Tool\"";
        fs::write(temp.path().join("包装/launch.bat"), bat).unwrap();
        let quick = analyze_quick_controlled(temp.path(), &|| false, &|_| {}).unwrap();
        assert!(quick.bats.is_empty());
        let result = analyze_directory(temp.path()).unwrap();
        assert_eq!(
            crate::paths::relative_path(&result.bats[0].recipe.as_ref().unwrap().target_exe)
                .unwrap(),
            PathBuf::from("包装").join("任意.exe")
        );
    }
    #[test]
    fn scans_only_child_games_excludes_helpers_and_preserves_files() {
        let root = tempfile::tempdir().unwrap();
        let game = root.path().join("游戏 1.02");
        fs::create_dir_all(game.join("Tool")).unwrap();
        fs::write(game.join("任意名.exe"), b"not a PE").unwrap();
        fs::write(game.join("uninstall.exe"), b"").unwrap();
        fs::write(game.join("Tool/MTool.exe"), b"").unwrap();
        fs::write(root.path().join("Ignored.exe"), b"").unwrap();
        for name in [".butter-import-existing", ".bm-existing-0"] {
            fs::create_dir_all(root.path().join(name).join("previous")).unwrap();
            fs::write(
                root.path().join(name).join("previous/Game.exe"),
                b"old game",
            )
            .unwrap();
        }
        let report = scan_root(root.path()).unwrap();
        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.candidates[0].executables.len(), 1);
        assert!(report.candidates[0].bundled_tool);
        assert!(game.join("Tool/MTool.exe").is_file());
    }
    #[test]
    fn detects_pe_architecture_without_inferring_loader() {
        let root = tempfile::tempdir().unwrap();
        let exe = root.path().join("game.exe");
        for (machine, expected) in [(0x14cu16, "x86"), (0x8664, "x64"), (0xaa64, "arm64")] {
            let mut bytes = vec![0; 128];
            bytes[..2].copy_from_slice(b"MZ");
            bytes[60..64].copy_from_slice(&64u32.to_le_bytes());
            bytes[64..68].copy_from_slice(b"PE\0\0");
            bytes[68..70].copy_from_slice(&machine.to_le_bytes());
            fs::write(&exe, bytes).unwrap();
            assert_eq!(architecture(&exe), expected);
        }
    }
    #[test]
    fn rejects_non_utf8_bat_and_reads_utf16() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("launch.bat");
        fs::write(&path, [0x81, 0xff]).unwrap();
        assert_eq!(
            analyze_bat(&path, "launch.bat".into()).status,
            "unsupported"
        );
        let mut bytes = vec![0xff, 0xfe];
        for word in "powershell unsafe".encode_utf16() {
            bytes.extend(word.to_le_bytes());
        }
        fs::write(&path, bytes).unwrap();
        assert_eq!(
            analyze_bat(&path, "launch.bat".into()).status,
            "unsupported"
        );
    }
}
