use crate::paths::{path_text, relative_path};
use crate::scanner::{hidden_or_system, is_link};
use serde::Deserialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Deserialize)]
struct Dictionary {
    common_directories: Vec<String>,
    engines: Vec<EngineRule>,
}
#[derive(Deserialize)]
struct EngineRule {
    engine: String,
    #[serde(default)]
    extensions: Vec<String>,
    #[serde(default)]
    slot_prefix: Option<String>,
    #[serde(default)]
    external: Option<String>,
    #[serde(default)]
    custom_external: Option<String>,
    #[serde(default)]
    automatic_external: Option<bool>,
    #[serde(default)]
    preferred_local: Option<String>,
}
fn dictionary() -> &'static Dictionary {
    static RULES: OnceLock<Dictionary> = OnceLock::new();
    RULES.get_or_init(|| {
        serde_json::from_str(include_str!("save_dictionary.json"))
            .expect("bundled save dictionary must be valid")
    })
}
pub(crate) fn save_name(name: &str) -> bool {
    dictionary()
        .common_directories
        .iter()
        .any(|item| item == name)
}

/// Only inspect conventional directories beside the game/launcher and in www/game.
/// Never enumerate save contents or guess an AppData company/product name.
pub fn detect(root: &Path, working_directory: &str) -> Vec<String> {
    let Ok(root) = dunce::canonicalize(root) else {
        return vec![];
    };
    local_saves(&root, working_directory)
}

fn local_saves(root: &Path, working_directory: &str) -> Vec<String> {
    let mut bases = vec![PathBuf::new()];
    if working_directory != "." {
        if let Ok(relative) = relative_path(working_directory) {
            if local_directory(root, &relative) {
                bases.push(relative);
            }
        }
    }
    let mut found = vec![];
    for base in bases {
        let children = visible_directories(root, &base);
        for (name, relative) in children {
            if save_name(&name) {
                found.push(relative);
            } else if ["www", "game"].contains(&name.as_str()) {
                for (name, relative) in visible_directories(root, &relative) {
                    if save_name(&name) {
                        found.push(relative);
                    }
                }
            }
        }
    }
    let mut result = found
        .into_iter()
        .filter_map(|path| path_text(&path).ok())
        .map(|path| format!("<GAME>/{}", path.replace('\\', "/")))
        .collect::<Vec<_>>();
    result.sort();
    result.dedup();
    result
}

fn visible_directories(root: &Path, base: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = fs::read_dir(root.join(base)) else {
        return vec![];
    };
    entries
        .take(512)
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let name = entry.file_name().to_str()?.to_ascii_lowercase();
            if !save_name(&name) && !["www", "game"].contains(&name.as_str()) {
                return None;
            }
            let relative = base.join(entry.file_name());
            local_directory(root, &relative).then_some((name, relative))
        })
        .collect()
}

fn local_directory(root: &Path, relative: &Path) -> bool {
    checked_local_directory(root, relative).is_some()
}

fn checked_local_directory(root: &Path, relative: &Path) -> Option<PathBuf> {
    let mut current = root.to_path_buf();
    for component in relative.components() {
        current.push(component);
        let metadata = fs::symlink_metadata(&current).ok()?;
        if !metadata.is_dir() || is_link(&metadata) || hidden_or_system(&metadata) {
            return None;
        }
    }
    dunce::canonicalize(current)
        .ok()
        .filter(|path| path.starts_with(root))
}

/// Probe only the standard directory. Used on the editor's slot-open path as well as in scans.
pub(crate) fn preferred_local_save(root: &Path, work: &str, engine: &str) -> Option<String> {
    let preferred = dictionary()
        .engines
        .iter()
        .find(|rule| rule.engine == engine)?
        .preferred_local
        .as_deref()?;
    std::iter::once(PathBuf::new())
        .chain(relative_path(work).ok())
        .find_map(|base| {
            let path = checked_local_directory(root, &base.join(preferred))?;
            let relative = path.strip_prefix(root).ok()?;
            Some(format!(
                "<GAME>/{}",
                path_text(relative).ok()?.replace('\\', "/")
            ))
        })
}

pub fn valid_detected_path(root: &Path, value: &str) -> bool {
    let Some(relative) = value.strip_prefix("<GAME>/") else {
        return false;
    };
    let Ok(relative) = relative_path(relative) else {
        return false;
    };
    let Ok(root) = dunce::canonicalize(root) else {
        return false;
    };
    local_directory(&root, &relative) || safe_file(&root, &relative)
}

