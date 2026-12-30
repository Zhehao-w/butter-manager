//! Batch imports share the shallow scanner. Only a reviewed, persisted plan moves files.
//! Journals describe this operation, never export or back up the library database.
use crate::db::Database;
use crate::domain::{Error, Game, RegistrationEntry, Result, ScanCandidate, Settings};
use crate::{jobs::Job, paths, scanner};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

#[path = "import_matching.rs"]
mod import_matching;
#[path = "import_recommendations.rs"]
mod import_recommendations;
pub use import_recommendations::MatchIndex;
#[path = "import_memory.rs"]
mod import_memory;
pub use import_memory::{ImportMemory, MemoryProfile};
#[path = "mtool_cleanup.rs"]
mod mtool_cleanup;
#[path = "updater.rs"]
mod updater;
pub use mtool_cleanup::{CleanupJournal, CleanupView, MtoolBundle};
#[cfg(test)]
#[path = "updater_test.rs"]
mod updater_test;
pub use updater::{GameIdentity, IdentityChange, UpdateData, VersionConfig, VersionHistory};
fn default_preserve() -> bool {
    true
}
#[cfg(test)]
thread_local! { static FAIL_CHECKPOINT: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) }; }

fn invalid(message: impl Into<String>) -> Error {
    Error::Validation(message.into())
}

const JOURNAL_LIMIT: u64 = 16 * 1024 * 1024;

fn write_synced_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut writer = BufWriter::with_capacity(64 * 1024, File::create(path)?);
    serde_json::to_writer(&mut writer, value).map_err(|e| invalid(e.to_string()))?;
    writer.flush()?;
    writer.get_ref().sync_all()?;
    Ok(())
}
fn stopped(job: &Job) -> Result<()> {
    if job.stop() {
        Err(invalid("已停止；成功项保留，未完成项可继续或撤回"))
    } else {
        Ok(())
    }
}
fn check_item_idle(paths: &[PathBuf], job: &Job) -> Result<()> {
    job.activity_phase("检查游戏运行状态");
    crate::runtime::ensure_processes_idle_controlled(paths, &|| job.stop())
}
fn check_stage_idle(paths: &[PathBuf], lightweight: bool) -> Result<()> {
    if lightweight {
        crate::runtime::ensure_processes_idle(paths)
    } else {
        crate::runtime::ensure_paths_idle(paths)
    }
}
fn overlaps(a: &Path, b: &Path) -> Result<bool> {
    let a = PathBuf::from(paths::path_key(a)?);
    let b = PathBuf::from(paths::path_key(b)?);
    Ok(a.starts_with(&b) || b.starts_with(&a))
}
fn source_is_registered(source: &Path, games: &[Game]) -> bool {
    games
        .iter()
        .any(|game| overlaps(source, Path::new(&game.install_path)).unwrap_or(true))
}
fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn checked_dir(path: &Path) -> Result<PathBuf> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || scanner::is_link(&metadata) {
        return Err(invalid("目录不存在或是链接目录"));
    }
    Ok(dunce::canonicalize(path)?)
}
pub fn folder_name(name: &str) -> Result<()> {
    let base = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if name.is_empty()
        || name != name.trim()
        || name.ends_with('.')
        || name == "."
        || name == ".."
        || name.chars().any(|c| c < ' ' || "<>:\"/\\|?*".contains(c))
        || name.to_ascii_lowercase().starts_with(".butter-import-")
        || name.to_ascii_lowercase().starts_with(".bm-")
        || [
            "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
            "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        ]
        .contains(&base.as_str())
    {
        return Err(invalid(
            "目标名称必须是一个有效文件夹名称，不能含路径或保留名称",
        ));
    }
    Ok(())
}

#[derive(Clone, Serialize)]
pub struct Match {
    pub id: String,
    pub title: String,
    pub version: String,
    pub path: String,
    pub reason: String,
    pub auto_associate: bool,
    pub remembered: bool,
}
#[cfg(test)]
pub fn matches(candidate: &ScanCandidate, games: &[Game]) -> Vec<Match> {
    MatchIndex::new(games).matches(candidate, &|| false)
}

pub fn analyze(job: &Arc<Job>, sources: &[String], workers: usize) -> Result<()> {
    job.stage("分析待导入目录", sources.len());
    let next = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..workers.clamp(1, 4) {
            scope.spawn(|| loop {
                if job.stop() {
                    break;
                }
                let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let Some(source) = sources.get(i) else { break };
                let path = Path::new(source);
                let result = (|| -> Result<_> {
                    let source_id = identity(path)?;
                    let mut candidate =
                        scanner::analyze_quick_controlled(path, &|| job.stop(), &|p| {
                            job.progress(source, p)
                        })?;
                    candidate.bundled_mtool = mtool_cleanup::detect(path, &|| job.stop());
                    require_identity(path, Some(&source_id))?;
                    candidate.import_source_id = Some(source_id);
                    Ok(candidate)
                })();
                match result {
                    Ok(candidate) => job.publish(candidate),
                    Err(e) => {
                        if let Ok(mut c) = scanner::pending_candidate(Path::new(source)) {
                            c.status = "error".into();
                            c.warnings.push(e.to_string());
                            job.publish(c);
                        }
                    }
                }
                job.completed_one(source);
            });
        }
    });
    Ok(())
}

pub(crate) fn reuse_analysis(
    sources: &mut Vec<String>,
    previous: Option<&Job>,
    retained: Vec<String>,
) -> Vec<ScanCandidate> {
    let mut seen: HashSet<_> = sources.iter().cloned().collect();
    let previous = previous.filter(|job| job.kind == "import_analysis" && !job.is_active());
    let mut cached = Vec::new();
    for source in retained {
        if !seen.insert(source.clone()) {
            continue;
        }
        if let Some(candidate) =
            previous
                .and_then(|job| job.candidate(&source))
                .filter(|candidate| {
                    candidate.status == "ready"
                        && candidate.import_source_id.as_ref().is_some_and(|id| {
                            require_identity(Path::new(&source), Some(id)).is_ok()
                        })
                })
        {
            cached.push(candidate);
        } else {
            sources.push(source);
        }
    }
    cached
}

#[derive(Clone, Default, Deserialize, Serialize)]
pub struct TagChanges {
    pub added: Vec<crate::domain::LibraryTag>,
    pub removed: Vec<String>,
    #[serde(default)]
    pub removed_ids: Vec<String>,
}

#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
struct TagPreview {
    added: Vec<String>,
    removed: Vec<String>,
}