pub fn detect_for_engine(
    root: &Path,
    work: &str,
    engine: &str,
    executable: Option<&str>,
) -> Vec<String> {
    detect_with_environment(root, work, engine, executable, &|name| {
        std::env::var_os(name).map(PathBuf::from)
    })
}

pub(crate) fn detect_internal(game: &crate::domain::Game) -> Vec<String> {
    detect_with_environment(
        Path::new(&game.install_path),
        &game.working_directory,
        &game.engine,
        game.game_executable(),
        &|_| None,
    )
}

pub(crate) struct UnityLayout {
    pub data: PathBuf,
    pub stem: String,
    pub identity: Option<(String, String)>,
}

impl UnityLayout {
    fn read(root: &Path, executable: Option<&str>) -> Option<Self> {
        let exe = relative_path(executable?).ok()?;
        if !exe.extension()?.eq_ignore_ascii_case("exe") {
            return None;
        }
        let stem = exe.file_stem()?.to_str()?.to_owned();
        let data = exe.with_file_name(format!("{stem}_Data"));
        if !local_directory(root, &data) {
            return None;
        }
        let identity = path_text(&data.join("app.info"))
            .ok()
            .and_then(|path| small_text(root, &path))
            .and_then(|text| {
                let mut lines = text.trim_start_matches('\u{feff}').lines();
                let (company, product) = (lines.next()?, lines.next()?);
                let valid = |s: &str| {
                    !s.contains(['/', '\\'])
                        && identity_path(s).is_some_and(|p| p.components().count() == 1)
                };
                (lines.next().is_none()
                    && (company.eq_ignore_ascii_case("DefaultCompany") || valid(company))
                    && valid(product))
                .then(|| (company.to_owned(), product.to_owned()))
            });
        Some(Self {
            data,
            stem,
            identity,
        })
    }
}

fn safe_file(root: &Path, relative: &Path) -> bool {
    let parent = relative.parent().unwrap_or(Path::new(""));
    local_directory(root, parent)
        && fs::symlink_metadata(root.join(relative)).is_ok_and(|metadata| {
            metadata.is_file() && !is_link(&metadata) && !hidden_or_system(&metadata)
        })
}

fn small_text(root: &Path, relative: &str) -> Option<String> {
    let relative = relative_path(relative).ok()?;
    if !safe_file(root, &relative) {
        return None;
    }
    let mut text = String::new();
    fs::File::open(root.join(relative))
        .ok()?
        .take(256 * 1024 + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text.len() <= 256 * 1024).then_some(text)
}

// Read a single static assignment only, never evaluate Python/JS or expand script expressions.
fn assignment<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let mut matches = text.lines().filter_map(|line| {
        let line = line.trim().trim_start_matches("define ").trim();
        let (left, right) = line.split_once('=')?;
        (left.trim() == key).then_some(right.trim())
    });
    let value = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    Some(value)
}
fn literal(value: &str) -> Option<String> {
    let quote = value.chars().next()?;
    if !['\'', '"'].contains(&quote) {
        return None;
    }
    let rest = &value[1..];
    let end = rest.find(quote)?;
    let tail = rest[end + 1..].trim();
    if !tail.is_empty() && !tail.starts_with('#') && !tail.starts_with(';') {
        return None;
    }
    let result = &rest[..end];
    if result.is_empty()
        || result.len() > 240
        || result.contains(['\\', '%', ':', '*', '?', '\0', '<', '>', '|'])
    {
        return None;
    }
    Some(result.into())
}
pub(crate) fn identity_path(name: &str) -> Option<PathBuf> {
    if name.contains(['%', ':', '*', '?', '\0', '<', '>', '|', '"'])
        || name.chars().any(char::is_control)
    {
        return None;
    }
    let relative = relative_path(name).ok()?;
    // Common defaults and shared application/system namespaces are not game identities.
    let forbidden = [
        "game",
        "new project",
        "new unity project",
        "defaultcompany",
        "godot",
        "renpy",
        "unity",
        "microsoft",
        "windows",
        "temp",
        "cache",
    ];
    if relative.components().any(|part| {
        let name = part.as_os_str().to_string_lossy();
        name.trim() != name
            || name.ends_with('.')
            || forbidden.contains(&name.to_ascii_lowercase().as_str())
    }) {
        return None;
    }
    Some(relative)
}

/// Static Ren'Py identity only; independent of the preferred local-save selection.
pub(crate) fn renpy_save_directory(root: &Path, work: &str) -> Option<PathBuf> {
    let root = dunce::canonicalize(root).ok()?;
    let base = if work == "." {
        PathBuf::new()
    } else {
        relative_path(work).ok()?
    };
    let text = small_text(&root, &path_text(&base.join("game/options.rpy")).ok()?)?;
    if text.contains("config.savedir") {
        return None;
    }
    let value = assignment(text.trim_start_matches('\u{feff}'), "config.save_directory")?;
    // Older Ren'Py projects often declare the identifier as a Python 2 Unicode literal.
    let value = value.strip_prefix(['u', 'U']).unwrap_or(value);
    let name = literal(value)?;
    // In Python a semicolon starts another statement, not a comment.
    // Do not treat a compound assignment line as an unambiguous save identity.
    if value[1..]
        .split_once(value.chars().next()?)?
        .1
        .trim()
        .starts_with(';')
    {
        return None;
    }
    identity_path(&name).filter(|path| {
        !path
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case("tokens"))
    })
}

/// Batch matching reads only conventional, bounded static config; it never opens saves.
pub(crate) fn matching_identity(root: &Path, work: &str, executable: Option<&str>) -> Vec<String> {
    let Ok(root) = dunce::canonicalize(root) else {
        return vec![];
    };
    let base = if work == "." {
        PathBuf::new()
    } else {
        let Ok(base) = relative_path(work) else {
            return vec![];
        };
        base
    };
    let mut identities = Vec::new();
    let mut bases = vec![base];
    if !bases[0].as_os_str().is_empty() {
        bases.push(PathBuf::new());
    }
    for base in bases {
        if let Some(text) = path_text(&base.join("game/options.rpy"))
            .ok()
            .and_then(|path| small_text(&root, &path))
        {
            for key in ["config.save_directory", "build.name"] {
                if key == "config.save_directory" && text.contains("config.savedir") {
                    continue;
                }
                if let Some(value) = assignment(&text, key)
                    .and_then(literal)
                    .filter(|value| identity_path(value).is_some())
                {
                    identities.push(format!(
                        "renpy:{key}:{}",
                        crate::paths::normalize_alias(&value)
                    ));
                }
            }
        }
        if let Some(text) = path_text(&base.join("project.godot"))
            .ok()
            .and_then(|path| small_text(&root, &path))
        {
            let application = text
                .split("[application]")
                .nth(1)
                .unwrap_or("")
                .split("\n[")
                .next()
                .unwrap_or("");
            if let Some(value) = assignment(application, "config/name")
                .and_then(literal)
                .filter(|value| identity_path(value).is_some())
            {
                identities.push(format!("godot:{}", crate::paths::normalize_alias(&value)));
            }
        }
    }
    if let Some((company, product)) = UnityLayout::read(&root, executable)
        .and_then(|layout| layout.identity)
        .filter(|(company, _)| !company.eq_ignore_ascii_case("DefaultCompany"))
    {
        identities.push(format!(
            "unity:{}:{}",
            crate::paths::normalize_alias(&company),
            crate::paths::normalize_alias(&product)
        ));
    }
    identities.sort();
    identities.dedup();
    identities
}
fn external_rule(
    engine: &str,
    custom: bool,
    values: &[(&str, &Path)],
) -> Option<(&'static str, PathBuf)> {
    let rule = dictionary()
        .engines
        .iter()
        .find(|rule| rule.engine == engine)?;
    if rule.automatic_external == Some(false) {
        return None;
    }
    let mut template = if custom {
        rule.custom_external.as_ref()?
    } else {
        rule.external.as_ref()?
    }
    .clone();
    for (key, value) in values {
        template = template.replace(
            &format!("{{{key}}}"),
            &path_text(value).ok()?.replace('\\', "/"),
        );
    }
    if template.contains(['{', '}']) {
        return None;
    }
    for variable in ["APPDATA", "USERPROFILE", "LOCALAPPDATA"] {
        if let Some(relative) = template.strip_prefix(&format!("%{variable}%/")) {
            return Some((variable, relative_path(relative).ok()?));
        }
    }
    None
}
fn existing_external(anchor: &Path, relative: &Path) -> bool {
    let Ok(anchor) = dunce::canonicalize(anchor) else {
        return false;
    };
    let mut current = anchor.clone();
    // AppData itself is hidden. Reject links, but allow hidden ordinary data directories.
    for part in relative.components() {
        current.push(part);
        if !fs::symlink_metadata(&current).is_ok_and(|m| m.is_dir() && !is_link(&m)) {
            return false;
        }
    }
    dunce::canonicalize(current).is_ok_and(|path| path.starts_with(anchor))
}
fn detect_with_environment(
    root: &Path,
    work: &str,
    engine: &str,
    executable: Option<&str>,
    environment: &dyn Fn(&str) -> Option<PathBuf>,
) -> Vec<String> {
    search(root, work, engine, executable, environment, None)
}