impl TagChanges {
    fn preview(
        &self,
        game: Option<&Game>,
        labels: Option<&crate::folder_tags::FolderTags>,
    ) -> Result<(TagPreview, usize)> {
        let mut before = std::collections::BTreeMap::new();
        let mut after = std::collections::BTreeMap::new();
        if let Some(g) = game {
            for tag in &g.tags {
                let key = paths::normalize_alias(&tag.name);
                before.insert(key.clone(), tag.name.clone());
                if !g.auto_tag_ids.contains(&tag.id) && !self.removed_ids.contains(&tag.id) {
                    after.insert(key, tag.name.clone());
                }
            }
        }
        let removed = self
            .removed
            .iter()
            .map(|n| crate::db::tag_name(n).map(|(_, k)| k))
            .collect::<Result<HashSet<_>>>()?;
        if let Some(labels) = labels {
            for name in &labels.tags {
                let key = paths::normalize_alias(name);
                if !removed.contains(&key)
                    && !game.is_some_and(|g| g.ignored_folder_tags.contains(&key))
                {
                    after.entry(key).or_insert_with(|| name.clone());
                }
            }
        }
        for tag in &self.added {
            let (name, key) = crate::db::tag_name(&tag.name)?;
            after.insert(key, name.to_owned());
        }
        let added = after
            .iter()
            .filter(|(k, _)| !before.contains_key(*k))
            .map(|(_, v)| v.clone())
            .collect();
        let removed = before
            .into_iter()
            .filter(|(k, _)| !after.contains_key(k))
            .map(|(_, v)| v)
            .collect();
        Ok((TagPreview { added, removed }, after.len()))
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Selection {
    #[serde(default)]
    pub tag_changes: Option<TagChanges>,
    /// Missing in older journals/callers: inherit an update's saved strategy.
    #[serde(default)]
    pub mtool_strategy: Option<crate::domain::MToolStrategy>,
    pub source: String,
    pub title: String,
    pub target_name: String,
    pub version: String,
    pub engine: String,
    /// Distinguish an explicit Unknown choice from an unidentified update package.
    #[serde(default)]
    pub engine_override: bool,
    // Preserve manual choices when reopening a plan for editing.
    #[serde(default)]
    pub version_manual: bool,
    #[serde(default)]
    pub strategy_manual: bool,
    pub executable: String,
    /// Update-only overrides; absent values inherit the previous configuration.
    #[serde(default)]
    pub working_directory: Option<String>,
    /// Omitted/null inherits on updates; an empty string clears arguments.
    #[serde(default)]
    pub launch_arguments: Option<String>,
    /// An explicit empty string selects automatic loader detection.
    #[serde(default)]
    pub mtool_loader: Option<String>,
    #[serde(default)]
    pub external_player: Option<crate::domain::ExternalPlayer>,
    pub mtool: bool,
    pub existing_id: Option<String>,
    #[serde(default)]
    pub remember_association: bool,
    #[serde(default)]
    pub new_override: bool,
    #[serde(default = "default_preserve")]
    pub preserve_saves: bool,
    #[serde(default)]
    pub saves_confirmed: bool,
    #[serde(default)]
    pub cleanup_mtool: bool,
}
#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
struct Entry {
    path: String,
    directory: bool,
    bytes: u64,
    modified: u128,
}
fn inventory(root: &Path, job: &Job) -> Result<Vec<Entry>> {
    checked_dir(root)?;
    let mut entries = vec![];
    let mut queue = vec![root.to_path_buf()];
    while let Some(dir) = queue.pop() {
        stopped(job)?;
        job.progress(&root.display().to_string(), &dir);
        for entry in fs::read_dir(&dir)? {
            stopped(job)?;
            let path = entry?.path();
            let metadata = fs::symlink_metadata(&path)?;
            if scanner::is_link(&metadata) || (!metadata.is_file() && !metadata.is_dir()) {
                return Err(invalid(format!(
                    "特殊文件或链接需手工处理：{}",
                    path.display()
                )));
            }
            let relative =
                paths::path_text(path.strip_prefix(root).map_err(|_| invalid("目录越界"))?)?;
            paths::relative_path(&relative)?;
            entries.push(Entry {
                path: relative,
                directory: metadata.is_dir(),
                bytes: if metadata.is_file() {
                    metadata.len()
                } else {
                    0
                },
                modified: if metadata.is_file() {
                    metadata
                        .modified()?
                        .duration_since(UNIX_EPOCH)
                        .map_err(|_| invalid("文件时间不可读"))?
                        .as_nanos()
                } else {
                    0
                },
            });
            if entries.len() > 1_000_000 {
                return Err(invalid("单个游戏超过文件数量上限"));
            }
            if metadata.is_dir() {
                queue.push(path);
            }
        }
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}
fn unchanged(root: &Path, expected: &[Entry], job: &Job) -> Result<()> {
    if inventory(root, job)? != expected {
        return Err(invalid("目录内容在生成计划后已变化；保留文件，请重新检查"));
    }
    Ok(())
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Item {
    #[serde(default)]
    tag_preview: TagPreview,
    pub selection: Selection,
    #[serde(default)]
    association_memory: Option<MemoryProfile>,
    pub target: String,
    pub bytes: u64,
    pub files: usize,
    pub state: String,
    #[serde(default)]
    completed_at_ms: Option<u64>,
    pub error: Option<String>,
    pub registered_id: Option<String>,
    pub cross_volume: bool,
    pub blockers: Vec<String>,
    #[serde(default)]
    pub update: Option<UpdateData>,
    #[serde(default)]
    pub mtool_cleanup: Option<CleanupJournal>,
    #[serde(default)]
    basic_transfer: bool,
    candidate: ScanCandidate,
    #[serde(skip)]
    manifest: Arc<Vec<Entry>>,
    game_id: String,
    source_id: String,
    payload_id: Option<String>,
}
impl Item {
    pub(crate) fn folder_labels(&self) -> &[String] {
        self.candidate.folder_tags.as_ref().map_or(&[], |f| &f.tags)
    }
    fn terminal(&self) -> bool {
        matches!(
            self.state.as_str(),
            "completed" | "withdrawn" | "rolled_back"
        )
    }

    pub(crate) fn cleanup_pending(&self) -> bool {
        self.state == "completed" && self.mtool_cleanup.as_ref().is_some_and(|c| c.pending())
    }
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Plan {
    pub id: String,
    pub root: String,
    pub status: String,
    pub items: Vec<Item>,
    settings: Settings,
    root_id: String,
}
#[derive(Clone, Serialize)]
pub struct PlanView {
    pub id: String,
    pub root: String,
    pub status: String,
    pub items: Vec<ItemView>,
    pub recorded_at_ms: Option<u64>,
}
#[derive(Clone, Serialize)]
pub struct ItemView {
    tag_preview: TagPreview,
    pub selection: Selection,
    pub import_source_id: String,
    pub target: String,
    pub bytes: u64,
    pub files: usize,
    pub state: String,
    pub completed_at_ms: Option<u64>,
    pub error: Option<String>,
    pub registered_id: Option<String>,
    pub cross_volume: bool,
    pub blockers: Vec<String>,
    pub update: Option<UpdateData>,
    pub rollback_blocker: Option<&'static str>,
    pub mtool_cleanup: Option<CleanupView>,
}
impl Plan {
    fn check_rename_paths(&self, data: &Path, withdraw: bool) -> Result<()> {
        let paths: Vec<_> = self
            .items
            .iter()
            .filter(|item| !item.terminal() || (!withdraw && item.cleanup_pending()))
            .flat_map(|item| {
                [
                    item.selection.source.as_str(),
                    &item.target,
                    updater::planned_target(item),
                ]
            })
            .map(Path::new)
            .collect();
        if paths.is_empty() {
            return Ok(());
        }
        crate::maintenance::check_rename_paths(data, &paths)
    }

    pub(crate) fn affected_update_games(&self) -> impl Iterator<Item = &str> {
        self.items
            .iter()
            .filter(|item| !item.terminal())
            .filter_map(|item| item.selection.existing_id.as_deref())
    }

    fn view(&self) -> PlanView {
        PlanView {
            id: self.id.clone(),
            root: self.root.clone(),
            status: self.status.clone(),
            recorded_at_ms: None,
            items: self
                .items
                .iter()
                .map(|i| ItemView {
                    tag_preview: i.tag_preview.clone(),
                    selection: i.selection.clone(),
                    import_source_id: i.source_id.clone(),
                    target: updater::planned_target(i).to_owned(),
                    bytes: i.bytes,
                    files: i.files,
                    state: i.state.clone(),
                    completed_at_ms: i.completed_at_ms,
                    error: i.error.clone(),
                    registered_id: i.registered_id.clone(),
                    cross_volume: i.cross_volume,
                    blockers: i.blockers.clone(),
                    update: i.update.clone(),
                    rollback_blocker: None,
                    mtool_cleanup: i.mtool_cleanup.as_ref().map(CleanupJournal::view),
                })
                .collect(),
        }
    }
}
pub struct ImportStore {
    directory: PathBuf,
    plans: Mutex<HashMap<String, Plan>>,
    recovery_issues: Vec<RecoveryIssue>,
}
#[derive(Clone, Serialize)]
pub struct RecoveryIssue {
    pub record: String,
    pub message: String,
}
impl ImportStore {
    pub fn open(directory: PathBuf) -> Result<Self> {
        fs::create_dir_all(&directory)?;
        let mut plans = HashMap::new();
        let mut recovery_issues = vec![];
        for file in fs::read_dir(&directory)? {
            let path = match file {
                Ok(file) => file.path(),
                Err(error) => {
                    recovery_issues.push(RecoveryIssue {
                        record: "导入记录文件夹".into(),
                        message: error.to_string(),
                    });
                    continue;
                }
            };
            if path.extension().is_some_and(|e| e == "json") {
                let loaded = (|| -> Result<Plan> {
                    let metadata = fs::symlink_metadata(&path)?;
                    if scanner::is_link(&metadata) || !metadata.is_file() {
                        return Err(invalid("导入记录不能是链接或目录"));
                    }
                    if metadata.len() > JOURNAL_LIMIT {
                        return Err(invalid("导入记录超过读取上限"));
                    }
                    let mut plan: Plan = serde_json::from_reader(BufReader::with_capacity(
                        64 * 1024,
                        File::open(&path)?,
                    ))
                    .map_err(|e| invalid(format!("导入记录无法读取：{}：{e}", path.display())))?;
                    uuid::Uuid::parse_str(&plan.id).map_err(|_| invalid("无效的导入记录"))?;
                    if path.file_stem().and_then(|s| s.to_str()) != Some(plan.id.as_str())
                        || !matches!(
                            plan.status.as_str(),
                            "preview"
                                | "running"
                                | "interrupted"
                                | "cancelled"
                                | "failed"
                                | "completed"
                                | "withdrawing"
                                | "withdrawn"
                        )
                    {
                        return Err(invalid("导入记录身份或状态无效"));
                    }
                    if plan.status == "running" {
                        plan.status = "interrupted".into();
                    }
                    for (index, item) in plan.items.iter_mut().enumerate() {
                        if !matches!(
                            item.state.as_str(),
                            "pending"
                                | "moving"
                                | "copying"
                                | "staged"
                                | "publishing"
                                | "registering"
                                | "cleanup"
                                | "removing_source"
                                | "finishing"
                                | "completed"
                                | "withdrawn"
                                | "update_snapshot"
                                | "update_copy"
                                | "update_ready"
                                | "update_isolate"
                                | "update_publish"
                                | "update_restore"
                                | "update_commit"
                                | "update_cleanup"
                                | "update_recycle"
                                | "update_finish"
                                | "update_identity"
                                | "update_returned"
                                | "update_returning"
                                | "rollback_snapshot"
                                | "rollback_retrieve"
                                | "rollback_copy"
                                | "rollback_restore"
                                | "rollback_isolate"
                                | "rollback_publish"
                                | "rollback_commit"
                                | "rollback_cleanup"
                                | "rollback_identity"
                                | "rolled_back"
                        ) {
                            return Err(invalid("导入项目状态无法识别"));
                        }
                        if item.blockers.is_empty() && !item.terminal() {
                            item.manifest = Self::read_manifest(&directory, &plan.id, index)?;
                        }
                        updater::validate_record(&plan.id, &plan.root, index, item)?;
                        mtool_cleanup::validate_journal(item)?;
                    }
                    Ok(plan)
                })();
                match loaded {
                    Ok(plan) => {
                        plans.insert(plan.id.clone(), plan);
                    }
                    Err(error) => recovery_issues.push(RecoveryIssue {
                        record: path
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned(),
                        message: error.to_string(),
                    }),
                }
            }
        }
        Ok(Self {
            directory,
            plans: Mutex::new(plans),
            recovery_issues,
        })
    }
    pub fn recovery_issues(&self) -> &[RecoveryIssue] {
        &self.recovery_issues
    }
    pub fn ensure_recovery_clear(&self) -> Result<()> {
        if !self.recovery_issues.is_empty() {
            return Err(invalid(
                "部分导入记录无法读取，文件已保留；请先在导入页查看恢复提示",
            ));
        }
        Ok(())
    }
    fn read_manifest(directory: &Path, id: &str, index: usize) -> Result<Arc<Vec<Entry>>> {
        let path = directory.join(format!("{id}-{index}.manifest"));
        let metadata = fs::symlink_metadata(&path)?;
        if scanner::is_link(&metadata) || !metadata.is_file() {
            return Err(invalid("导入文件清单不能是链接或目录"));
        }
        if metadata.len() > 256 * 1024 * 1024 {
            return Err(invalid("导入文件清单超过读取上限"));
        }
        let entries: Vec<Entry> =
            serde_json::from_reader(BufReader::with_capacity(64 * 1024, File::open(path)?))
                .map_err(|error| invalid(error.to_string()))?;
        let mut seen = HashSet::new();
        for entry in &entries {
            let relative = paths::relative_path(&entry.path)?;
            if !seen.insert(paths::path_key(&relative)?) {
                return Err(invalid("导入文件清单包含重复路径"));
            }
        }
        Ok(Arc::new(entries))
    }

    pub fn views(&self) -> Vec<PlanView> {
        let mut views = self
            .plans
            .lock()
            .unwrap()
            .values()
            .map(|plan| {
                let mut view = plan.view();
                view.recorded_at_ms =
                    fs::metadata(self.directory.join(format!("{}.json", plan.id)))
                        .and_then(|metadata| metadata.modified())
                        .ok()
                        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                        .map(|duration| duration.as_millis() as u64);
                view
            })
            .collect::<Vec<_>>();
        views.sort_by(|a, b| a.id.cmp(&b.id));
        views
    }

    pub(crate) fn history_views(
        &self,
        latest_updates: &HashMap<String, crate::db::LatestUpdate>,
    ) -> Vec<PlanView> {
        let mut views = self.views();
        let recycled = views
            .iter()
            .any(|plan| {
                plan.items
                    .iter()
                    .any(|item| item.update.is_some() && item.state == "completed")
            })
            .then(|| self.recycled_versions().ok())
            .flatten();
        for view in &mut views {
            for (index, item) in view.items.iter_mut().enumerate() {
                if let Some(update) = &mut item.update {
                    if item.state != "completed" {
                        update.rollback_available = false;
                        continue;
                    }
                    let latest = item
                        .selection
                        .existing_id
                        .as_ref()
                        .and_then(|id| latest_updates.get(id));
                    let operation = format!("{}:{index}", view.id);
                    item.rollback_blocker =
                        match latest.filter(|entry| entry.operation == operation) {
                            None => Some("只能回退最近一次尚未回退的更新。"),
                            Some(entry)
                                if paths::path_key(Path::new(&entry.path)).ok()
                                    != paths::path_key(Path::new(&item.target)).ok() =>
                            {
                                Some("游戏目录已变更，无法按原路径回退。")
                            }
                            Some(entry) => match &recycled {
                                Some(entries) => match entries.get(&update.old_id) {
                                    Some(previous) => update.rollback_blocker(
                                        &item.selection,
                                        &entry.config,
                                        previous,
                                    ),
                                    None => Some("旧版本不在回收站，无法回退。"),
                                },
                                None => Some("无法确认回收站中的旧版本。"),
                            },
                        };
                    update.rollback_available = item.rollback_blocker.is_none();
                }
            }
        }
        views
    }
    pub fn has_pending_files(&self) -> bool {
        !self.recovery_issues.is_empty()
            || self.plans.lock().unwrap().values().any(|p| {
                p.items.iter().any(|i| {
                    !matches!(
                        i.state.as_str(),
                        "pending" | "completed" | "withdrawn" | "rolled_back"
                    )
                })
            })
    }
    pub fn blocks_game(&self, game: &Game) -> bool {
        !self.recovery_issues.is_empty()
            || self.plans.lock().unwrap().values().any(|plan| {
                plan.items.iter().any(|item| {
                    !matches!(
                        item.state.as_str(),
                        "pending" | "completed" | "withdrawn" | "rolled_back"
                    ) && [
                        item.target.as_str(),
                        item.selection.source.as_str(),
                        updater::planned_target(item),
                    ]
                    .iter()
                    .any(|path| {
                        overlaps(Path::new(&game.install_path), Path::new(path)).unwrap_or(true)
                    })
                })
            })
    }
    pub fn get(&self, id: &str) -> Result<Plan> {
        self.plans
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| invalid("导入计划已失效"))
    }
    fn save(&self, plan: &Plan) -> Result<()> {
        uuid::Uuid::parse_str(&plan.id).map_err(|_| invalid("无效的导入记录"))?;
        let temp = self.directory.join(format!("{}.tmp", plan.id));
        let target = self.directory.join(format!("{}.json", plan.id));
        write_synced_json(&temp, plan)?;
        // Leave room for per-item checkpoints before accepting a new batch.
        let limit = if plan.status == "preview" {
            JOURNAL_LIMIT - 2 * 1024 * 1024
        } else {
            JOURNAL_LIMIT
        };
        if fs::metadata(&temp)?.len() > limit {
            fs::remove_file(temp)?;
            return Err(invalid("导入记录过大，请减少选择项并分批导入"));
        }
        // Immutable inventories are written once. State checkpoints stay small even for large batches.
        for (index, item) in plan.items.iter().enumerate() {
            let path = self.directory.join(format!("{}-{index}.manifest", plan.id));
            if !item.manifest.is_empty()
                && !exists(&path)?
                && (item.update.is_some()
                    || !matches!(item.state.as_str(), "completed" | "withdrawn"))
            {
                let temp = path.with_extension("manifest.tmp");
                write_synced_json(&temp, &item.manifest)?;
                fs::rename(temp, path)?;
            }
        }
        fs::rename(temp, target)?;
        let mut saved = plan.clone();
        for (index, item) in saved.items.iter_mut().enumerate() {
            if item.terminal() {
                item.manifest = Arc::new(vec![]);
                if item.update.is_none() {
                    let path = self.directory.join(format!("{}-{index}.manifest", plan.id));
                    if exists(&path)? {
                        fs::remove_file(path)?;
                    }
                }
            }
        }
        self.plans.lock().unwrap().insert(plan.id.clone(), saved);
        Ok(())
    }
    pub fn discard_preview(&self, id: &str) -> Result<()> {
        self.ensure_recovery_clear()?;
        let plan = self.get(id)?;
        if plan.items.iter().any(|i| i.state != "pending") {
            return Err(invalid("已有文件操作，请使用撤回未完成项"));
        }
        fs::remove_file(self.directory.join(format!("{id}.json")))?;
        for index in 0..plan.items.len() {
            let path = self.directory.join(format!("{id}-{index}.manifest"));
            if exists(&path)? {
                fs::remove_file(path)?;
            }
        }
        self.plans.lock().unwrap().remove(id);
        Ok(())
    }
    pub fn prepare(
        &self,
        job: &Arc<Job>,
        settings: Settings,
        candidates: Vec<ScanCandidate>,
        selections: Vec<Selection>,
        games: &[Game],
    ) -> Result<()> {
        self.prepare_with_memories(job, settings, candidates, selections, games, &[])
    }

    pub fn prepare_with_memories(
        &self,
        job: &Arc<Job>,
        settings: Settings,
        candidates: Vec<ScanCandidate>,
        selections: Vec<Selection>,
        games: &[Game],
        memories: &[ImportMemory],
    ) -> Result<()> {
        self.ensure_recovery_clear()?;
        let root = checked_dir(Path::new(&settings.game_root))?;
        let mut plan = Plan {
            id: job.id.clone(),
            root: paths::path_text(&root)?,
            status: "preview".into(),
            items: vec![],
            settings: settings.clone(),
            root_id: identity(&root)?,
        };
        let mut sources: Vec<PathBuf> = vec![];
        let mut targets = HashSet::new();
        let mut updating = HashSet::new();
        let keywords = crate::folder_tags::Keywords::new(&settings.custom_tag_keywords);
        let mut matching = MatchIndex::build(games, memories, &keywords);
        job.stage("检查文件与生成导入更新计划", selections.len());
        for (mut selection, mut candidate) in selections.into_iter().zip(candidates) {
            stopped(job)?;
            let source = checked_dir(Path::new(&selection.source))?;
            let source_id = identity(&source)?;
            if candidate
                .import_source_id
                .as_ref()
                .is_some_and(|id| id != &source_id)
            {
                return Err(invalid(
                    "导入来源目录已被替换，请重新添加该目录并确认游戏关联",
                ));
            }
            let mut blockers = vec![];
            let existing = selection
                .existing_id
                .as_ref()
                .and_then(|id| games.iter().find(|g| &g.id == id));
            // Missing changes in older journals must never clear existing tags on recovery.
            let changes = selection
                .tag_changes
                .get_or_insert_with(TagChanges::default);
            let (tag_preview, count) = changes.preview(existing, candidate.folder_tags.as_ref())?;
            if count > 32 || changes.added.len() > 32 {
                blockers.push("每个游戏最多关联 32 个标签，请移除多余的标签".into());
            }
            if selection.engine == "Unknown" && !selection.engine_override {
                if candidate.engine != "Unknown"
                    && candidate
                        .executables
                        .first()
                        .is_some_and(|e| e.relative_path == selection.executable)
                {
                    selection.engine = candidate.engine.clone();
                } else if let Some(game) = existing {
                    selection.engine = game.engine.clone();
                }
            }
            if selection.existing_id.is_some() && existing.is_none() {
                blockers.push("关联的游戏已不存在，请重新选择".into());
            }
            let name_ok = folder_name(&selection.target_name).is_ok();
            if !name_ok {
                blockers.push("目标文件夹名称无效".into());
            }
            let target = if name_ok {
                root.join(&selection.target_name)
            } else {
                root.join("无效目标")
            };
            if overlaps(&source, &root)? {
                blockers.push("来源与游戏库目录重叠；库内游戏请使用扫描入库".into());
            }
            for protected in [
                Some(self.directory.parent().unwrap().to_path_buf()),
                std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(Path::to_path_buf)),
                if settings.mtool_root.is_empty() {
                    None
                } else {
                    Some(crate::deletion::absolute_path(Path::new(
                        &settings.mtool_root,
                    ))?)
                },
            ]
            .into_iter()
            .flatten()
            {
                if overlaps(&source, &protected)? {
                    blockers.push("来源与应用资料、程序或公共 MTool 目录重叠".into());
                }
            }
            for other in &sources {
                if overlaps(&source, other)? {
                    blockers.push("批量来源目录重复或互相包含".into());
                }
            }
            sources.push(source.clone());
            if !targets.insert(paths::path_key(&target)?) {
                blockers.push("批量目标文件夹重名".into());
            }
            if let Some(game) = existing {
                if !updating.insert(game.id.clone()) {
                    blockers.push("同一游戏不能在一份计划中更新两次".into());
                }
                if paths::path_key(&target)? != paths::path_key(Path::new(&game.install_path))?
                    && (exists(&target)?
                        || games.iter().any(|g| {
                            paths::path_key(Path::new(&g.install_path)).ok()
                                == paths::path_key(&target).ok()
                        }))
                {
                    blockers.push("新版本目标目录已存在；不会覆盖其他目录".into());
                }
            }
            if existing.is_none()
                && (exists(&target)?
                    || games.iter().any(|g| {
                        paths::path_key(Path::new(&g.install_path)).ok()
                            == paths::path_key(&target).ok()
                    }))
            {
                blockers.push("目标目录或游戏库记录已存在；不会覆盖".into());
            }
            if source_is_registered(&source, games) {
                blockers.push(
                    "来源已在游戏库中登记，或包含已登记目录；请使用扫描入库或目录关联".into(),
                );
            }
            if selection.existing_id.is_none()
                && !selection.new_override
                && !matching.matches(&candidate, &|| job.stop()).is_empty()
            {
                blockers.push("名称匹配到已有游戏；请先关联或明确选择改为新游戏".into());
            }
            if selection.title.trim().is_empty() {
                blockers.push("游戏名称不能为空".into());
            }
            if selection.mtool
                && !settings.mtool_root.is_empty()
                && !Path::new(&settings.mtool_root).is_dir()
            {
                blockers.push("公共 MTool 目录不可用，请重新配置或恢复工具目录".into());
            }
            if selection.mtool
                && !Path::new(&selection.executable)
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
            {
                blockers.push("MTool 需要游戏 EXE；文档请使用直接启动".into());
            }
            if selection.engine == "QSP" && selection.external_player.is_none() {
                selection.external_player = crate::external_player::qsp_config(&candidate);
            }
            let launch_check = if let Some(config) = &selection.external_player {
                if selection.mtool {
                    blockers.push("QSP 外部播放器不能同时使用 MTool".into());
                }
                if config.game_file.is_none() {
                    blockers.push("请选择 QSP 主游戏文件".into());
                }
                selection.engine = "QSP".into();
                crate::external_player::validate(
                    &source,
                    if selection.executable.is_empty() {
                        None
                    } else {
                        Some(&selection.executable)
                    },
                    config,
                )
            } else {
                paths::launch_file(&source, &selection.executable).map(|_| ())
            };
            if let Err(e) = crate::launch_arguments::parse(
                selection.launch_arguments.as_deref().unwrap_or_default(),
            ) {
                blockers.push(e.to_string());
            }
            if let Err(e) = launch_check {
                blockers.push(e.to_string());
            }
            selection.version = if selection.version.trim().is_empty() || selection.version == "-" {
                "Unknown".into()
            } else {
                selection.version.trim().into()
            };
            selection.source = paths::path_text(&source)?;
            candidate.bundled_mtool = mtool_cleanup::detect(&source, &|| job.stop());
            let cleanup = if selection.cleanup_mtool {
                match mtool_cleanup::prepare(&source, &candidate.bundled_mtool, job) {
                    Ok(cleanup) => Some(cleanup),
                    Err(error) => {
                        blockers.push(error.to_string());
                        None
                    }
                }
            } else {
                None
            };
            let manifest = if blockers.is_empty() {
                inventory(&source, job)?
            } else {
                vec![]
            };
            let bytes = manifest.iter().map(|e| e.bytes).sum();
            let files = manifest.iter().filter(|e| !e.directory).count();
            let cross_volume = volume(&source)? != volume(&root)?;
            let update = if let Some(game) = existing {
                let quarantine = compact_stage_path(&plan.root, &plan.id, plan.items.len());
                match self.prepare_update(
                    game,
                    &selection,
                    &settings,
                    games,
                    job,
                    (bytes, &quarantine),
                ) {
                    Ok(update) => Some(update),
                    Err(error) => {
                        blockers.push(error.to_string());
                        None
                    }
                }
            } else {
                None
            };
            let association_memory = if selection.remember_association {
                let profile = MemoryProfile::from_candidate(&candidate, &selection.executable);
                if existing.is_none() || selection.new_override {
                    blockers.push("只能记住已选择的已有游戏关联；新游戏请取消记住关联".into());
                }
                if profile.is_none() {
                    blockers
                        .push("来源名称过于通用或信息不足，无法记住；请取消记住本次关联".into());
                }
                profile
            } else {
                None
            };
            // Recovery uses the confirmed selection, not the scan's launcher suggestions.
            candidate.executables.clear();
            candidate.bats.clear();
            candidate.save_hints.clear();
            candidate.warnings.clear();
            plan.items.push(Item {
                tag_preview,
                association_memory,
                basic_transfer: true,
                selection,
                target: existing.map_or_else(
                    || paths::path_text(&target),
                    |game| Ok(game.install_path.clone()),
                )?,
                bytes,
                files,
                state: "pending".into(),
                completed_at_ms: None,
                error: None,
                registered_id: None,
                cross_volume,
                blockers,
                update,
                mtool_cleanup: cleanup,
                candidate,
                manifest: Arc::new(manifest),
                game_id: existing
                    .map(|g| g.id.clone())
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                source_id,
                payload_id: None,
            });
            job.completed_one(&paths::path_text(&source)?);
            let item = plan.items.last_mut().unwrap();
            let config = updater::configuration(item)?;
            if config.launch_type == "MTOOL"
                && config.mtool_strategy == crate::domain::MToolStrategy::Bakin
            {
                if let Err(error) = crate::launcher::bakin_launcher_file(&settings) {
                    item.blockers.push(error.to_string());
                }
            }
        }
        let needed: u64 = plan
            .items
            .iter()
            .filter(|i| i.blockers.is_empty())
            .map(|i| {
                i.update
                    .as_ref()
                    .map_or(if i.cross_volume { i.bytes } else { 0 }, |u| {
                        u.required_bytes
                    })
            })
            .sum();
        if let Some(available) = free_space(&root)? {
            if available < needed {
                for item in &mut plan.items {
                    if item.cross_volume || item.update.is_some() {
                        item.blockers.push("目标磁盘可用空间不足".into());
                    }
                }
            }
        }
        stopped(job)?;
        plan.check_rename_paths(self.directory.parent().unwrap(), false)?;
        self.save(&plan)
    }
    pub fn apply(
        &self,
        id: &str,
        job: &Arc<Job>,
        database: &Arc<Mutex<Database>>,
        check_cleanup_idle: impl Fn(&Game) -> Result<()>,
    ) -> Result<Vec<String>> {
        self.ensure_recovery_clear()?;
        let mut plan = self.get(id)?;
        plan.check_rename_paths(self.directory.parent().unwrap(), false)?;
        let settings = database.lock().unwrap().settings()?;
        let unfinished = plan.items.iter().any(|item| !item.terminal());
        if unfinished
            && (settings.game_root != plan.settings.game_root
                || settings.mtool_root != plan.settings.mtool_root
                || settings.mtool_injector != plan.settings.mtool_injector
                || settings.mtool_runtime != plan.settings.mtool_runtime)
        {
            return Err(invalid(
                "相关设置已改变，计划不能继续，请撤回未完成项并重新生成",
            ));
        }
        if plan.items.iter().any(|i| !i.blockers.is_empty()) {
            return Err(invalid("计划存在冲突，请返回调整，重新生成"));
        }
        // Pending previews allow library maintenance. Recheck their sources against the
        // current records before writing manifests or moving any item in the batch.
        let games = database.lock().unwrap().games()?;
        let mut library_tags = None;
        for item in plan.items.iter().filter(|item| item.state == "pending") {
            updater::check_identity_target(item, false, &database.lock().unwrap())?;
            if let Some(changes) = &item.selection.tag_changes {
                if let Some(id) = &item.selection.existing_id {
                    let game = games.iter().find(|g| &g.id == id);
                    let (preview, count) =
                        changes.preview(game, item.candidate.folder_tags.as_ref())?;
                    if count > 32 || preview != item.tag_preview {
                        return Err(invalid("游戏标签已变化，请返回调整并重新生成导入计划"));
                    }
                }
                for tag in changes.added.iter().filter(|tag| !tag.id.is_empty()) {
                    if library_tags.is_none() {
                        library_tags = Some(database.lock().unwrap().library_tags()?);
                    }
                    if !library_tags.as_ref().is_some_and(|tags| tags.contains(tag)) {
                        return Err(invalid("所选标签已更名或删除，请重新确认导入计划"));
                    }
                }
            }
            if source_is_registered(Path::new(&item.selection.source), &games) {
                return Err(invalid(
                    "来源已在游戏库中登记，或包含已登记目录；请重新生成计划，使用扫描入库或目录关联",
                ));
            }
        }
        job.stage("读取目录信息", plan.items.len());
        for index in 0..plan.items.len() {
            if plan.items[index].state == "pending"
                && plan.items[index].basic_transfer
                && plan.items[index].cross_volume
            {
                validate_paths(&plan, &plan.items[index], &self.directory)?;
                let entries = inventory(Path::new(&plan.items[index].selection.source), job)?;
                let path = self.directory.join(format!("{}-{index}.manifest", plan.id));
                let temporary = path.with_extension("manifest.tmp");
                write_synced_json(&temporary, &entries)?;
                fs::rename(temporary, path)?;
                plan.items[index].bytes = entries.iter().map(|entry| entry.bytes).sum();
                plan.items[index].files = entries.iter().filter(|entry| !entry.directory).count();
                plan.items[index].manifest = Arc::new(entries);
                let source_bytes = plan.items[index].bytes;
                let preserve = plan.items[index].selection.preserve_saves;
                if let Some(update) = &mut plan.items[index].update {
                    if update.lightweight {
                        let saves = update
                            .saves
                            .iter()
                            .filter(|save| preserve && save.present)
                            .map(|save| save.bytes)
                            .sum::<u64>();
                        update.required_bytes =
                            source_bytes.saturating_add(saves.saturating_mul(2));
                    }
                }
            }
        }
        plan.status = "running".into();
        self.save(&plan)?;
        job.stage("导入与更新游戏", plan.items.len());
        job.batch_transfer(&plan.items.iter().map(|item| item.bytes).collect::<Vec<_>>());
        for index in 0..plan.items.len() {
            job.transfer_item(&plan.items[index].selection.title, plan.items[index].bytes);
            if plan.items[index].terminal() {
                self.cleanup_mtool(&mut plan, index, job, database, &check_cleanup_idle)?;
                job.completed_one(&plan.items[index].target);
                continue;
            }
            let outcome = if plan.items[index].update.is_some() {
                self.update_one(&mut plan, index, job, database)
            } else {
                self.move_one(&mut plan, index, job, database)
            };
            if let Err(e) = outcome {
                if plan.items[index].update.is_some() {
                    if let Err(recovery) = self.restore_uncommitted(&mut plan, index, database) {
                        plan.items[index].error = Some(format!(
                            "{e}；自动恢复未完成：{recovery}。文件保留，请继续或撤回。"
                        ));
                    }
                }
                plan.status = if job.stop() { "cancelled" } else { "failed" }.into();
                if plan.items[index].error.is_none() {
                    plan.items[index].error = Some(e.to_string());
                }
                self.save(&plan)?;
                return Err(e);
            }
            self.cleanup_mtool(&mut plan, index, job, database, &check_cleanup_idle)?;
            job.completed_one(&plan.items[index].target);
        }
        plan.status = "completed".into();
        self.save(&plan)?;
        Ok(plan
            .items
            .iter()
            .filter_map(|i| i.registered_id.clone())
            .collect())
    }
    fn checkpoint(&self, plan: &mut Plan, index: usize, state: &str) -> Result<()> {
        plan.items[index].state = state.into();
        if state == "completed" && plan.items[index].completed_at_ms.is_none() {
            plan.items[index].completed_at_ms = std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()
                .map(|duration| duration.as_millis() as u64);
        }
        plan.items[index].error = None;
        self.save(plan)?;
        #[cfg(test)]
        if FAIL_CHECKPOINT.with(|failure| {
            let mut failure = failure.borrow_mut();
            if failure.as_deref() == Some(state) {
                failure.take();
                true
            } else {
                false
            }
        }) {
            return Err(invalid("测试夹具：检查点后中断"));
        }
        Ok(())
    }
    fn move_one(
        &self,
        plan: &mut Plan,
        index: usize,
        job: &Job,
        database: &Arc<Mutex<Database>>,
    ) -> Result<()> {
        stopped(job)?;
        let item = plan.items[index].clone();
        let source = PathBuf::from(&item.selection.source);
        let target = PathBuf::from(&item.target);
        let container = stage_path(plan, index);
        let payload = container.join("payload");
        validate_paths(plan, &item, &self.directory)?;
        let config = updater::configuration(&item)?;
        if config.launch_type == "MTOOL"
            && config.mtool_strategy == crate::domain::MToolStrategy::Bakin
        {
            crate::launcher::bakin_launcher_file(&plan.settings)?;
        }
        check_item_idle(&[source.clone(), target.clone(), payload.clone()], job)?;
        job.progress(&item.selection.source, &source);
        if item.state == "pending" {
            if !item.basic_transfer {
                unchanged(&source, &item.manifest, job)?;
            }
            if exists(&target)? || database.lock().unwrap().registered_id(&target)?.is_some() {
                return Err(invalid("目标已存在，拒绝覆盖"));
            }
            if !exists(&container)? {
                fs::create_dir(&container)?;
            }
            if !exists(&container.join("owner"))? {
                if fs::read_dir(&container)?.next().is_some() {
                    return Err(invalid("暂存目录包含未知文件"));
                }
                let mut marker = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(container.join("owner"))?;
                marker.write_all(plan.id.as_bytes())?;
                marker.sync_all()?;
            } else {
                verify_owner(&container, &plan.id)?;
            }
            self.checkpoint(plan, index, "moving")?;
        }
        if item.state == "finishing" {
            require_identity(&target, item.payload_id.as_deref())?;
            if exists(&container)? {
                finish_container(&container, &plan.id)?;
            }
            self.checkpoint(plan, index, "completed")?;
            return Ok(());
        }
        verify_owner(&container, &plan.id)?;
        let state = plan.items[index].state.clone();
        if state == "moving" {
            job.transfer_phase("移动游戏目录", 0.05);
            if exists(&source)? && !exists(&payload)? {
                if !item.basic_transfer {
                    unchanged(&source, &item.manifest, job)?;
                }
                if item.cross_volume {
                    self.checkpoint(plan, index, "copying")?;
                } else {
                    check_stage_idle(std::slice::from_ref(&source), item.basic_transfer)?;
                    rename_new(&source, &payload)?;
                    job.transfer_phase("游戏目录已就位", 0.8);
                    self.checkpoint(plan, index, "staged")?;
                }
            } else if !exists(&source)? && exists(&payload)? {
                require_identity(&payload, Some(&item.source_id))?;
                if !item.basic_transfer {
                    unchanged(&payload, &item.manifest, job)?;
                }
                self.checkpoint(plan, index, "staged")?;
            } else {
                return Err(invalid("来源与暂存目录状态不明确，保留文件，需人工检查"));
            }
        }
        if plan.items[index].state == "copying" {
            job.copy_phase("跨盘复制", 0.05, 0.8);
            if !item.basic_transfer {
                unchanged(&source, &item.manifest, job)?;
            }
            if let Some(available) = free_space(Path::new(&plan.root))? {
                if available < item.bytes {
                    return Err(invalid("复制所需空间不足"));
                }
            }
            if item.basic_transfer {
                copy_tree_basic(&source, &payload, &item.manifest, job)?;
                verify_sizes(&payload, &item.manifest, job)?;
            } else {
                copy_tree(&source, &payload, &item.manifest, job)?;
            }
            if !item.basic_transfer {
                unchanged(&source, &item.manifest, job)?;
            }
            if !item.basic_transfer {
                verify_copy(&source, &payload, &item.manifest, job)?;
            }
            self.checkpoint(plan, index, "staged")?;
        }
        if plan.items[index].state == "staged" {
            job.transfer_phase("检查复制完成", 0.82);
            if item.cross_volume {
                if !item.basic_transfer {
                    unchanged(&source, &item.manifest, job)?;
                }
                if item.state == "staged" && !item.basic_transfer {
                    verify_copy(&source, &payload, &item.manifest, job)?;
                }
            } else {
                if !item.basic_transfer {
                    unchanged(&payload, &item.manifest, job)?;
                }
            }
            stopped(job)?;
            plan.items[index].payload_id = Some(identity(&payload)?);
            self.checkpoint(plan, index, "publishing")?;
        }
        if plan.items[index].state == "publishing" {
            if exists(&payload)? && !exists(&target)? {
                check_stage_idle(std::slice::from_ref(&payload), item.basic_transfer)?;
                rename_new(&payload, &target)?;
            } else if exists(&payload)? || !exists(&target)? {
                return Err(invalid("目标冲突，保留暂存内容"));
            }
            require_identity(&target, plan.items[index].payload_id.as_deref())?;
            // After a crash, a published directory is only accepted with its exact recorded content.
            if item.cross_volume {
                if !item.basic_transfer {
                    unchanged(&source, &item.manifest, job)?;
                }
                if item.state == "publishing" && !item.basic_transfer {
                    verify_copy(&source, &target, &item.manifest, job)?;
                }
            } else {
                if !item.basic_transfer {
                    unchanged(&target, &item.manifest, job)?;
                }
            }
            self.checkpoint(plan, index, "registering")?;
        }
        if plan.items[index].state == "registering" {
            job.transfer_phase("保存游戏资料", 0.93);
            require_identity(&target, plan.items[index].payload_id.as_deref())?;
            if !item.cross_volume {
                if !item.basic_transfer {
                    unchanged(&target, &item.manifest, job)?;
                }
            } else {
                if !item.basic_transfer {
                    unchanged(&source, &item.manifest, job)?;
                }
                if item.state == "registering" && !item.basic_transfer {
                    verify_copy(&source, &target, &item.manifest, job)?;
                }
            }
            // The commit is deliberately non-cancellable; a committed game is never rolled back as cancelled.
            let mut db = database.lock().unwrap();
            let mut candidate = item.candidate.clone();
            candidate.install_path = item.target.clone();
            candidate.suggested_title = item.selection.title.clone();
            candidate.engine = item.selection.engine.clone();
            candidate.mtool_detected = item.selection.mtool;
            let entry = RegistrationEntry {
                mtool_strategy: item.selection.mtool_strategy.unwrap_or_default(),
                candidate,
                executable: if item.selection.executable.is_empty() {
                    None
                } else {
                    Some(item.selection.executable.clone())
                },
                external_player: item.selection.external_player.clone(),
                launch_arguments: item.selection.launch_arguments.clone().unwrap_or_default(),
                version: item.selection.version.clone(),
                version_source: "manual".into(),
                working_directory: if item.selection.external_player.is_some()
                    || (item.selection.mtool
                        && item.selection.mtool_strategy
                            == Some(crate::domain::MToolStrategy::Bakin))
                {
                    ".".into()
                } else {
                    paths::executable_directory(Some(&item.selection.executable))?
                },
            };
            if let Some(config) = &item.selection.external_player {
                crate::external_player::validate(&target, entry.executable.as_deref(), config)?;
            } else {
                paths::launch_file(&target, &item.selection.executable)?;
            }
            plan.items[index].registered_id = Some(db.register_import(
                entry,
                &item.game_id,
                item.selection.tag_changes.as_ref(),
            )?);
            drop(db);
            self.checkpoint(plan, index, "cleanup")?;
        }
        if plan.items[index].state == "cleanup" {
            require_identity(&target, plan.items[index].payload_id.as_deref())?;
            if item.cross_volume && exists(&source)? {
                // Never delete a source changed since preview or a target that no longer matches.
                if !item.basic_transfer {
                    unchanged(&source, &item.manifest, job)?;
                }
                if item.state == "cleanup" && !item.basic_transfer {
                    verify_copy(&source, &target, &item.manifest, job)?;
                }
                self.checkpoint(plan, index, "removing_source")?;
            } else {
                self.checkpoint(plan, index, "finishing")?;
            }
        }
        if plan.items[index].state == "removing_source" {
            job.transfer_phase("清理跨盘来源", 0.95);
            check_stage_idle(&[source.clone(), target.clone()], item.basic_transfer)?;
            require_identity(&target, plan.items[index].payload_id.as_deref())?;
            // Delete only recorded files that still equal the committed target, one at a time.
            if item.basic_transfer {
                updater::remove_source_basic(&source, &target, &container, &item, job)?;
            } else {
                remove_source(&source, &target, &item.manifest, job)?;
            }
            self.checkpoint(plan, index, "finishing")?;
        }
        if plan.items[index].state == "finishing" {
            job.transfer_phase("完成导入", 0.99);
            require_identity(&target, plan.items[index].payload_id.as_deref())?;
            finish_container(&container, &plan.id)?;
            self.checkpoint(plan, index, "completed")?;
        }
        Ok(())
    }
    pub fn withdraw(&self, id: &str, job: &Job, database: &Arc<Mutex<Database>>) -> Result<()> {
        self.ensure_recovery_clear()?;
        let mut plan = self.get(id)?;
        plan.check_rename_paths(self.directory.parent().unwrap(), true)?;
        plan.status = "withdrawing".into();
        self.save(&plan)?;
        job.stage("撤回未登记项", plan.items.len());
        for index in 0..plan.items.len() {
            stopped(job)?;
            let item = plan.items[index].clone();
            if item.terminal() {
                job.completed_one(&item.target);
                continue;
            }
            if item.update.is_some() {
                self.withdraw_update(&mut plan, index, database)?;
                job.completed_one(&item.target);
                continue;
            }
            let source = Path::new(&item.selection.source);
            let target = Path::new(&item.target);
            let container = stage_path(&plan, index);
            let payload = container.join("payload");
            if let Some(id) = database.lock().unwrap().registered_id(target)? {
                if id != item.game_id {
                    return Err(invalid("目标被其他记录占用，不能撤回"));
                }
                require_identity(Path::new(&plan.root), Some(&plan.root_id))?;
                require_identity(target, item.payload_id.as_deref())?;
                if exists(&container)? {
                    finish_container(&container, &plan.id)?;
                }
                plan.items[index].registered_id = Some(id);
                plan.items[index].state = "completed".into();
                plan.items[index].error =
                    Some("已保留登记成功的游戏，以及剩余来源文件；不再清理来源".into());
                self.save(&plan)?;
                job.completed_one(&item.target);
                continue;
            }
            validate_paths(&plan, &item, &self.directory)?;
            if exists(&container)? {
                if !exists(&container.join("owner"))? && fs::read_dir(&container)?.next().is_none()
                {
                    unchanged(source, &item.manifest, job)?;
                    fs::remove_dir(&container)?;
                    plan.items[index].state = "withdrawn".into();
                    self.save(&plan)?;
                    job.completed_one(&item.target);
                    continue;
                }
                verify_owner(&container, &plan.id)?;
                let location = if exists(&payload)? {
                    payload.clone()
                } else if matches!(item.state.as_str(), "publishing" | "registering")
                    && exists(target)?
                {
                    require_identity(target, item.payload_id.as_deref())?;
                    target.to_path_buf()
                } else {
                    payload.clone()
                };
                if exists(&location)? {
                    check_stage_idle(
                        &[source.to_path_buf(), location.clone()],
                        item.basic_transfer,
                    )?;
                    if item.cross_volume {
                        unchanged(source, &item.manifest, job)?;
                        remove_partial_copy(source, &location, &item.manifest, job)?;
                    } else {
                        unchanged(&location, &item.manifest, job)?;
                        if exists(source)? {
                            return Err(invalid("来源已被占用，不能撤回移动"));
                        }
                        rename_new(&location, source)?;
                    }
                }
                fs::remove_file(container.join("owner"))?;
                fs::remove_dir(&container)?;
            }
            plan.items[index].state = "withdrawn".into();
            self.save(&plan)?;
            job.completed_one(&item.target);
        }
        plan.status = if plan
            .items
            .iter()
            .all(|i| matches!(i.state.as_str(), "completed" | "withdrawn" | "rolled_back"))
        {
            "withdrawn"
        } else {
            "cancelled"
        }
        .into();
        self.save(&plan)
    }
}

fn stage_path(plan: &Plan, index: usize) -> PathBuf {
    let legacy = Path::new(&plan.root).join(format!(".butter-import-{}-{index}", plan.id));
    if let Some(update) = &plan.items[index].update {
        let compact = compact_stage_path(&plan.root, &plan.id, index);
        // A rename may have completed immediately before the journal write was interrupted.
        // Subsequent owner/file-identity checks still gate every mutation of this directory.
        if Path::new(&update.quarantine) == compact || !legacy.exists() && compact.exists() {
            return compact;
        }
    }
    legacy
}
pub(crate) fn compact_stage_path(root: &str, id: &str, index: usize) -> PathBuf {
    let key: String = id.chars().filter(|c| *c != '-').take(12).collect();
    Path::new(root).join(format!(".bm-{key}-{index}"))
}
fn verify_owner(container: &Path, id: &str) -> Result<()> {
    checked_dir(container)?;
    let marker = container.join("owner");
    if scanner::is_link(&fs::symlink_metadata(&marker)?) || fs::read_to_string(marker)? != id {
        return Err(invalid("暂存目录不属于本次导入，拒绝处理"));
    }
    Ok(())
}
fn finish_container(container: &Path, id: &str) -> Result<()> {
    checked_dir(container)?;
    if exists(&container.join("owner"))? {
        verify_owner(container, id)?;
        // Unknown contents cause failure before even removing the ownership marker.
        if fs::read_dir(container)?.any(|e| e.map_or(true, |e| e.file_name() != "owner")) {
            return Err(invalid("暂存目录仍有文件，保留并停止清理"));
        }
        fs::remove_file(container.join("owner"))?;
    }
    fs::remove_dir(container)?;
    Ok(())
}
fn validate_paths(plan: &Plan, item: &Item, journal: &Path) -> Result<()> {
    crate::launch_arguments::parse(
        item.selection
            .launch_arguments
            .as_deref()
            .unwrap_or_default(),
    )?;
    let root = checked_dir(Path::new(&plan.root))?;
    require_identity(&root, Some(&plan.root_id))?;
    folder_name(&item.selection.target_name)?;
    let expected = if item
        .update
        .as_ref()
        .is_some_and(|u| u.identity_change.is_some())
    {
        PathBuf::from(updater::staging_target(item))
    } else {
        root.join(&item.selection.target_name)
    };
    if paths::path_key(&expected)? != paths::path_key(Path::new(&item.target))? {
        return Err(invalid("计划目标路径不一致"));
    }
    let source = Path::new(&item.selection.source);
    if exists(source)? {
        require_identity(source, Some(&item.source_id))?;
    }
    let parent = source
        .parent()
        .ok_or_else(|| invalid("来源不能是磁盘根目录"))?;
    if paths::path_key(
        &dunce::canonicalize(parent)?.join(source.file_name().ok_or_else(|| invalid("无效来源"))?),
    )? != paths::path_key(source)?
        || overlaps(source, &root)?
        || overlaps(source, journal.parent().unwrap())?
    {
        return Err(invalid("来源路径已变化或越界"));
    }
    for entry in item.manifest.iter() {
        paths::relative_path(&entry.path)?;
    }
    Ok(())
}
#[cfg(windows)]
pub(crate) fn identity(path: &Path) -> Result<String> {
    file_identity(path, false)
}
/// Reassociation only needs file identity, without requesting access to file contents.
#[cfg(windows)]
pub(crate) fn metadata_identity(path: &Path) -> Result<String> {
    file_identity(path, true)
}
#[cfg(windows)]
fn file_identity(path: &Path, metadata_only: bool) -> Result<String> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };
    let mut options = OpenOptions::new();
    options.read(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
    if metadata_only {
        options.access_mode(0);
    }
    let file = options.open(path)?;
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the file owns a live handle and the output has the exact Windows ABI layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut information) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(format!(
        "{}:{}:{}",
        information.dwVolumeSerialNumber, information.nFileIndexHigh, information.nFileIndexLow
    ))
}
#[cfg(not(windows))]
pub(crate) fn identity(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    let m = fs::metadata(path)?;
    Ok(format!("{}:{}", m.dev(), m.ino()))
}
#[cfg(not(windows))]
pub(crate) fn metadata_identity(path: &Path) -> Result<String> {
    identity(path)
}
pub(crate) fn require_identity(path: &Path, expected: Option<&str>) -> Result<()> {
    checked_dir(path)?;
    if Some(identity(path)?.as_str()) != expected {
        return Err(invalid("目标目录已被更换，保留文件并停止操作"));
    }
    Ok(())
}
#[cfg(windows)]
fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}
#[cfg(windows)]
fn volume(path: &Path) -> Result<String> {
    use windows_sys::Win32::Storage::FileSystem::GetVolumePathNameW;
    let mut buffer = vec![0u16; 32768];
    // SAFETY: both buffers are live and sized; the input is NUL terminated.
    if unsafe {
        GetVolumePathNameW(
            wide(path).as_ptr(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(String::from_utf16_lossy(
        &buffer[..buffer.iter().position(|v| *v == 0).unwrap_or(buffer.len())],
    )
    .to_lowercase())
}
#[cfg(not(windows))]
fn volume(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    Ok(fs::metadata(path)?.dev().to_string())
}
#[cfg(windows)]
fn free_space(path: &Path) -> Result<Option<u64>> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut available = 0;
    // SAFETY: output points to a live u64 and input is NUL terminated; unused outputs are nullable.
    if unsafe {
        GetDiskFreeSpaceExW(
            wide(path).as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(Some(available))
}
#[cfg(not(windows))]
fn free_space(_: &Path) -> Result<Option<u64>> {
    Ok(None)
}
pub(crate) fn rename_new(source: &Path, target: &Path) -> Result<()> {
    if exists(target)? {
        return Err(invalid("目标已存在，拒绝覆盖"));
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
        // SAFETY: live NUL-terminated paths. No REPLACE_EXISTING or COPY_ALLOWED: fail on collisions/cross-volume.
        if unsafe {
            MoveFileExW(
                wide(source).as_ptr(),
                wide(target).as_ptr(),
                MOVEFILE_WRITE_THROUGH,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    #[cfg(not(windows))]
    fs::rename(source, target)?;
    Ok(())
}
fn copy_tree(source: &Path, target: &Path, manifest: &[Entry], job: &Job) -> Result<()> {
    copy_tree_mode(source, target, manifest, job, true)
}
fn copy_tree_basic(source: &Path, target: &Path, manifest: &[Entry], job: &Job) -> Result<()> {
    copy_tree_mode(source, target, manifest, job, false)
}
fn copy_tree_mode(
    source: &Path,
    target: &Path,
    manifest: &[Entry],
    job: &Job,
    verify_prefix: bool,
) -> Result<()> {
    if !exists(target)? {
        fs::create_dir(target)?;
    }
    checked_dir(target)?;
    let total = manifest.iter().map(|e| e.bytes).sum();
    let mut done = 0;
    for entry in manifest.iter().filter(|e| e.directory) {
        stopped(job)?;
        fs::create_dir_all(target.join(&entry.path))?;
        checked_dir(&target.join(&entry.path))?;
    }
    for entry in manifest.iter().filter(|e| !e.directory) {
        stopped(job)?;
        let from = source.join(&entry.path);
        let to = target.join(&entry.path);
        job.progress(&source.display().to_string(), &from);
        if exists(&to)? {
            if scanner::is_link(&fs::symlink_metadata(&to)?) {
                return Err(invalid("暂存文件是链接"));
            }
            // Legacy journals require a matching prefix; lightweight copies only check size.
            if verify_prefix {
                equal_prefix(&from, &to, job)?;
            } else if fs::metadata(&to)?.len() > entry.bytes {
                return Err(invalid("暂存文件超过计划大小，保留并停止"));
            }
        }
        if scanner::is_link(&fs::symlink_metadata(&from)?) {
            return Err(invalid("来源文件不能是链接"));
        }
        let mut input = locked_read(&from)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&to)?;
        let mut buffer = vec![0; 1024 * 1024];
        loop {
            stopped(job)?;
            let size = input.read(&mut buffer)?;
            if size == 0 {
                break;
            }
            output.write_all(&buffer[..size])?;
            done += size as u64;
            job.transfer("复制文件", done, total);
        }
        output.sync_all()?;
        output.set_times(fs::FileTimes::new().set_modified(input.metadata()?.modified()?))?;
    }
    Ok(())
}
fn verify_sizes(target: &Path, manifest: &[Entry], job: &Job) -> Result<()> {
    let actual = inventory(target, job)?;
    let expected: HashMap<_, _> = manifest
        .iter()
        .map(|entry| (entry.path.as_str(), entry))
        .collect();
    if actual.len() != expected.len()
        || actual.iter().any(|entry| {
            expected.get(entry.path.as_str()).is_none_or(|original| {
                original.directory != entry.directory || original.bytes != entry.bytes
            })
        })
    {
        return Err(invalid("复制未完成，文件数量或大小不一致；来源保留"));
    }
    Ok(())
}
fn equal_prefix(source: &Path, target: &Path, job: &Job) -> Result<()> {
    let mut source = locked_read(source)?;
    let mut target = locked_read(target)?;
    compare_streams(&mut source, &mut target, job)
}
fn locked_read(path: &Path) -> Result<File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_DELETE, FILE_SHARE_READ};
        Ok(OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .open(path)?)
    }
    #[cfg(not(windows))]
    {
        Ok(File::open(path)?)
    }
}
fn compare_streams(source: &mut File, target: &mut File, job: &Job) -> Result<()> {
    let total = target.metadata()?.len();
    let mut done = 0;
    let mut a = vec![0; 1024 * 1024];
    let mut b = vec![0; 1024 * 1024];
    loop {
        stopped(job)?;
        let size = target.read(&mut b)?;
        if size == 0 {
            break;
        }
        source.read_exact(&mut a[..size])?;
        if a[..size] != b[..size] {
            return Err(invalid("暂存或目标文件内容发生变化，保留文件"));
        }
        done += size as u64;
        job.transfer("校验当前文件内容", done, total);
    }
    Ok(())
}
fn delete_verified(source: &Path, target: &Path, job: &Job) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::GENERIC_READ;
        use windows_sys::Win32::Storage::FileSystem::{
            FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_INFO,
            FILE_SHARE_READ,
        };
        // Lock the exact source object against writes/renames through validation and deletion.
        let mut input = OpenOptions::new()
            .access_mode(GENERIC_READ | DELETE)
            .share_mode(FILE_SHARE_READ)
            .open(source)?;
        let mut output = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(target)?;
        let a = input.metadata()?;
        let b = output.metadata()?;
        if scanner::is_link(&a)
            || scanner::is_link(&b)
            || !a.is_file()
            || !b.is_file()
            || a.len() != b.len()
        {
            return Err(invalid("来源或目标已变化，不移除来源"));
        }
        compare_streams(&mut input, &mut output, job)?;
        let information = FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: live owned handle and exact ABI struct. Delete the verified open file, never a replaced path.
        if unsafe {
            SetFileInformationByHandle(
                input.as_raw_handle() as _,
                FileDispositionInfo,
                (&information as *const FILE_DISPOSITION_INFO).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    #[cfg(not(windows))]
    {
        equal_file(source, target, job)?;
        fs::remove_file(source)?;
    }
    Ok(())
}
fn equal_file(source: &Path, target: &Path, job: &Job) -> Result<()> {
    let a = fs::symlink_metadata(source)?;
    let b = fs::symlink_metadata(target)?;
    if scanner::is_link(&a)
        || scanner::is_link(&b)
        || !a.is_file()
        || !b.is_file()
        || a.len() != b.len()
    {
        return Err(invalid("文件结构或大小变化，停止移动"));
    }
    equal_prefix(source, target, job)
}
fn verify_copy(source: &Path, target: &Path, manifest: &[Entry], job: &Job) -> Result<()> {
    let actual = inventory(target, job)?;
    if actual.len() != manifest.len()
        || actual
            .iter()
            .zip(manifest)
            .any(|(a, b)| a.path != b.path || a.bytes != b.bytes || a.directory != b.directory)
    {
        return Err(invalid("复制后的文件清单不一致"));
    }
    let total = manifest.iter().map(|e| e.bytes).sum();
    let mut done = 0;
    for entry in manifest.iter().filter(|e| !e.directory) {
        stopped(job)?;
        equal_file(&source.join(&entry.path), &target.join(&entry.path), job)?;
        done += entry.bytes;
        job.transfer("校验内容", done, total);
    }
    Ok(())
}
fn remove_source(source: &Path, target: &Path, manifest: &[Entry], job: &Job) -> Result<()> {
    if !exists(source)? {
        return Ok(());
    }
    let actual = inventory(source, job)?;
    if actual.iter().any(|a| !manifest.contains(a)) {
        return Err(invalid("来源出现新增或修改的文件，不继续清理"));
    }
    for entry in manifest.iter().filter(|e| !e.directory) {
        stopped(job)?;
        let path = source.join(&entry.path);
        if exists(&path)? {
            delete_verified(&path, &target.join(&entry.path), job)?;
        }
    }
    let mut dirs = manifest.iter().filter(|e| e.directory).collect::<Vec<_>>();
    dirs.sort_by_key(|e| std::cmp::Reverse(e.path.len()));
    for entry in dirs {
        let path = source.join(&entry.path);
        if exists(&path)? {
            fs::remove_dir(path)?;
        }
    }
    fs::remove_dir(source)?;
    Ok(())
}
fn remove_partial_copy(source: &Path, target: &Path, manifest: &[Entry], job: &Job) -> Result<()> {
    let actual = inventory(target, job)?;
    for entry in &actual {
        if !manifest.iter().any(|e| {
            e.path == entry.path
                && e.directory == entry.directory
                && (e.directory || e.bytes >= entry.bytes)
        }) {
            return Err(invalid("暂存出现未知内容，不撤回"));
        }
    }
    for entry in actual.iter().filter(|e| !e.directory) {
        equal_prefix(&source.join(&entry.path), &target.join(&entry.path), job)?;
    }
    for entry in actual.iter().filter(|e| !e.directory) {
        stopped(job)?;
        fs::remove_file(target.join(&entry.path))?;
    }
    let mut dirs = actual.iter().filter(|e| e.directory).collect::<Vec<_>>();
    dirs.sort_by_key(|e| std::cmp::Reverse(e.path.len()));
    for entry in dirs {
        fs::remove_dir(target.join(&entry.path))?;
    }
    fs::remove_dir(target)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn manually_selected_bat_is_saved_as_a_direct_launcher() {
        let f = Fixture::new();
        let source = f.game("Synthetic batch launcher");
        let executable = "包装/启动游戏.BAT";
        fs::write(source.join(executable), b"@exit /b 0\r\n").unwrap();
        let id = f.plan_with_launch(std::slice::from_ref(&source), executable);
        assert!(f.store.get(&id).unwrap().items[0].blockers.is_empty());
        let game_id = f.apply(&id).unwrap().remove(0);
        let game = f.db.lock().unwrap().game(&game_id).unwrap();
        assert_eq!(game.launch_type, "DIRECT");
        assert_eq!(game.main_executable.as_deref(), Some(executable));
        assert_eq!(game.working_directory, "包装");
        assert!(Path::new(&game.install_path).join(executable).is_file());
    }

    #[test]
    fn new_import_arguments_persist_and_malformed_journals_stop_before_moving() {
        for arguments in ["-dx11 --profile \"my saves\"", "", "\"unfinished"] {
            let f = Fixture::new();
            let source = f.game("Synthetic game");
            fs::write(source.join("Game.exe"), b"synthetic executable").unwrap();
            let id = f.plan(std::slice::from_ref(&source));
            let mut plan = f.store.get(&id).unwrap();
            plan.items[0].selection.executable = "Game.exe".into();
            plan.items[0].selection.launch_arguments = Some(arguments.into());
            f.store.save(&plan).unwrap();
            if arguments == "\"unfinished" {
                assert!(f.apply(&id).is_err());
                assert!(source.join("Game.exe").exists());
                assert!(f.db.lock().unwrap().games().unwrap().is_empty());
            } else {
                let game_id = f.apply(&id).unwrap().remove(0);
                assert_eq!(
                    f.db.lock()
                        .unwrap()
                        .game(&game_id)
                        .unwrap()
                        .launch_arguments,
                    arguments
                );
            }
        }
    }

    #[test]
    fn new_bakin_import_persists_strategy_and_old_journal_keeps_injection() {
        use crate::domain::MToolStrategy;
        for strategy in [Some(MToolStrategy::Bakin), None] {
            let mut f = Fixture::new();
            let source = f.game("synthetic Bakin");
            fs::write(source.join("Game.exe"), b"synthetic").unwrap();
            let shared = f._temp.path().join("shared");
            fs::create_dir_all(shared.join("loaders")).unwrap();
            fs::write(shared.join("loaders/BakinLauncher.exe"), b"synthetic").unwrap();
            let mut settings = f.db.lock().unwrap().settings().unwrap();
            settings.mtool_root = paths::path_text(&shared).unwrap();
            f.db.lock().unwrap().save_settings(settings).unwrap();
            let id = f.plan(std::slice::from_ref(&source));
            let mut plan = f.store.get(&id).unwrap();
            plan.items[0].selection.engine = "RPG Developer Bakin".into();
            plan.items[0].selection.executable = "Game.exe".into();
            plan.items[0].selection.mtool = true;
            plan.items[0].selection.mtool_strategy = strategy;
            plan.items[0].selection.version_manual = true;
            plan.items[0].selection.strategy_manual = true;
            f.store.save(&plan).unwrap();
            if strategy.is_none() {
                let path = f.store.directory.join(format!("{id}.json"));
                let mut old: serde_json::Value =
                    serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                let selection = old["items"][0]["selection"].as_object_mut().unwrap();
                for key in ["mtool_strategy", "version_manual", "strategy_manual"] {
                    selection.remove(key);
                }
                fs::write(path, serde_json::to_vec(&old).unwrap()).unwrap();
            }
            f.store = ImportStore::open(f.store.directory.clone()).unwrap();
            let selection = &f.store.get(&id).unwrap().items[0].selection;
            assert_eq!(selection.version_manual, strategy.is_some());
            assert_eq!(selection.strategy_manual, strategy.is_some());
            let game_id = f.apply(&id).unwrap().remove(0);
            let game = f.db.lock().unwrap().game(&game_id).unwrap();
            assert_eq!(game.mtool_strategy, strategy.unwrap_or_default());
            assert_eq!(game.working_directory, ".");
            assert_eq!(game.main_executable.as_deref(), Some("Game.exe"));
            assert_eq!(game.launch_type, "MTOOL");
        }
    }

    #[test]
    fn shared_qsp_engine_only_strengthens_an_existing_name_match() {
        let temp = tempfile::tempdir().unwrap();
        let mut candidate = scanner::pending_candidate(temp.path()).unwrap();
        candidate.suggested_title = "Game A".into();
        candidate.engine = "QSP".into();
        let mut game = crate::maintenance::tests::fixture_game(temp.path());
        game.engine = "QSP".into();
        assert!(matches(&candidate, &[game.clone()]).is_empty());
        game.aliases.push("Game A".into());
        let matched = matches(&candidate, &[game]);
        assert_eq!(matched.len(), 1);
        assert!(matched[0].reason.contains("同为 QSP"));
    }
    #[test]
    fn qsp_import_blocks_ambiguous_files_until_explicit_choice_without_moving() {
        let f = Fixture::new();
        let source = f.source.join("QSP game");
        fs::create_dir(&source).unwrap();
        for file in ["game.qsp", "mod.qsp", "qspgui.exe"] {
            fs::write(source.join(file), b"fixture").unwrap();
        }
        let settings = f.db.lock().unwrap().settings().unwrap();
        let candidate = scanner::analyze_directory(&source).unwrap();
        let mut selection = Selection {
            tag_changes: None,
            engine_override: false,
            version_manual: false,
            strategy_manual: false,
            mtool_strategy: None,
            source: candidate.install_path.clone(),
            title: candidate.suggested_title.clone(),
            target_name: "QSP game".into(),
            version: "Unknown".into(),
            engine: "QSP".into(),
            executable: "qspgui.exe".into(),
            external_player: crate::external_player::qsp_config(&candidate),
            working_directory: None,
            mtool_loader: None,
            launch_arguments: None,
            mtool: false,
            existing_id: None,
            new_override: false,
            remember_association: false,
            preserve_saves: true,
            saves_confirmed: false,
            cleanup_mtool: false,
        };
        let job = f
            .tasks
            .begin("import_plan", settings.game_root.clone())
            .unwrap();
        f.store
            .prepare(
                &job,
                settings.clone(),
                vec![candidate.clone()],
                vec![selection.clone()],
                &[],
            )
            .unwrap();
        job.finish(Ok(vec![]));
        assert!(f.store.get(&job.id).unwrap().items[0]
            .blockers
            .iter()
            .any(|message| message.contains("请选择 QSP")));
        assert!(f.apply(&job.id).is_err());
        assert!(source.join("mod.qsp").is_file());
        assert!(!f.root.join("QSP game").exists());
        assert!(f.db.lock().unwrap().games().unwrap().is_empty());
        selection.external_player.as_mut().unwrap().game_file = Some("mod.qsp".into());
        let job = f
            .tasks
            .begin("import_plan", settings.game_root.clone())
            .unwrap();
        f.store
            .prepare(&job, settings, vec![candidate], vec![selection], &[])
            .unwrap();
        job.finish(Ok(vec![]));
        let id = f.apply(&job.id).unwrap().remove(0);
        assert_eq!(
            f.db.lock()
                .unwrap()
                .game(&id)
                .unwrap()
                .external_player
                .unwrap()
                .game_file
                .as_deref(),
            Some("mod.qsp")
        );
    }
    #[test]
    fn qsp_import_preserves_local_runtime_custom_resources_and_allows_missing_player() {
        let f = Fixture::new();
        let sources = [f.source.join("魔法少女"), f.source.join("No player")];
        for source in &sources {
            fs::create_dir_all(source.join("standalone_content")).unwrap();
            fs::write(source.join("彼女の冒険.qsp"), b"game file").unwrap();
        }
        for file in [
            "QuestNavigator.exe",
            "config.xml",
            "game.css",
            "game.js",
            "standalone_content/resource.dat",
            "save.dat",
        ] {
            fs::write(sources[0].join(file), b"preserved bytes").unwrap();
        }
        let settings = f.db.lock().unwrap().settings().unwrap();
        let candidates = sources
            .iter()
            .map(|source| scanner::analyze_directory(source).unwrap())
            .collect::<Vec<_>>();
        let selections = candidates
            .iter()
            .map(|c| Selection {
                tag_changes: None,
                engine_override: false,
                version_manual: false,
                strategy_manual: false,
                mtool_strategy: None,
                source: c.install_path.clone(),
                title: c.suggested_title.clone(),
                target_name: leaf_name(&c.install_path),
                version: "Unknown".into(),
                engine: c.engine.clone(),
                executable: c
                    .qsp
                    .as_ref()
                    .unwrap()
                    .recommended_player
                    .clone()
                    .unwrap_or_default(),
                external_player: crate::external_player::qsp_config(c),
                working_directory: None,
                mtool_loader: None,
                launch_arguments: None,
                mtool: false,
                existing_id: None,
                new_override: false,
                remember_association: false,
                preserve_saves: true,
                saves_confirmed: false,
                cleanup_mtool: false,
            })
            .collect();
        let job = f
            .tasks
            .begin("import_plan", settings.game_root.clone())
            .unwrap();
        f.store
            .prepare(&job, settings, candidates, selections, &[])
            .unwrap();
        job.finish(Ok(vec![]));
        assert!(sources.iter().all(|source| source.is_dir()));
        let ids = f.apply(&job.id).unwrap();
        let db = f.db.lock().unwrap();
        let with_player = db.game(&ids[0]).unwrap();
        assert_eq!(with_player.launch_type, "EXTERNAL_PLAYER");
        assert_eq!(
            with_player.main_executable.as_deref(),
            Some("QuestNavigator.exe")
        );
        assert_eq!(with_player.working_directory, ".");
        assert_eq!(
            with_player.external_player.unwrap().game_file.as_deref(),
            Some("彼女の冒険.qsp")
        );
        for file in [
            "QuestNavigator.exe",
            "config.xml",
            "game.css",
            "game.js",
            "standalone_content/resource.dat",
            "save.dat",
        ] {
            assert_eq!(
                fs::read(f.root.join("魔法少女").join(file)).unwrap(),
                b"preserved bytes"
            );
        }
        let without_player = db.game(&ids[1]).unwrap();
        assert_eq!(without_player.launch_type, "EXTERNAL_PLAYER");
        assert!(without_player.main_executable.is_none());
        assert_eq!(
            crate::maintenance::check_game(&without_player).state,
            "unconfigured"
        );
        assert!(sources.iter().all(|source| !source.exists()));
    }
    use super::*;
    use crate::jobs::TaskManager;

    struct Fixture {
        _temp: tempfile::TempDir,
        root: PathBuf,
        source: PathBuf,
        store: ImportStore,
        db: Arc<Mutex<Database>>,
        tasks: TaskManager,
    }
    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let base = dunce::canonicalize(temp.path()).unwrap();
            let root = base.join("游戏库");
            let source = base.join("下载");
            let data = base.join("data");
            for directory in [&root, &source, &data] {
                fs::create_dir(directory).unwrap();
            }
            let db = Database::open(&data.join("fixture.db")).unwrap();
            let mut settings = db.settings().unwrap();
            settings.game_root = paths::path_text(&root).unwrap();
            db.save_settings(settings).unwrap();
            assert!(db.games().unwrap().is_empty());
            Self {
                _temp: temp,
                root,
                source,
                store: ImportStore::open(data.join("imports")).unwrap(),
                db: Arc::new(Mutex::new(db)),
                tasks: TaskManager::default(),
            }
        }
        fn game(&self, name: &str) -> PathBuf {
            let game = self.source.join(name);
            fs::create_dir_all(game.join("包装/Save")).unwrap();
            fs::write(game.join("包装/游戏.html"), b"game document content").unwrap();
            fs::write(game.join("包装/Save/存档.dat"), b"important save").unwrap();
            fs::create_dir(game.join("空目录")).unwrap();
            game
        }
        fn plan(&self, sources: &[PathBuf]) -> String {
            self.plan_with_launch(sources, "包装/游戏.html")
        }
        fn plan_with_launch(&self, sources: &[PathBuf], executable: &str) -> String {
            let settings = self.db.lock().unwrap().settings().unwrap();
            let candidates = sources
                .iter()
                .map(|p| scanner::analyze_directory(p).unwrap())
                .collect::<Vec<_>>();
            let selections = candidates
                .iter()
                .map(|c| Selection {
                    tag_changes: None,
                    engine_override: false,
                    version_manual: false,
                    strategy_manual: false,
                    mtool_strategy: None,
                    source: c.install_path.clone(),
                    title: c
                        .folder_tags
                        .as_ref()
                        .map_or_else(|| c.suggested_title.clone(), |labels| labels.title.clone()),
                    target_name: leaf_name(&c.install_path),
                    version: "v1.2.3".into(),
                    engine: "HTML".into(),
                    executable: executable.into(),
                    working_directory: None,
                    mtool_loader: None,
                    launch_arguments: None,
                    external_player: None,
                    mtool: false,
                    existing_id: None,
                    new_override: false,
                    remember_association: false,
                    preserve_saves: true,
                    saves_confirmed: false,
                    cleanup_mtool: false,
                })
                .collect();
            let job = self
                .tasks
                .begin("import_plan", settings.game_root.clone())
                .unwrap();
            self.store
                .prepare(
                    &job,
                    settings,
                    candidates,
                    selections,
                    &self.db.lock().unwrap().games().unwrap(),
                )
                .unwrap();
            job.finish(Ok(vec![]));
            job.id.clone()
        }
        fn apply(&self, id: &str) -> Result<Vec<String>> {
            let job = self
                .tasks
                .begin("import_apply", self.root.display().to_string())
                .unwrap();
            let result = self.store.apply(id, &job, &self.db, |_| Ok(()));
            job.finish(
                result
                    .as_ref()
                    .map(Clone::clone)
                    .map_err(ToString::to_string),
            );
            result
        }
        fn stage(&self, id: &str, index: usize, state: &str, copied: bool) -> Plan {
            let mut plan = self.store.get(id).unwrap();
            let item = &plan.items[index];
            let container = stage_path(&plan, index);
            fs::create_dir(&container).unwrap();
            fs::write(container.join("owner"), id).unwrap();
            if copied {
                fs::create_dir(container.join("payload")).unwrap();
            } else {
                rename_new(
                    Path::new(&item.selection.source),
                    &container.join("payload"),
                )
                .unwrap();
            }
            plan.status = "running".into();
            plan.items[index].state = state.into();
            plan.items[index].cross_volume = copied;
            if state == "publishing" {
                plan.items[index].payload_id = Some(identity(&container.join("payload")).unwrap());
                rename_new(
                    &container.join("payload"),
                    Path::new(&plan.items[index].target),
                )
                .unwrap();
            }
            self.store.save(&plan).unwrap();
            plan
        }
    }
    fn leaf_name(path: &str) -> String {
        Path::new(path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn incremental_analysis_reuses_ready_results_and_rescans_only_fresh_or_missing_sources() {
        let fixture = Fixture::new();
        let old = fixture.game("Old");
        let planned = fixture.plan(std::slice::from_ref(&old));
        let retry = fixture.game("Retry");
        let removed = fixture.game("Removed");
        let tasks = TaskManager::default();
        let previous = tasks.begin("import_analysis", String::new()).unwrap();
        for (path, status) in [(&old, "ready"), (&retry, "incomplete"), (&removed, "ready")] {
            let mut candidate = scanner::pending_candidate(path).unwrap();
            candidate.import_source_id = Some(identity(path).unwrap());
            candidate.status = status.into();
            previous.publish(candidate);
        }
        previous.finish(Ok(vec![]));
        let old_path = paths::path_text(&old).unwrap();
        let retry_path = paths::path_text(&retry).unwrap();
        let mut fresh = vec!["New".into()];
        let cached = reuse_analysis(
            &mut fresh,
            Some(&previous),
            vec![
                old_path.clone(),
                retry_path.clone(),
                "Missing".into(),
                "New".into(),
            ],
        );
        assert_eq!(fresh, ["New", &retry_path, "Missing"]);
        assert_eq!(cached.len(), 1);
        let next = tasks.begin("import_analysis", String::new()).unwrap();
        next.retain_candidates(cached);
        assert!(next.candidate(&old_path).is_some());
        assert!(next
            .candidate(&paths::path_text(&removed).unwrap())
            .is_none());
        assert!(next.page(0).changes.is_empty());

        let original = old.with_file_name("Old preserved");
        fs::rename(&old, original).unwrap();
        fs::create_dir(&old).unwrap();
        let mut fresh = vec!["New".into()];
        assert!(reuse_analysis(&mut fresh, Some(&previous), vec![old_path.clone()]).is_empty());
        assert_eq!(fresh, ["New", &old_path]);
        assert!(reuse_analysis(&mut fresh, None, vec!["Missing".into()]).is_empty());
        assert_eq!(fresh, ["New", &old_path, "Missing"]);
        let draft = fixture.store.get(&planned).unwrap();
        let job = Arc::new(Job::recovery(draft.root.clone()));
        let error = fixture
            .store
            .prepare(
                &job,
                draft.settings,
                vec![previous.candidate(&old_path).unwrap()],
                vec![draft.items[0].selection.clone()],
                &[],
            )
            .unwrap_err();
        assert!(error.to_string().contains("导入来源目录已被替换"));
        assert!(old.is_dir());
    }

    #[test]
    fn corrupt_journals_and_missing_manifests_are_isolated_without_losing_valid_plans_or_files() {
        let f = Fixture::new();
        let good_source = f.game("good");
        let good_id = f.plan(std::slice::from_ref(&good_source));
        let mut oversized = f.store.get(&good_id).unwrap();
        oversized.items[0].selection.title = "x".repeat(JOURNAL_LIMIT as usize);
        assert!(f
            .store
            .save(&oversized)
            .unwrap_err()
            .to_string()
            .contains("分批导入"));
        let bad_source = f.game("broken manifest");
        let bad_id = f.plan(std::slice::from_ref(&bad_source));
        let manifest = f.store.directory.join(format!("{bad_id}-0.manifest"));
        let original_manifest = fs::read(&manifest).unwrap();
        fs::remove_file(&manifest).unwrap();
        let broken_record = f
            .store
            .directory
            .join(format!("{}.json", uuid::Uuid::new_v4()));
        fs::write(&broken_record, b"{truncated").unwrap();
        let recovered = ImportStore::open(f.store.directory.clone()).unwrap();
        assert_eq!(recovered.views().len(), 1);
        assert_eq!(recovered.views()[0].id, good_id);
        assert_eq!(recovered.recovery_issues().len(), 2);
        assert!(recovered.has_pending_files());
        assert!(recovered.get(&bad_id).is_err());
        assert!(recovered.ensure_recovery_clear().is_err());
        let job = f.tasks.begin("import_apply", String::new()).unwrap();
        assert!(recovered.apply(&good_id, &job, &f.db, |_| Ok(())).is_err());
        assert_eq!(fs::read(&broken_record).unwrap(), b"{truncated");
        assert_eq!(
            fs::read(good_source.join("包装/Save/存档.dat")).unwrap(),
            b"important save"
        );
        assert!(bad_source.exists());
        assert!(f.db.lock().unwrap().games().unwrap().is_empty());
        fs::write(&manifest, original_manifest).unwrap();
        fs::remove_file(&broken_record).unwrap();
        let repaired = ImportStore::open(f.store.directory.clone()).unwrap();
        assert!(repaired.recovery_issues().is_empty());
        assert_eq!(repaired.views().len(), 2);
    }

    #[test]
    fn unsafe_manifest_and_unknown_journal_state_are_not_replayable() {
        let f = Fixture::new();
        let source = f.game("invalid");
        let id = f.plan(&[source]);
        let path = f.store.directory.join(format!("{id}-0.manifest"));
        // Cross many read-buffer boundaries; late invalid entries must still block recovery.
        let mut entries = (0..5000)
            .map(|index| Entry {
                path: format!("资源/scene-{index}.png"),
                directory: false,
                bytes: 1,
                modified: 0,
            })
            .collect::<Vec<_>>();
        let valid = serde_json::to_vec(&entries).unwrap();
        assert!(valid.len() > 64 * 1024);
        fs::write(&path, &valid).unwrap();
        let recovered = ImportStore::open(f.store.directory.clone()).unwrap();
        assert!(recovered.recovery_issues().is_empty());
        assert_eq!(
            recovered.get(&id).unwrap().items[0].manifest.len(),
            entries.len()
        );
        for invalid_path in ["../outside", "资源/scene-0.png"] {
            entries.push(Entry {
                path: invalid_path.into(),
                directory: false,
                bytes: 1,
                modified: 0,
            });
            fs::write(&path, serde_json::to_vec(&entries).unwrap()).unwrap();
            let recovered = ImportStore::open(f.store.directory.clone()).unwrap();
            assert_eq!(recovered.recovery_issues().len(), 1);
            assert!(recovered.views().is_empty());
            entries.pop();
        }
        fs::write(&path, &valid[..valid.len() - 1]).unwrap();
        let recovered = ImportStore::open(f.store.directory.clone()).unwrap();
        assert_eq!(recovered.recovery_issues().len(), 1);
        assert!(recovered.views().is_empty());
        let mut plan = f.store.get(&id).unwrap();
        plan.items[0].state = "future-unknown-operation".into();
        f.store.save(&plan).unwrap();
        let recovered = ImportStore::open(f.store.directory.clone()).unwrap();
        assert_eq!(recovered.recovery_issues().len(), 1);
        assert!(recovered.views().is_empty());
    }

    #[test]
    fn missing_shared_tool_only_blocks_mtool_items_and_keeps_path_boundaries() {
        let f = Fixture::new();
        let tool = f.source.parent().unwrap().join("public-tool");
        fs::create_dir(&tool).unwrap();
        let mut settings = f.db.lock().unwrap().settings().unwrap();
        settings.mtool_root = paths::path_text(&tool).unwrap();
        f.db.lock()
            .unwrap()
            .save_settings(settings.clone())
            .unwrap();
        fs::remove_dir(&tool).unwrap();
        let ordinary = f.game("ordinary");
        let plan = f.plan(std::slice::from_ref(&ordinary));
        assert!(f.store.get(&plan).unwrap().items[0].blockers.is_empty());
        f.apply(&plan).unwrap();
        assert!(f.root.join("ordinary/包装/游戏.html").is_file());

        let sources = [f.game("direct"), f.game("needs-tool")];
        fs::write(sources[1].join("Game.exe"), b"fixture").unwrap();
        let candidates = sources
            .iter()
            .map(|source| scanner::analyze_directory(source).unwrap())
            .collect::<Vec<_>>();
        let selections = candidates.iter().enumerate().map(|(index, candidate)| {
            serde_json::from_value::<Selection>(serde_json::json!({
                "source":candidate.install_path, "title":candidate.suggested_title,
                "target_name":leaf_name(&candidate.install_path), "version":"v1", "engine":"Unknown",
                "executable":if index == 0 { "包装/游戏.html" } else { "Game.exe" },
                "mtool":index == 1, "existing_id":null, "new_override":true
            })).unwrap()
        }).collect();
        let job = f
            .tasks
            .begin("import_plan", settings.game_root.clone())
            .unwrap();
        f.store
            .prepare(
                &job,
                settings,
                candidates,
                selections,
                &f.db.lock().unwrap().games().unwrap(),
            )
            .unwrap();
        job.finish(Ok(vec![]));
        let mixed = f.store.get(&job.id).unwrap();
        assert!(mixed.items[0].blockers.is_empty());
        assert!(mixed.items[1]
            .blockers
            .iter()
            .any(|reason| reason.contains("公共 MTool 目录不可用")));
        assert!(f.apply(&job.id).is_err());
        assert!(sources.iter().all(|source| source.is_dir()));

        let protected = sources[0].join("missing-tool");
        fs::create_dir(&protected).unwrap();
        let mut settings = f.db.lock().unwrap().settings().unwrap();
        settings.mtool_root = paths::path_text(&protected).unwrap();
        f.db.lock().unwrap().save_settings(settings).unwrap();
        fs::remove_dir(&protected).unwrap();
        let plan = f.plan(std::slice::from_ref(&sources[0]));
        assert!(f.store.get(&plan).unwrap().items[0]
            .blockers
            .iter()
            .any(|reason| reason.contains("公共 MTool 目录重叠")));
        assert!(sources[0].join("包装/Save/存档.dat").is_file());
    }

    #[test]
    fn deleted_import_tag_stops_batch_before_moving_any_source() {
        let fixture = Fixture::new();
        let a = fixture.game("新游戏");
        let b = fixture.game("另一游戏");
        let id = fixture.plan(&[a.clone(), b.clone()]);
        let mut plan = fixture.store.get(&id).unwrap();
        plan.items[1].selection.tag_changes = Some(TagChanges {
            removed_ids: vec![],
            added: vec![crate::domain::LibraryTag {
                id: "deleted".into(),
                name: "剧情".into(),
            }],
            removed: vec![],
        });
        fixture.store.save(&plan).unwrap();
        assert!(fixture
            .apply(&id)
            .unwrap_err()
            .to_string()
            .contains("所选标签"));
        assert!(a.is_dir() && b.is_dir());
        assert_eq!(fs::read_dir(&fixture.root).unwrap().count(), 0);
    }

    #[test]
    fn batch_preview_is_read_only_and_move_registers_unicode_documents_and_all_saves() {
        let fixture = Fixture::new();
        let a = fixture.game("新游戏 v1.2 中文 [全回想+无码]");
        let b = fixture.game("ゲーム [A] & B");
        let id = fixture.plan(&[a.clone(), b.clone()]);
        assert!(fixture.store.views()[0].recorded_at_ms.is_some());
        assert!(fixture.store.views()[0]
            .items
            .iter()
            .all(|item| item.completed_at_ms.is_none()));
        assert!(a.is_dir() && b.is_dir());
        assert_eq!(fs::read_dir(&fixture.root).unwrap().count(), 0);
        assert!(fixture.db.lock().unwrap().games().unwrap().is_empty());
        // Update-only overrides must not change the defaults for a new import.
        let mut preview = fixture.store.get(&id).unwrap();
        for item in &mut preview.items {
            item.selection.working_directory = Some("missing-cwd".into());
            item.selection.mtool_loader = Some("loaders/missing.dll".into());
        }
        preview.items[0].selection.tag_changes = Some(TagChanges {
            removed_ids: vec![],
            added: vec![crate::domain::LibraryTag {
                id: String::new(),
                name: "手动".into(),
            }],
            removed: vec!["无码".into()],
        });
        fixture.store.save(&preview).unwrap();
        let ids = fixture.apply(&id).unwrap();
        assert_eq!(ids.len(), 2);
        let tagged = fixture.db.lock().unwrap().game(&ids[0]).unwrap();
        assert_eq!(tagged.display_title, "新游戏 v1.2 中文");
        assert_eq!(tagged.tags.len(), 2);
        assert_eq!(tagged.ignored_folder_tags, ["无码"]);
        assert_eq!(tagged.auto_tag_ids.len(), 1);
        assert!(tagged.tags.iter().any(|t| t.name == "手动"));
        let mut scan = scanner::analyze_directory(Path::new(&tagged.install_path)).unwrap();
        scan.registered_id = Some(tagged.id.clone());
        let mut db = fixture.db.lock().unwrap();
        db.sync_scan_metadata(&[scan]).unwrap();
        assert_eq!(db.game(&tagged.id).unwrap().tags, tagged.tags);
        drop(db);
        assert!(Path::new(&tagged.install_path).ends_with("新游戏 v1.2 中文 [全回想+无码]"));
        let completed = fixture.store.views()[0]
            .items
            .iter()
            .map(|item| item.completed_at_ms)
            .collect::<Vec<_>>();
        assert!(completed.iter().all(Option::is_some));
        let reopened = ImportStore::open(fixture.store.directory.clone()).unwrap();
        assert_eq!(
            reopened.views()[0]
                .items
                .iter()
                .map(|item| item.completed_at_ms)
                .collect::<Vec<_>>(),
            completed
        );
        let record = fixture.store.directory.join(format!("{id}.json"));
        let mut legacy: serde_json::Value =
            serde_json::from_reader(File::open(&record).unwrap()).unwrap();
        for item in legacy["items"].as_array_mut().unwrap() {
            item.as_object_mut().unwrap().remove("completed_at_ms");
        }
        fs::write(&record, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let legacy_store = ImportStore::open(fixture.store.directory.clone()).unwrap();
        assert!(legacy_store.views()[0].recorded_at_ms.is_some());
        assert!(legacy_store.views()[0]
            .items
            .iter()
            .all(|item| item.completed_at_ms.is_none()));
        assert!(!a.exists() && !b.exists());
        for game in fixture.db.lock().unwrap().games().unwrap() {
            assert_eq!(game.main_executable.as_deref(), Some("包装/游戏.html"));
            assert_eq!(game.working_directory, "包装");
            assert!(game.mtool_loader.is_none());
            assert_eq!(game.engine, "HTML");
            assert_eq!(
                fs::read(Path::new(&game.install_path).join("包装/Save/存档.dat")).unwrap(),
                b"important save"
            );
            assert!(Path::new(&game.install_path).join("空目录").is_dir());
        }
        assert_eq!(fs::read_dir(&fixture.root).unwrap().count(), 2);
    }
    #[test]
    fn ordinary_source_additions_are_moved_but_target_collisions_are_never_overwritten() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        fs::write(source.join("新增文件"), b"new").unwrap();
        f.apply(&id).unwrap();
        assert_eq!(fs::read(f.root.join("game/新增文件")).unwrap(), b"new");
        assert_eq!(f.db.lock().unwrap().games().unwrap().len(), 1);
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        fs::create_dir(f.root.join("game")).unwrap();
        fs::write(f.root.join("game/keep"), b"unrelated").unwrap();
        assert!(f.apply(&id).is_err());
        assert_eq!(fs::read(f.root.join("game/keep")).unwrap(), b"unrelated");
        assert!(source.exists());
    }
    #[test]
    fn duplicate_sources_and_library_overlapping_paths_are_blocked() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(&[source.clone(), source.clone()]);
        assert!(!f.store.get(&id).unwrap().items[1].blockers.is_empty());
        assert!(f.apply(&id).is_err());
        assert!(source.exists());
        let inside = f.root.join("already here");
        fs::create_dir_all(inside.join("包装")).unwrap();
        fs::write(inside.join("包装/游戏.html"), b"page").unwrap();
        let id = f.plan(std::slice::from_ref(&inside));
        assert!(f.store.get(&id).unwrap().items[0]
            .blockers
            .iter()
            .any(|s| s.contains("重叠")));
        assert!(inside.exists());
    }
    #[test]
    fn cancelled_before_move_retains_every_source_and_can_resume() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        let job = f.tasks.begin("import_apply", String::new()).unwrap();
        job.request_cancel();
        assert!(f.store.apply(&id, &job, &f.db, |_| Ok(())).is_err());
        job.finish(Err("cancel".into()));
        assert!(source.exists());
        assert!(f.db.lock().unwrap().games().unwrap().is_empty());
        assert_eq!(f.apply(&id).unwrap().len(), 1);
    }
    #[test]
    fn crash_after_rename_or_publish_resumes_with_original_identity() {
        for state in ["moving", "publishing"] {
            let f = Fixture::new();
            let source = f.game("game");
            let id = f.plan(std::slice::from_ref(&source));
            f.stage(&id, 0, state, false);
            let recovered = ImportStore::open(f.store.directory.clone()).unwrap();
            assert_eq!(recovered.get(&id).unwrap().status, "interrupted");
            let job = f.tasks.begin("import_apply", String::new()).unwrap();
            assert_eq!(
                recovered.apply(&id, &job, &f.db, |_| Ok(())).unwrap().len(),
                1
            );
            assert!(!source.exists());
            assert_eq!(f.db.lock().unwrap().games().unwrap().len(), 1);
        }
    }
    #[test]
    fn moved_but_unregistered_can_be_withdrawn_without_deleting_source_or_foreign_targets() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        f.stage(&id, 0, "moving", false);
        fs::create_dir(f.root.join("game")).unwrap();
        fs::write(f.root.join("game/keep"), b"foreign").unwrap();
        let job = f.tasks.begin("import_withdraw", String::new()).unwrap();
        f.store.withdraw(&id, &job, &f.db).unwrap();
        assert!(source.exists());
        assert_eq!(fs::read(f.root.join("game/keep")).unwrap(), b"foreign");
        assert!(f.db.lock().unwrap().games().unwrap().is_empty());
    }
    #[test]
    fn changed_staging_or_source_reoccupation_blocks_rollback() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        let p = f.stage(&id, 0, "moving", false);
        fs::write(stage_path(&p, 0).join("payload/包装/游戏.html"), b"changed").unwrap();
        let job = f.tasks.begin("import_withdraw", String::new()).unwrap();
        assert!(f.store.withdraw(&id, &job, &f.db).is_err());
        assert!(stage_path(&p, 0).join("payload").exists());
    }
    #[test]
    fn cross_volume_copy_is_verified_then_source_is_removed_and_partial_copy_recovers() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        let mut p = f.stage(&id, 0, "copying", true);
        fs::create_dir(stage_path(&p, 0).join("payload/包装")).unwrap();
        fs::write(stage_path(&p, 0).join("payload/包装/游戏.html"), b"game").unwrap();
        p.items[0].cross_volume = true;
        f.store.save(&p).unwrap();
        assert_eq!(f.apply(&id).unwrap().len(), 1);
        assert!(!source.exists());
        assert_eq!(
            fs::read(f.root.join("game/包装/Save/存档.dat")).unwrap(),
            b"important save"
        );
    }
    #[test]
    fn oversized_partial_files_are_preserved_and_not_overwritten() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        let p = f.stage(&id, 0, "copying", true);
        let file = stage_path(&p, 0).join("payload/包装/游戏.html");
        fs::create_dir(file.parent().unwrap()).unwrap();
        let oversized = vec![b'X'; 1024];
        fs::write(&file, &oversized).unwrap();
        assert!(f.apply(&id).is_err());
        assert!(source.exists());
        assert_eq!(fs::read(file).unwrap(), oversized);
        assert!(f.db.lock().unwrap().games().unwrap().is_empty());
    }
    #[test]
    fn committed_identity_survives_crash_before_journal_checkpoint() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        let p = f.stage(&id, 0, "publishing", false);
        let item = &p.items[0];
        let mut candidate = item.candidate.clone();
        candidate.install_path = item.target.clone();
        let entry = RegistrationEntry {
            mtool_strategy: Default::default(),
            launch_arguments: String::new(),
            candidate,
            executable: Some(item.selection.executable.clone()),
            external_player: None,
            version: "v1.2.3".into(),
            version_source: "manual".into(),
            working_directory: "包装".into(),
        };
        f.db.lock()
            .unwrap()
            .register_import(entry, &item.game_id, item.selection.tag_changes.as_ref())
            .unwrap();
        assert_eq!(f.apply(&id).unwrap(), vec![item.game_id.clone()]);
        assert_eq!(f.db.lock().unwrap().games().unwrap().len(), 1);
    }
    #[test]
    fn batch_resume_keeps_previously_completed_games_and_skips_them() {
        let f = Fixture::new();
        let a = f.game("A");
        let b = f.game("B");
        let id = f.plan(&[a.clone(), b.clone()]);
        let mut p = f.store.get(&id).unwrap();
        let job = f.tasks.begin("import_apply", String::new()).unwrap();
        f.store.move_one(&mut p, 0, &job, &f.db).unwrap();
        p.status = "cancelled".into();
        f.store.save(&p).unwrap();
        job.finish(Err("cancel".into()));
        assert!(!a.exists());
        assert!(b.exists());
        let first = p.items[0].registered_id.clone();
        assert_eq!(f.apply(&id).unwrap().len(), 2);
        assert_eq!(f.store.get(&id).unwrap().items[0].registered_id, first);
        assert_eq!(f.db.lock().unwrap().games().unwrap().len(), 2);
    }
    #[test]
    fn matching_handles_package_labels_and_translations_without_merging_sequels_or_short_names() {
        let f = Fixture::new();
        let source = f.game("Game 2 v1.2");
        let id = f.plan(std::slice::from_ref(&source));
        f.apply(&id).unwrap();
        let mut games = f.db.lock().unwrap().games().unwrap();
        let mut candidate = scanner::pending_candidate(Path::new("Game 2 v1.3")).unwrap();
        assert_eq!(matches(&candidate, &games).len(), 1);
        games[0].display_title = "用户改过的名称".into();
        games[0].canonical_title = "另一个名称".into();
        games[0].aliases.clear();
        assert_eq!(matches(&candidate, &games).len(), 1); // the installation folder still matches
        candidate.suggested_title = "Game 3 v1.3".into();
        assert!(matches(&candidate, &games).is_empty());
        for (incoming, old, expected) in [
            (
                "University of Problems 问题学校 学校情缘 1.9.5",
                "University of Problems v1.8.0 Extended 问题大学 学院情缘",
                Some(false),
            ),
            (
                "亚洲之子东方之乡 SOA V89 (26.07.02) electron",
                "SOA V88.GG 亚洲之子：东方之乡",
                Some(false),
            ),
            (
                "Ｆａｌｌｅｎ＿Ｓｔａｒ v1.2",
                "Fallen Star v1.1",
                Some(false),
            ),
            (
                "Night Bloom 夜幕之花 v0.723",
                "夜幕之花 Night Bloom v0.698",
                Some(false),
            ),
            (
                "Night Bloom 2 夜幕之花 v0.723",
                "夜幕之花 Night Bloom 3 v0.698",
                None,
            ),
            (
                "University of Problems 2 学校情缘",
                "University of Problems 3 学院情缘",
                None,
            ),
            ("SOA V89", "SOA V88.GG", None),
            (
                "希尔丝大冒险 v1.1.4",
                "希尔丝大冒险 The Adventures of HILLS v1.1.4",
                Some(false),
            ),
            (
                "希尔丝大冒险 The Adventures of HILLS v1.1.5",
                "希尔丝大冒险 v1.1.4",
                Some(false),
            ),
            ("希尔丝大冒险 2 v1.1.4", "希尔丝大冒险 3 v1.1.4", None),
            ("希尔丝大冒险 v1.1.4", "希尔丝大冒险外传 v1.1.4", None),
            ("希尔丝大冒险 Alpha Story", "希尔丝大冒险 Other Story", None),
            (
                "Unrelated School 问题学校",
                "University of Problems 问题大学",
                None,
            ),
            ("Night Bloom v0.723", "Night Bloom v0.698", Some(true)),
            ("Night Bloom アクメシア〜狩人生活〜", "Night Bloom アクメシア〜魔法生活〜", None),
            (
                "妹系罗盘～在无人岛的悠闲慢活～シスターズコンパス～妹たちと無人島でラブラブスローライフ",
                "姊妹指南针～与姊妹们在无人岛上的甜蜜慢生活～シスターズコンパス～ AI汉化 Ver1.02",
                Some(false),
            ),
            (
                "鸣人的假期 v1.0 内部赞助付费完结版",
                "鸣人的假期 v1.0",
                Some(false),
            ),
            (
                "My Best Deal v4.8 女神的最佳交易",
                "My_Best_Deal-4.3.5-pc",
                Some(false),
            ),
            (
                "ReSister ― 与妹妹两人的秘密同居生活 ― v1.1.0 DLC",
                "ReSister-与妹妹的秘密同居生活 v1.03",
                Some(false),
            ),
            ("シスターズコンパス～妹たちと無人島でラブラブスローライフ", "シスターズコンパス～別の世界で新しい物語", None),
            ("My Best Deal v4.8", "My Best Dealings v4.3", None),
            ("My Best Deal 2 v4.8", "My Best Deal 3 v4.3", None),
            ("与妹妹的秘密同居日记", "与妹妹的秘密同居生活", None),
            ("ReSister Other Story", "ReSister Same Story", None),
            (
                "公主协同效应 V1.0.33 内嵌汉化版+去码补丁",
                "公主协同效应 プリンセスシナジー v1.0.33",
                Some(false),
            ),
            (
                "公主协同效应 プリンセスシナジー v1.0.33",
                "公主协同效应 V1.0.32 内嵌汉化版+去码补丁",
                Some(false),
            ),
            (
                "公主协同效应 v1.0.33 [汉化版] [去码补丁]",
                "公主协同效应 v1.0.32",
                Some(false),
            ),
            (
                "公主协同效应 汉化版 プリンセスシナジー",
                "公主协同效应 プリンセスストーリー",
                None,
            ),
            ("公主协同效应 2 汉化版", "公主协同效应 3", None),
            ("公主协同效应 第二部 汉化版", "公主协同效应 第一部", None),
            ("公主协同效应 汉化版", "公主协同效应外传", None),
            ("公主协同效应 汉化版", "公主协同效应重制版", None),
            ("公主协同效应内嵌汉化版", "公主协同效应", None),
            ("公主效应 汉化版", "公主效应 プリンセスシナジー", None),
            (
                "公主协同效应 Alpha Story 汉化版",
                "公主协同效应 Other Story",
                None,
            ),
            (
                "阿克梅西亚～后宫播种猎人生活～V1.2.0 アクメシア〜ハーレム孕ませ狩人生活〜",
                "阿克梅西亚～后宫怀孕猎人生活～ アクメシア〜ハーレム孕ませ狩人生活〜",
                Some(false),
            ),
            (
                "新译名 v1.2 アクメシア〜ハーレム孕ませ狩人生活〜",
                "アクメシア〜ハーレム孕ませ狩人生活〜 v1.1",
                Some(false),
            ),
            ("新译名 アクメシア 第二部", "旧译名 アクメシア 第一部", None),
            (
                "新译名 アクメシア〜狩人生活〜 2",
                "旧译名 アクメシア〜狩人生活〜 3",
                None,
            ),
            (
                "新译名 アクメシア〜狩人生活〜 第二部",
                "旧译名 アクメシア〜狩人生活〜 第一部",
                None,
            ),
            (
                "新译名 アクメシア〜狩人生活〜",
                "旧译名外传 アクメシア〜狩人生活〜",
                None,
            ),
            (
                "新译名 アクメシア〜狩人生活〜",
                "旧译名 アクメシア〜魔法生活〜",
                None,
            ),
            (
                "新译名 アクメシア Alpha Story",
                "旧译名 アクメシア Other Story",
                None,
            ),
        ] {
            games[0].display_title = old.into();
            games[0].canonical_title = old.into();
            games[0].install_path = format!("E:/Library/{old}");
            candidate.suggested_title = incoming.into();
            let result = matches(&candidate, &games);
            assert_eq!(
                result.first().map(|matched| matched.auto_associate),
                expected,
                "{incoming} / {old}"
            );
            assert!(result.len() <= 1);
        }
        // A literal alias wins even if another name only produces a weak recommendation.
        games[0].aliases.push(candidate.suggested_title.clone());
        assert!(matches(&candidate, &games)[0].auto_associate);
        for name in [
            "..",
            "CON",
            "a/b",
            "a\\b",
            "C:foo",
            "trail.",
            " leading",
            ".butter-import-foreign",
            ".bm-foreign",
        ] {
            assert!(folder_name(name).is_err());
        }
    }
    #[cfg(windows)]
    #[test]
    fn native_cross_volume_import_verifies_bytes_and_removes_only_fixture_source() {
        let mut f = Fixture::new();
        let project = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let fixture_root = project.join(".tools");
        fs::create_dir_all(&fixture_root).unwrap();
        let destination = tempfile::Builder::new()
            .prefix("import-cross-drive-")
            .tempdir_in(&fixture_root)
            .unwrap();
        f.root = dunce::canonicalize(destination.path()).unwrap();
        if volume(&f.root).unwrap() == volume(&f.source).unwrap() {
            eprintln!("Cross-volume fixture needs the project and temporary directory on different volumes");
            return;
        }
        let mut settings = f.db.lock().unwrap().settings().unwrap();
        settings.game_root = paths::path_text(&f.root).unwrap();
        f.db.lock().unwrap().save_settings(settings).unwrap();
        let source = f.game("跨盘游戏 v1.2");
        let id = f.plan(std::slice::from_ref(&source));
        assert!(f.store.get(&id).unwrap().items[0].cross_volume);
        assert_eq!(f.apply(&id).unwrap().len(), 1);
        assert!(!source.exists());
        assert_eq!(
            fs::read(f.root.join("跨盘游戏 v1.2/包装/Save/存档.dat")).unwrap(),
            b"important save"
        );
    }
    #[test]
    fn replacing_the_library_directory_invalidates_the_plan_before_any_move() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        fs::rename(&f.root, f.root.with_file_name("old-root")).unwrap();
        fs::create_dir(&f.root).unwrap();
        assert!(f.apply(&id).is_err());
        assert!(source.exists());
        assert!(f.db.lock().unwrap().games().unwrap().is_empty());
    }
    #[test]
    fn registered_sources_outside_the_current_root_cannot_be_moved_as_new_games() {
        let f = Fixture::new();
        let source = f.game("old registered game");
        let candidate = scanner::analyze_directory(&source).unwrap();
        f.db.lock().unwrap().register(&[candidate]).unwrap();
        let id = f.plan(std::slice::from_ref(&source));
        assert!(f.store.get(&id).unwrap().items[0]
            .blockers
            .iter()
            .any(|b| b.contains("来源已在")));
        assert!(f.apply(&id).is_err());
        assert!(source.exists());
        assert_eq!(f.db.lock().unwrap().games().unwrap().len(), 1);
    }
    #[test]
    fn withdrawing_after_registration_keeps_changed_saves_and_remaining_sources() {
        let f = Fixture::new();
        let source = f.game("game");
        let id = f.plan(std::slice::from_ref(&source));
        let mut p = f.store.get(&id).unwrap();
        p.items[0].cross_volume = true;
        let container = stage_path(&p, 0);
        fs::create_dir(&container).unwrap();
        fs::write(container.join("owner"), &id).unwrap();
        let job = f.tasks.begin("import_apply", String::new()).unwrap();
        copy_tree(
            &source,
            &container.join("payload"),
            &p.items[0].manifest,
            &job,
        )
        .unwrap();
        p.items[0].payload_id = Some(identity(&container.join("payload")).unwrap());
        rename_new(&container.join("payload"), Path::new(&p.items[0].target)).unwrap();
        let mut candidate = p.items[0].candidate.clone();
        candidate.install_path = p.items[0].target.clone();
        let entry = RegistrationEntry {
            mtool_strategy: Default::default(),
            launch_arguments: String::new(),
            candidate,
            executable: Some("包装/游戏.html".into()),
            external_player: None,
            version: "v1.2.3".into(),
            version_source: "manual".into(),
            working_directory: "包装".into(),
        };
        let game_id =
            f.db.lock()
                .unwrap()
                .register_import(
                    entry,
                    &p.items[0].game_id,
                    p.items[0].selection.tag_changes.as_ref(),
                )
                .unwrap();
        p.items[0].registered_id = Some(game_id);
        p.items[0].state = "cleanup".into();
        f.store.save(&p).unwrap();
        fs::write(
            Path::new(&p.items[0].target).join("包装/Save/存档.dat"),
            b"new save after playing",
        )
        .unwrap();
        f.store.withdraw(&id, &job, &f.db).unwrap();
        assert!(source.exists());
        assert_eq!(
            fs::read(Path::new(&p.items[0].target).join("包装/Save/存档.dat")).unwrap(),
            b"new save after playing"
        );
        assert!(!f.store.has_pending_files());
        assert_eq!(f.db.lock().unwrap().games().unwrap().len(), 1);
    }
    #[test]
    fn exact_name_match_needs_explicit_new_game_override_before_moving() {
        let f = Fixture::new();
        let first = f.game("Game 2 v1.2");
        let id = f.plan(&[first]);
        f.apply(&id).unwrap();
        let second = f.game("Game 2 v1.3");
        let id = f.plan(std::slice::from_ref(&second));
        assert!(f.store.get(&id).unwrap().items[0]
            .blockers
            .iter()
            .any(|b| b.contains("名称匹配")));
        assert!(f.apply(&id).is_err());
        assert!(second.exists());
    }
    #[test]
    fn pending_import_rechecks_source_ownership_after_directory_reassociation() {
        let f = Fixture::new();
        let old = f.game("Old game");
        let old_plan = f.plan(&[old]);
        let game_id = f.apply(&old_plan).unwrap().remove(0);
        let source = f.game("New package");
        let plan_id = f.plan(std::slice::from_ref(&source));
        assert!(f.store.get(&plan_id).unwrap().items[0].blockers.is_empty());
        assert!(!f.store.has_pending_files());
        let change = crate::maintenance::relocation_plan(
            &f.db.lock().unwrap().game(&game_id).unwrap(),
            &source,
        )
        .unwrap();
        f.db.lock().unwrap().relocate_game(change).unwrap();

        let error = f.apply(&plan_id).unwrap_err().to_string();
        assert!(error.contains("来源已在游戏库中登记"), "{error}");
        assert_eq!(
            fs::read(source.join("包装/Save/存档.dat")).unwrap(),
            b"important save"
        );
        assert!(!f.root.join("New package").exists());
        assert!(!stage_path(&f.store.get(&plan_id).unwrap(), 0).exists());
        let db = f.db.lock().unwrap();
        assert_eq!(db.games().unwrap().len(), 1);
        assert_eq!(
            db.game(&game_id).unwrap().install_path,
            paths::path_text(&source).unwrap()
        );
    }
    #[test]
    fn pending_import_blocks_new_parent_or_child_registrations_before_moving_the_batch() {
        for register_parent in [false, true] {
            let f = Fixture::new();
            let first = f.game("Unrelated");
            let source = f.game("Package");
            let plan_id = f.plan(&[first.clone(), source.clone()]);
            assert!(f
                .store
                .get(&plan_id)
                .unwrap()
                .items
                .iter()
                .all(|item| item.blockers.is_empty()));
            let owned = if register_parent {
                f.source.clone()
            } else {
                source.join("包装")
            };
            let ids =
                f.db.lock()
                    .unwrap()
                    .register(&[scanner::analyze_directory(&owned).unwrap()])
                    .unwrap();

            assert!(f
                .apply(&plan_id)
                .unwrap_err()
                .to_string()
                .contains("来源已在游戏库中登记"));
            for directory in [&first, &source] {
                assert_eq!(
                    fs::read(directory.join("包装/Save/存档.dat")).unwrap(),
                    b"important save"
                );
                assert!(!f.root.join(directory.file_name().unwrap()).exists());
            }
            assert_eq!(f.db.lock().unwrap().games().unwrap().len(), ids.len());
            assert!(f
                .store
                .get(&plan_id)
                .unwrap()
                .items
                .iter()
                .all(|item| item.state == "pending"));
        }
    }
    #[test]
    fn confirmed_import_launch_and_engine_choices_are_not_overwritten_by_later_scans() {
        let f = Fixture::new();
        let source = f.game("game");
        fs::write(source.join("main.exe"), b"fixture").unwrap();
        fs::write(source.join("与工具一同启动.bat"), b"").unwrap();
        let id = f.plan(&[source]);
        let mut p = f.store.get(&id).unwrap();
        p.items[0].selection.executable = "main.exe".into();
        p.items[0].selection.mtool = false;
        p.items[0].selection.engine = "QSP".into();
        f.store.save(&p).unwrap();
        let game_id = f.apply(&id).unwrap().remove(0);
        let mut candidate = scanner::analyze_directory(Path::new(&p.items[0].target)).unwrap();
        candidate.registered_id = Some(game_id.clone());
        candidate.mtool_detected = true;
        candidate.engine = "Unity".into();
        let mut db = f.db.lock().unwrap();
        db.sync_scan_metadata(std::slice::from_ref(&candidate))
            .unwrap();
        let game = db.game(&game_id).unwrap();
        assert_eq!(game.launch_type, "DIRECT");
        assert_eq!(game.engine, "QSP");
    }
}