struct DetailSearch<'a> {
    stop: &'a dyn Fn() -> bool,
    hints: &'a mut Vec<crate::save_discovery::SaveHint>,
}

pub(crate) fn detect_detail(
    root: &Path,
    work: &str,
    engine: &str,
    exe: Option<&str>,
    stop: &dyn Fn() -> bool,
) -> (Vec<String>, Vec<crate::save_discovery::SaveHint>) {
    let mut hints = vec![];
    let paths = search(
        root,
        work,
        engine,
        exe,
        &|name| std::env::var_os(name).map(PathBuf::from),
        Some(DetailSearch {
            stop,
            hints: &mut hints,
        }),
    );
    (paths, hints)
}

fn search(
    install_path: &Path,
    work: &str,
    engine: &str,
    executable: Option<&str>,
    environment: &dyn Fn(&str) -> Option<PathBuf>,
    detail: Option<DetailSearch<'_>>,
) -> Vec<String> {
    let Ok(root) = dunce::canonicalize(install_path) else {
        return vec![];
    };
    let mut result = preferred_local_save(&root, work, engine)
        .map(|local| vec![local])
        .unwrap_or_else(|| local_saves(&root, work));
    let base = if work == "." {
        PathBuf::new()
    } else {
        relative_path(work).unwrap_or_default()
    };
    if let Some(preferred) = dictionary()
        .engines
        .iter()
        .find(|rule| rule.engine == engine)
        .and_then(|rule| rule.preferred_local.as_deref())
        .and_then(|value| relative_path(value).ok())
    {
        // Prefer game/saves over generic local folders, then check the external copy.
        for relative in [preferred.clone(), base.join(&preferred)] {
            if let Ok(path) = path_text(&relative) {
                let expected = format!("<GAME>/{}", path.replace('\\', "/"));
                if let Some(local) = result
                    .iter()
                    .find(|value| value.eq_ignore_ascii_case(&expected))
                {
                    result = vec![local.clone()];
                    break;
                }
            }
        }
    }
    if let Some(rule) = dictionary()
        .engines
        .iter()
        .find(|rule| rule.engine == engine)
    {
        if !rule.extensions.is_empty() {
            let bases = if base.as_os_str().is_empty() {
                vec![PathBuf::new()]
            } else {
                vec![PathBuf::new(), base.clone()]
            };
            for base in bases {
                if !local_directory(&root, &base) {
                    continue;
                }
                let Ok(entries) = fs::read_dir(root.join(&base)) else {
                    continue;
                };
                for entry in entries.take(2000).flatten() {
                    let relative = base.join(entry.file_name());
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    let Some((stem, extension)) = name.rsplit_once('.') else {
                        continue;
                    };
                    let is_slot = rule.slot_prefix.as_ref().is_none_or(|prefix| {
                        stem.strip_prefix(prefix).is_some_and(|slot| {
                            !slot.is_empty() && slot.bytes().all(|b| b.is_ascii_digit())
                        })
                    });
                    if is_slot
                        && rule.extensions.iter().any(|ext| ext == extension)
                        && safe_file(&root, &relative)
                    {
                        if let Ok(path) = path_text(&relative) {
                            result.push(format!("<GAME>/{}", path.replace('\\', "/")));
                        }
                    }
                }
            }
        }
    }
    let config_path = |name: &str| path_text(&base.join(name)).ok();
    let mut external: Option<(&str, PathBuf)> = None;
    if engine == "Ren'Py" {
        if let Some(name) = renpy_save_directory(&root, work) {
            external = external_rule(engine, false, &[("save_directory", &name)]);
        } else if let (Some(detail), Some(roaming), Some(local)) =
            (detail, environment("APPDATA"), result.first())
        {
            if let Some(relative) = local
                .strip_prefix("<GAME>/")
                .filter(|p| p.to_ascii_lowercase().ends_with("game/saves"))
            {
                *detail.hints = crate::save_discovery::renpy_mirrors(
                    &root.join(relative),
                    &roaming,
                    detail.stop,
                );
            }
        }
    } else if engine == "Godot" {
        if let Some(text) = config_path("project.godot").and_then(|p| small_text(&root, &p)) {
            let application = text
                .split("[application]")
                .nth(1)
                .unwrap_or("")
                .split("\n[")
                .next()
                .unwrap_or("");
            let custom = match assignment(application, "config/use_custom_user_dir") {
                None => Some(false),
                Some(value) => match value.split(['#', ';']).next().unwrap_or("").trim() {
                    "true" => Some(true),
                    "false" => Some(false),
                    _ => None,
                },
            };
            if let Some(custom) = custom {
                let custom_name = assignment(application, "config/custom_user_dir_name")
                    .filter(|value| !["\"\"", "''"].contains(value));
                let key = if custom && custom_name.is_some() {
                    "config/custom_user_dir_name"
                } else {
                    "config/name"
                };
                if let Some(name) = assignment(application, key)
                    .and_then(literal)
                    .and_then(|name| identity_path(&name))
                {
                    external = external_rule(
                        engine,
                        custom,
                        &[(
                            if custom {
                                "custom_user_dir_name"
                            } else {
                                "project_name"
                            },
                            &name,
                        )],
                    );
                }
            }
        }
    } else if engine == "Unity" {
        if let Some(layout) = UnityLayout::read(&root, executable) {
            for (name, relative) in visible_directories(&root, &layout.data) {
                if save_name(&name) {
                    if let Ok(path) = path_text(&relative) {
                        result.push(format!("<GAME>/{}", path.replace('\\', "/")));
                    }
                }
            }
            if let Some(detail) = detail {
                *detail.hints = crate::save_discovery::unity(
                    &root,
                    install_path,
                    &layout,
                    environment,
                    detail.stop,
                );
            } else {
                external = layout.identity.as_ref().and_then(|(company, product)| {
                    if company.eq_ignore_ascii_case("DefaultCompany") {
                        return None;
                    }
                    external_rule(
                        engine,
                        false,
                        &[
                            ("company", Path::new(company)),
                            ("product", Path::new(product)),
                        ],
                    )
                });
            }
        }
    }
    if let Some((variable, relative)) = external {
        if environment(variable).is_some_and(|anchor| existing_external(&anchor, &relative)) {
            if let Ok(path) = path_text(&relative) {
                result.push(format!("%{variable}%/{}", path.replace('\\', "/")));
            }
        }
    }
    result.sort_by(|a, b| {
        let external = |path: &str| engine == "Ren'Py" && !path.starts_with("<GAME>/");
        external(a).cmp(&external(b)).then(a.cmp(b))
    });
    result.dedup();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separates_save_evidence_from_logs_across_all_appdata_locations() {
        let tmp = tempfile::tempdir().unwrap();
        let game = tmp.path().join(".").join("汉化版");
        let data = game.join("bin/Game_Data");
        let low = tmp.path().join("AppData/LocalLow");
        let local = tmp.path().join("AppData/Local");
        let roaming = tmp.path().join("AppData/Roaming");
        let exact = low.join("DefaultCompany/ProjectMoon");
        let from_log = low.join("古い名前/Project42");
        let local_product = local.join("DefaultCompany/ProjectMoon");
        let roaming_from_log = roaming.join("CustomProgress");
        let roaming_name_only = roaming.join("ProjectMoon");
        let other = low.join("Other/Project42");
        let name_only = low.join("NameOnly/ProjectMoon");
        for d in [
            &data,
            &exact,
            &from_log,
            &local_product,
            &roaming_from_log,
            &roaming_name_only,
            &other,
            &name_only,
        ] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(data.join("app.info"), "DefaultCompany\nProjectMoon\n").unwrap();
        fs::write(exact.join("Player.log"), "Unity").unwrap();
        let mono = format!("Mono path[0] = '{}/Managed'", data.display());
        fs::write(from_log.join("Player.log"), &mono).unwrap();
        fs::write(roaming_from_log.join("Player.log"), &mono).unwrap();
        fs::write(roaming_name_only.join("unrelated.sav"), b"fixture").unwrap();
        fs::write(other.join("Player.log"), mono.replace("_Data", "_Data2")).unwrap();
        let analyze = || {
            let mut hints = Vec::new();
            let paths = search(
                &game,
                ".",
                "Unity",
                Some("bin/Game.exe"),
                &|name| match name {
                    "USERPROFILE" => Some(tmp.path().into()),
                    "LOCALAPPDATA" => Some(local.clone()),
                    "APPDATA" => Some(roaming.clone()),
                    _ => None,
                },
                Some(DetailSearch {
                    stop: &|| false,
                    hints: &mut hints,
                }),
            );
            (paths, hints)
        };
        let (paths, hints) = analyze();
        assert!(paths.is_empty());
        for (path, can_add) in [
            (
                "%USERPROFILE%/AppData/LocalLow/DefaultCompany/ProjectMoon",
                true,
            ),
            ("%USERPROFILE%/AppData/LocalLow/古い名前/Project42", true),
            ("%USERPROFILE%/AppData/LocalLow/NameOnly/ProjectMoon", false),
            ("%LOCALAPPDATA%/DefaultCompany/ProjectMoon", true),
            ("%APPDATA%/CustomProgress", true),
        ] {
            let hint = hints.iter().find(|h| h.path == path).unwrap();
            assert_eq!(hint.can_add, can_add, "{path}");
            assert!(hint.files.is_empty());
        }
        assert!(!hints.iter().any(|h| h.path.contains("Other/Project42")));
        assert!(!hints.iter().any(|h| h.path == "%APPDATA%/ProjectMoon"));
        fs::create_dir(from_log.join("Slots")).unwrap();
        fs::write(from_log.join("Slots/slot01.es3"), b"fixture").unwrap();
        let canonical_data = dunce::canonicalize(&data).unwrap();
        fs::write(
            from_log.join("Player.log"),
            format!("Mono path[0] = '{}/Managed'", canonical_data.display()),
        )
        .unwrap();
        let with_slots = analyze().1;
        let first = with_slots.first().unwrap();
        assert!(first.path.ends_with("Project42/Slots"));
        assert_eq!(first.files, ["slot01.es3"]);
        assert!(first.can_add);
        fs::write(local_product.join("local.sav"), b"fixture").unwrap();
        fs::write(roaming_from_log.join("roaming.sav"), b"fixture").unwrap();
        let with_external_slots = analyze().1;
        assert_eq!(with_external_slots[0].path, "%APPDATA%/CustomProgress");
        assert_eq!(
            with_external_slots[1].path,
            "%LOCALAPPDATA%/DefaultCompany/ProjectMoon"
        );
        for (hint, slot) in with_external_slots.iter().zip(["roaming.sav", "local.sav"]) {
            assert_eq!(hint.files, [slot]);
            assert!(hint.can_add);
        }
        fs::write(exact.join("save.nson"), b"fixture").unwrap();
        for name in ["Custom", "Save"] {
            fs::create_dir(exact.join(name)).unwrap();
            fs::write(exact.join(name).join("Common.es3"), b"fixture").unwrap();
        }
        let exact_hints = analyze().1;
        assert!(exact_hints.first().unwrap().path.ends_with("/Save"));
        assert!(!exact_hints
            .iter()
            .any(|h| h.path.ends_with("Project42/Slots")));
        assert!(exact_hints
            .iter()
            .any(|h| h.path.ends_with("LocalLow/DefaultCompany/ProjectMoon") && h.can_add));
    }
    #[test]
    fn renpy_mirrored_slots_are_detail_candidates_only() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("install");
        let local = root.join("game/saves");
        let roaming = temp.path().join("AppData");
        fs::create_dir_all(&local).unwrap();
        fs::write(local.join("1-1.save"), b"mirrored").unwrap();
        for (name, bytes) in [
            ("Title-123", "mirrored"),
            ("Unrelated", "other"),
            ("tokens", "mirrored"),
        ] {
            let dir = roaming.join("RenPy").join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("1-1.save"), bytes).unwrap();
        }
        let mut hints = Vec::new();
        let found = search(
            &root,
            ".",
            "Ren'Py",
            None,
            &|_| Some(roaming.clone()),
            Some(DetailSearch {
                stop: &|| false,
                hints: &mut hints,
            }),
        );
        assert_eq!(found, ["<GAME>/game/saves"]);
        assert_eq!(hints.len(), 1);
        assert_eq!(hints[0].path, "%APPDATA%/RenPy/Title-123");
        assert_eq!(hints[0].files, ["1-1.save"]);
        assert!(hints[0].can_add);
    }

    #[test]
    fn engine_dictionary_identifies_save_files_and_does_not_mark_runtime_assets() {
        let temp = tempfile::tempdir().unwrap();
        for file in [
            "Save01.rxdata",
            "Save02.rvdata",
            "Save03.rvdata2",
            "Save04.lsd",
            "Actors.rxdata",
            "Map001.rvdata2",
            "file1.rpgsave",
            "file0.rmmzsave",
            "1.sav",
        ] {
            fs::write(temp.path().join(file), b"fixture").unwrap();
        }
        let no_env = &|_: &str| None;
        fs::write(temp.path().join("RPG_RT.exe"), b"fixture").unwrap();
        fs::write(temp.path().join("RPG_RT.ldb"), b"fixture").unwrap();
        fs::write(temp.path().join("RPG_RT.lmt"), b"fixture").unwrap();
        assert_eq!(
            crate::scanner::analyze_directory(temp.path())
                .unwrap()
                .engine,
            "RPG Maker (legacy)"
        );
        let paths = detect_with_environment(temp.path(), ".", "RPG Maker (legacy)", None, no_env);
        assert_eq!(
            paths,
            vec![
                "<GAME>/Save01.rxdata",
                "<GAME>/Save02.rvdata",
                "<GAME>/Save03.rvdata2",
                "<GAME>/Save04.lsd"
            ]
        );
        assert_eq!(
            detect_with_environment(temp.path(), ".", "RPG Maker MV", None, no_env),
            vec!["<GAME>/file1.rpgsave"]
        );
        assert_eq!(
            detect_with_environment(temp.path(), ".", "RPG Maker MZ", None, no_env),
            vec!["<GAME>/file0.rmmzsave"]
        );
        assert_eq!(
            detect_with_environment(temp.path(), ".", "QSP", None, no_env),
            vec!["<GAME>/1.sav"]
        );
        assert!(detect_with_environment(temp.path(), ".", "Unknown", None, no_env).is_empty());
    }

    #[test]
    fn external_dictionary_requires_static_identity_and_existing_directory_without_guessing() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("游戏");
        let profile = temp.path().join("profile");
        fs::create_dir_all(root.join("game")).unwrap();
        fs::create_dir_all(profile.join("RenPy/彼女-1234")).unwrap();
        fs::create_dir_all(profile.join("Godot/app_userdata/星空")).unwrap();
        fs::create_dir_all(profile.join("Studio/星空")).unwrap();
        fs::create_dir_all(root.join("Game_Data")).unwrap();
        fs::create_dir_all(profile.join("AppData/LocalLow/星空社/魔法少女")).unwrap();
        let environment = &|_: &str| Some(profile.clone());
        fs::write(
            root.join("game/options.rpy"),
            "\u{feff}define config.save_directory = u\"彼女-1234\"\n",
        )
        .unwrap();
        assert_eq!(
            detect_with_environment(&root, ".", "Ren'Py", None, environment),
            vec!["%APPDATA%/RenPy/彼女-1234"]
        );
        fs::create_dir_all(root.join("game/saves")).unwrap();
        fs::create_dir_all(root.join("save")).unwrap();
        assert_eq!(
            detect_with_environment(&root, ".", "Ren'Py", None, environment),
            vec!["<GAME>/game/saves", "%APPDATA%/RenPy/彼女-1234"]
        );
        fs::remove_dir(root.join("game/saves")).unwrap();
        fs::remove_dir(root.join("save")).unwrap();
        fs::write(
            root.join("game/options.rpy"),
            "define config.save_directory = title + '-1234'\n",
        )
        .unwrap();
        assert!(detect_with_environment(&root, ".", "Ren'Py", None, environment).is_empty());
        fs::write(
            root.join("project.godot"),
            "[application]\nconfig/name=\"星空\"\n",
        )
        .unwrap();
        assert_eq!(
            detect_with_environment(&root, ".", "Godot", None, environment),
            vec!["%APPDATA%/Godot/app_userdata/星空"]
        );
        fs::write(root.join("project.godot"), "[application]\nconfig/name=\"星空\"\nconfig/use_custom_user_dir=true # static\nconfig/custom_user_dir_name=\"Studio/星空\"\n").unwrap();
        assert_eq!(
            detect_with_environment(&root, ".", "Godot", None, environment),
            vec!["%APPDATA%/Studio/星空"]
        );
        fs::write(root.join("Game_Data/app.info"), "星空社\n魔法少女\n").unwrap();
        assert_eq!(
            detect_with_environment(&root, ".", "Unity", Some("Game.exe"), environment),
            vec!["%USERPROFILE%/AppData/LocalLow/星空社/魔法少女"]
        );
        fs::write(
            root.join("Game_Data/app.info"),
            "DefaultCompany\nNew Unity Project\n",
        )
        .unwrap();
        assert!(
            detect_with_environment(&root, ".", "Unity", Some("Game.exe"), environment).is_empty()
        );
        assert!(identity_path("../wrong").is_none());
        assert!(identity_path("%USERPROFILE%").is_none());
        assert!(identity_path("Microsoft/Windows").is_none());
        assert!(detect_with_environment(&root, ".", "NW.js", None, environment).is_empty());
    }

    #[test]
    fn detects_existing_rpg_unity_and_renpy_folders_preserving_case_and_unicode() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("魔法少女 彼女の冒険");
        for folder in [
            "save",
            "www/Save",
            "saves",
            "SaveData",
            "game/saves",
            "包装/Save_Data",
            "包装/www/save",
        ] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        fs::create_dir_all(root.join("assets/saves")).unwrap();
        fs::write(root.join("SaveGames"), b"not a directory").unwrap();
        assert_eq!(
            detect(&root, "包装"),
            vec![
                "<GAME>/SaveData",
                "<GAME>/game/saves",
                "<GAME>/save",
                "<GAME>/saves",
                "<GAME>/www/Save",
                "<GAME>/包装/Save_Data",
                "<GAME>/包装/www/save"
            ]
        );
        assert!(!valid_detected_path(&root, "<GAME>/../outside"));
        assert!(valid_detected_path(&root, "<GAME>/SaveGames")); // A safe local file, but not a dictionary match.
        assert!(!valid_detected_path(&root, "<GAME>/missing"));
        assert!(!valid_detected_path(&root, "D:/outside/save"));
    }

    #[test]
    fn unity_local_saves_follow_the_selected_executable_without_scanning_other_data_folders() {
        for executable in ["Game.exe", "包装/Game.exe"] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let data = Path::new(executable).parent().unwrap().join("Game_Data");
            for name in ["sAvEdAtA", "Saves", "Assets/SaveData"] {
                fs::create_dir_all(root.join(&data).join(name)).unwrap();
            }
            fs::create_dir_all(root.join("Other_Data/SaveData")).unwrap();
            let marker = root.join(&data).join("sAvEdAtA/slot.dat");
            fs::write(&marker, b"unchanged").unwrap();
            let no_external = &|_: &str| None;
            let expected: Vec<_> = ["Saves", "sAvEdAtA"]
                .into_iter()
                .map(|name| {
                    format!(
                        "<GAME>/{}",
                        path_text(&data.join(name)).unwrap().replace('\\', "/")
                    )
                })
                .collect();
            assert_eq!(
                detect_with_environment(root, ".", "Unity", Some(executable), no_external),
                expected
            );
            for (engine, exe) in [
                ("Unity", None),
                ("Unknown", Some(executable)),
                ("Unity", Some("../Game.exe")),
                ("Unity", Some("Missing.exe")),
                ("Unity", Some("Game.bat")),
            ] {
                assert!(detect_with_environment(root, ".", engine, exe, no_external).is_empty());
            }
            assert_eq!(fs::read(&marker).unwrap(), b"unchanged");
        }
    }

    #[cfg(windows)]
    #[test]
    fn unity_local_saves_refuse_junctions_in_data_and_save_directories() {
        for linked in ["Game_Data", "Game_Data/SaveData"] {
            let temp = tempfile::tempdir().unwrap();
            let outside = tempfile::tempdir().unwrap();
            fs::create_dir_all(outside.path().join("SaveData")).unwrap();
            fs::write(outside.path().join("slot.dat"), b"foreign save").unwrap();
            let link = temp.path().join(linked);
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            let created = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link.to_string_lossy().replace('/', "\\"))
                .arg(outside.path().to_string_lossy().replace('/', "\\"))
                .output()
                .unwrap();
            assert!(
                created.status.success(),
                "{}",
                String::from_utf8_lossy(&created.stderr)
            );
            let found =
                detect_with_environment(temp.path(), ".", "Unity", Some("Game.exe"), &|_| None);
            fs::remove_dir(&link).unwrap();
            assert!(found.is_empty());
            assert_eq!(
                fs::read(outside.path().join("slot.dat")).unwrap(),
                b"foreign save"
            );
        }
    }

    #[test]
    fn missing_folders_are_not_invented_and_wrapper_cannot_escape() {
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir_all(temp.path().join("game")).unwrap();
        assert!(detect(temp.path(), "../outside").is_empty());
        assert!(detect(&temp.path().join("missing"), ".").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn ignores_links_to_external_saves() {
        let temp = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(external.path(), temp.path().join("save")).unwrap();
        assert!(detect(temp.path(), ".").is_empty());
        assert!(!valid_detected_path(temp.path(), "<GAME>/save"));
    }
}
